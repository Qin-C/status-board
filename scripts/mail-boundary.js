#!/usr/bin/env node
'use strict';
/**
 * mail-boundary.js —— Claude / Codex 第二档忙时边界合并与单保底唤醒核心模块（可集成件）
 *
 * 设计要点：
 * 1. 统一以 (收件线 + 引擎 + 真实目标会话 ID) 为去重键 targetKey(line, engine, sessionId)。
 * 2. 送达与入队严格分离：忙时入队只写 deliveryState='enqueued'、enqueuedAt，不写 readAt；
 *    仅在工具步骤边界或轮首钩子真正吐出 stdout 后才提交 deliveredAt / readAt，崩溃可重试。
 * 3. 安全工具步骤边界（Claude PostToolBatch / Codex PostToolUse）：
 *    跳过子代理、工具报错/中断、交互/压缩/收尾工具；在安全边界把所有新到二档信件及回执
 *    （含 #6b3c 类）合并成一批注入 additionalContext，当前轮可读、不等整轮结束、不另启模型轮次。
 * 4. 无合适边界时保底一次待处理唤醒：每个 targetKey 最多保留 1 条待处理保底唤醒；
 *    Codex 侧仅操作自身带 [target:<engine>:<sid>] 标记或登记 ID 的条目，绝不碰人工输入条目；
 *    若中途边界已送达，自动清理过时的保底唤醒与 rw.pending，避免已读再投和重复排多条。
 * 5. 三档不主动醒也不触发中途边界注入；急件可插队置顶；超饥饿阈值（默认 20m）自动提权防长期饥饿。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const MINUTE_MS = 60e3; // 依据: 标准时间单位 1 分钟 = 60000ms
// 依据: 忙一小时场景下，等待超过 20 分钟的二档消息/回执应获得防饥饿提权，避免持续被新急件/新派活挤出展示预算。
const DEFAULT_STARVE_MS = 20 * MINUTE_MS;
// 依据: 默认 0ms 冷却（首个安全边界即合并送达，当前轮尽快可见）；如需节流可用 INBOX_BOUNDARY_COOLDOWN_MS 覆盖。
const DEFAULT_COOLDOWN_MS = 0;
// 依据: 与 inbox.js 的 HOOK_CAP=1500 对齐，单批边界注入封顶 1500 字，超出部分保留未读待下一安全边界继续送。
const DEFAULT_BOUNDARY_CAP = 1500;
// 依据: 与 inbox.js 单条摘要截断预算对齐，单条派活/急件/回执边界展示封顶 300 字，全文留信箱按需 read。
const DEFAULT_ITEM_CAP = 300;
// 依据: 与 inbox.js 知会短摘预算对齐，普通知会单条边界展示封顶 120 字，防长文撑爆钩子上下文。
const DEFAULT_FYI_CAP = 120;
// 依据: 跨进程文件锁等待上限 5s，匹配钩子 5s 超时预算且防并发丢写。
const LOCK_WAIT_MS = 5000;
// 依据: 进程异常退出后 15s 自动回收陈旧锁，避免永久死锁。
const LOCK_STALE_MS = 15000;
// 依据: 持锁退避步长 15ms，在 5s 预算内兼顾低 CPU 占用与低并发延迟。
const LOCK_SLEEP_MS = 15;

const UNSAFE_TOOL_NAMES = new Set([
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'request_user_input',
  'mcp__ccd_turn__wrap_up',
  'mcp__compaction__compact',
  'mcp__ctx__compact',
  'mcp__context-meter__compact',
]);

const ASK_TAG = /^要你做#([0-9a-f]{4})$/i;
const RECEIPT_TAG = /^回执(?:[ \t]*#[0-9a-f]{4})*$/i;
const RECEIPT_HEAD = /【回执(?:[ \t]*#[0-9a-f]{4}\b[^】\r\n]*)?】/i;
const URGENT_TAG = /^急(?:#[0-9a-f]{4})?$/i;
const URGENT_TEXT_HEAD = /^\s*【急(?:[^】\r\n]*)】/;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function nowMs(env = process.env) {
  const v = env.INBOX_NOW;
  if (!v) return Date.now();
  return /^\d+$/.test(String(v)) ? Number(v) : new Date(v).getTime();
}

function positiveOrZeroInt(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function starveMs(env = process.env) {
  return positiveOrZeroInt(env.INBOX_BOUNDARY_STARVE_MS, DEFAULT_STARVE_MS);
}

function cooldownMs(env = process.env) {
  return positiveOrZeroInt(env.INBOX_BOUNDARY_COOLDOWN_MS, DEFAULT_COOLDOWN_MS);
}

function boundaryCap(env = process.env) {
  const n = positiveOrZeroInt(env.INBOX_BOUNDARY_CAP, DEFAULT_BOUNDARY_CAP);
  return n > 0 ? n : DEFAULT_BOUNDARY_CAP;
}

function normalizeEngine(engine) {
  return String(engine || 'claude').trim().toLowerCase() === 'codex' ? 'codex' : 'claude';
}

function targetKey(line, engine, sessionId) {
  const l = String(line || '').trim();
  const s = String(sessionId || '').trim();
  if (!l || !s) return '';
  return `${l}::${normalizeEngine(engine)}:${s}`;
}

function keyHash(key) {
  return createHash('sha256').update(String(key || '')).digest('hex').slice(0, 16);
}

function resolveStatePath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.statePath) return opts.statePath;
  if (env.INBOX_BOUNDARY_STATE) return env.INBOX_BOUNDARY_STATE;
  const dir = opts.inboxDir || env.INBOX_DIR || path.join(os.homedir(), '.status-board', 'inbox');
  return path.join(dir, '.mail-boundary-state.json');
}

function resolveLockRoot(opts = {}) {
  const statePath = resolveStatePath(opts);
  return path.join(path.dirname(statePath), '.mail-boundary-locks');
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

function withTargetLock(key, fn, opts = {}) {
  const lockRoot = resolveLockRoot(opts);
  fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const lockDir = path.join(lockRoot, `${keyHash(key)}.lock`);
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + (opts.lockWaitMs || LOCK_WAIT_MS);
  let acquired = false;

  while (!acquired) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
      try {
        fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now(), key }), { mode: 0o600 });
      } catch (_) {}
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        if (!isPidAlive(owner.pid) || (Date.now() - Number(owner.at || 0) > LOCK_STALE_MS)) {
          stale = true;
        }
      } catch (_) {
        try {
          const st = fs.statSync(lockDir);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) stale = true;
        } catch (_) {
          stale = false;
        }
      }
      if (stale) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (_) {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`mail-boundary 获取锁超时: ${key}`);
      }
      sleepSync(LOCK_SLEEP_MS);
    }
  }

  try {
    return fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function loadBoundaryState(opts = {}) {
  const file = resolveStatePath(opts);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.targets !== 'object' || Array.isArray(parsed.targets)) {
      throw new Error('边界状态结构损坏');
    }
    return { version: 1, targets: parsed.targets, recoveredFromCorrupt: false };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { version: 1, targets: {}, recoveredFromCorrupt: false };
    }
    // 状态文件损坏时隔离备份并自愈重建，绝不丢信
    try {
      if (fs.existsSync(file)) {
        const bad = `${file}.${Date.now()}.bad`;
        fs.renameSync(file, bad);
      }
    } catch (_) {}
    return { version: 1, targets: {}, recoveredFromCorrupt: true };
  }
}

function saveBoundaryState(state, opts = {}) {
  const file = resolveStatePath(opts);
  writeAtomic(file, JSON.stringify({ version: 1, targets: state.targets || {} }, null, 2) + '\n');
}

function ensureTargetEntry(state, line, engine, sessionId) {
  const key = targetKey(line, engine, sessionId);
  if (!key) return null;
  if (!state.targets[key]) {
    state.targets[key] = {
      line,
      engine: normalizeEngine(engine),
      sessionId,
      pendingMsgIds: [],
      pendingReceipts: [],
      fallbackWake: {
        armed: false,
        armedAt: 0,
        queueItemId: null,
        engine: normalizeEngine(engine),
        attempts: 0,
        lastErr: null,
      },
      lastBoundaryDeliverAt: 0,
      updatedAt: 0,
    };
  }
  const entry = state.targets[key];
  if (!Array.isArray(entry.pendingMsgIds)) entry.pendingMsgIds = [];
  if (!Array.isArray(entry.pendingReceipts)) entry.pendingReceipts = [];
  if (!entry.fallbackWake || typeof entry.fallbackWake !== 'object') {
    entry.fallbackWake = { armed: false, armedAt: 0, queueItemId: null, engine: normalizeEngine(engine), attempts: 0, lastErr: null };
  }
  return entry;
}

function isSafeToolBoundary(input) {
  if (!input || typeof input !== 'object') return { safe: false, reason: 'empty-input' };
  if (input.agent_id || input.is_subagent) return { safe: false, reason: 'subagent' };
  const eventName = String(input.hook_event_name || '');
  if (eventName !== 'PostToolBatch' && eventName !== 'PostToolUse') {
    return { safe: false, reason: 'unsupported-event' };
  }
  if (
    input.is_error ||
    input.tool_error ||
    input.interrupted ||
    input.aborted ||
    input.tool_response?.is_error ||
    input.tool_result?.is_error
  ) {
    return { safe: false, reason: 'tool-error-or-interrupted' };
  }
  const singleTool = String(input.tool_name || input.tool || '').trim();
  if (singleTool && UNSAFE_TOOL_NAMES.has(singleTool)) {
    return { safe: false, reason: `unsafe-tool:${singleTool}` };
  }
  if (Array.isArray(input.tools)) {
    for (const item of input.tools) {
      const name = String(item?.tool_name || item?.name || '').trim();
      if (item?.is_error || item?.interrupted || item?.aborted) {
        return { safe: false, reason: 'batch-tool-error' };
      }
      if (name && UNSAFE_TOOL_NAMES.has(name)) {
        return { safe: false, reason: `unsafe-tool:${name}` };
      }
    }
  }
  return { safe: true, eventName };
}

function isUrgentMsg(m) {
  if (!m) return false;
  return Boolean(m.steer || m.deliveryLevel === 1 || URGENT_TAG.test(String(m.tag || '')) || URGENT_TEXT_HEAD.test(String(m.text || '')));
}

function isReceiptMsg(m) {
  if (!m) return false;
  const tag = String(m.tag || '');
  const text = String(m.text || '');
  return RECEIPT_TAG.test(tag) || (tag === '知会' && RECEIPT_HEAD.test(text.split('\n')[0] || ''));
}

function isAskMsg(m) {
  return Boolean(m && (m.ask || ASK_TAG.test(String(m.tag || ''))));
}

function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fallbackMarker(line, engine, sessionId) {
  return `【信箱待读】发给 ${line} [target:${normalizeEngine(engine)}:${sessionId}]`;
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function codexItemText(item) {
  const inputs = Array.isArray(item?.input) ? item.input : [];
  return inputs
    .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
    .map((x) => x.text)
    .join('\n')
    .trim();
}

/**
 * 判断某条 Codex 队列项是否属于信箱/机器人投递条目（非人工输入）。
 * 凡不属于机器人条目的均视为人工排队消息，排序时绝不挤到人工消息前面。
 */
const BOT_CODEX_QUEUE_HEAD = /^【(?:信箱投递|信箱指路|信箱待读|回执到了|信箱到点)】发给 /;
function isBotCodexQueueItem(item) {
  const txt = codexItemText(item);
  return Boolean(txt && BOT_CODEX_QUEUE_HEAD.test(txt));
}

/**
 * 保留人工消息排位的重排算法：
 * - 将 targetId 放到「最后一条人工消息之后、所有其它机器人条目之前」；
 * - 队列中无人工消息时才位于第 0 位（placedFirst=true）；
 * - 队列中有人工消息时绝不用第 0 位挤掉人工（placedFirst=false, placedAfterHuman=true）。
 */
function reorderPreservingHuman(items, targetId) {
  const list = Array.isArray(items) ? items.filter((it) => it && it.id) : [];
  const curIds = list.map((it) => it.id);
  if (!targetId || !curIds.includes(targetId)) {
    return { ids: curIds, placedFirst: false, placedAfterHuman: false, changed: false, found: false };
  }
  const rest = list.filter((it) => it.id !== targetId);
  let lastHumanIdx = -1;
  for (let i = 0; i < rest.length; i += 1) {
    if (!isBotCodexQueueItem(rest[i])) lastHumanIdx = i;
  }
  const insertAt = lastHumanIdx + 1;
  const nextIds = [
    ...rest.slice(0, insertAt).map((it) => it.id),
    targetId,
    ...rest.slice(insertAt).map((it) => it.id),
  ];
  const changed = nextIds.length !== curIds.length || nextIds.some((id, idx) => id !== curIds[idx]);
  return {
    ids: nextIds,
    placedFirst: insertAt === 0,
    placedAfterHuman: lastHumanIdx >= 0,
    changed,
    found: true,
  };
}

/**
 * 判断某条 Codex 队列项是否属于指定 (line, engine, sessionId) 的保底唤醒条目。
 * 严格限定，绝不误认人工输入条目或其它会话条目。
 */
function isOwnFallbackQueueItem(item, line, engine, sessionId, trackedQueueItemId = null) {
  if (!item) return false;
  if (trackedQueueItemId && item.id === trackedQueueItemId) return true;
  const txt = codexItemText(item);
  if (!txt || !line) return false;
  if (sessionId) {
    const prefix = fallbackMarker(line, engine, sessionId);
    if (txt.startsWith(prefix)) return true;
    // 若条目显式带 [target:...] 且不属于当前 sessionId，严守换棒隔离绝不误认
    if (/\[target:[^\]]+\]/.test(txt)) return false;
  }
  const escapedLine = String(line).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^【(?:信箱投递|信箱指路|信箱待读)】发给 ${escapedLine}(?:[:：]|\\(共\\s*\\d+\\s*封|\\s*\\[)`).test(txt);
}

function buildFallbackWakeText({ line, engine, sessionId, pendingCount, receiptCodes = [], urgentCount = 0 }) {
  const prefix = fallbackMarker(line, engine, sessionId);
  const parts = [`忙时有 ${pendingCount} 条二档新信/回执待读`];
  if (urgentCount > 0) parts.push(`含 ${urgentCount} 条急件`);
  if (receiptCodes.length > 0) parts.push(`含回执 ${receiptCodes.map((c) => `#${c}`).join(' ')}`);
  return `${prefix}: ${parts.join('，')}。若当前轮工具边界已读完请直接忽略；否则请按本轮信箱钩子或 node ~/.claude/scripts/inbox.js read "${line}" 处理。`;
}

function priorityRank(m, now, starveThresholdMs) {
  if (isUrgentMsg(m)) return 0;
  const age = Math.max(0, now - Number(m.at || now));
  if (starveThresholdMs > 0 && age >= starveThresholdMs) return 1;
  if (isAskMsg(m)) return 2;
  if (isReceiptMsg(m)) return 3;
  return 4;
}

function sortBoundaryMessages(list, now, starveThresholdMs) {
  return [...list].sort((a, b) => {
    const ra = priorityRank(a, now, starveThresholdMs);
    const rb = priorityRank(b, now, starveThresholdMs);
    if (ra !== rb) return ra - rb;
    if (ra === 1) {
      // 防饥饿提权：等待最久的排最前
      return Number(a.at || 0) - Number(b.at || 0);
    }
    if (ra === 2) {
      const ba = Number.isFinite(a.by) ? a.by : Infinity;
      const bb = Number.isFinite(b.by) ? b.by : Infinity;
      if (ba !== bb) return ba - bb;
    }
    return Number(a.at || 0) - Number(b.at || 0);
  });
}

function rowText(m, now, starveThresholdMs) {
  const aged = !isUrgentMsg(m) && starveThresholdMs > 0 && (now - Number(m.at || now) >= starveThresholdMs);
  const agedPrefix = aged ? '[久等提权] ' : '';
  const rawText = String(m.text || '').trim();
  const cap = (isAskMsg(m) || isUrgentMsg(m)) ? DEFAULT_ITEM_CAP : DEFAULT_FYI_CAP;
  const body = rawText.length > cap ? `${rawText.slice(0, cap)}…` : rawText;
  const truncated = rawText.length > cap;
  let line;
  if (isAskMsg(m)) {
    line = `- ${agedPrefix}[要你做#${m.ask}] ${stamp(m.at)} 来自 ${m.from}(最晚 ${stamp(m.by)} 前要):${body}`;
  } else {
    line = `- ${agedPrefix}[${m.tag}] ${stamp(m.at)} 来自 ${m.from}:${body}`;
  }
  return { line, truncated };
}

function formatBoundaryBatch(line, orderedMsgs, now, opts = {}) {
  const cap = boundaryCap(opts.env || process.env);
  const starve = starveMs(opts.env || process.env);
  const isFallback = opts.mode === 'fallback';
  const receipts = orderedMsgs.filter(isReceiptMsg).length;
  const asks = orderedMsgs.filter(isAskMsg).length;
  const urgents = orderedMsgs.filter(isUrgentMsg).length;
  const headerParts = [isFallback
    ? `【信箱待处理】发给 ${line} 的合并汇总 ${orderedMsgs.length} 条`
    : `📬 [中途安全边界] 信箱合并送达 ${orderedMsgs.length} 条`];
  const breakdown = [];
  if (urgents) breakdown.push(`急 ${urgents}`);
  if (asks) breakdown.push(`要你做 ${asks}`);
  if (receipts) breakdown.push(`回执 ${receipts}`);
  if (breakdown.length) headerParts.push(`(${breakdown.join(' / ')})`);
  headerParts.push(isFallback
    ? '，请按序读信处理(未确认前保留未读):'
    : '，当前轮可直接消化，无需另开新轮:');
  let out = headerParts.join('');
  const seen = [];
  const truncatedIds = [];
  let anyTruncated = false;

  for (const m of orderedMsgs) {
    const { line: rLine, truncated } = rowText(m, now, starve);
    const nextRow = `\n${rLine}`;
    if (seen.length > 0 && out.length + nextRow.length > cap) {
      break;
    }
    out += nextRow;
    seen.push(m);
    if (truncated) {
      anyTruncated = true;
      if (m.id) truncatedIds.push(m.id);
    }
  }

  const remaining = orderedMsgs.length - seen.length;
  if (remaining > 0) {
    const seenSet = new Set(seen);
    for (const m of orderedMsgs) {
      if (!seenSet.has(m) && m.id) truncatedIds.push(m.id);
    }
  }
  if (remaining > 0 || anyTruncated) {
    const ids = [...new Set(truncatedIds)].slice(0, 3);
    const idArg = ids.length ? ` --id ${ids.join(',')}` : '';
    out += isFallback
      ? `\n(另有 ${remaining} 条或正文已截断: node ~/.claude/scripts/inbox.js read "${line}"${idArg})`
      : `\n(另有 ${remaining} 条待下一安全边界送达或正文已截断: node ~/.claude/scripts/inbox.js read "${line}"${idArg})`;
  }
  return { out, seen, remaining };
}

/**
 * 忙时二档入队（含普通二档信件与 #6b3c 类回执）：
 * - 不标 readAt，设置 deliveryState='enqueued'、enqueuedAt、targetKey。
 * - 同一 targetKey 至多武装 1 条保底待处理唤醒（绝不重复排多条）。
 * - 若调用方提供 codexOps（list/enqueue/update），Codex 忙时只保底 1 条指针唤醒且绝不碰人工条目。
 */
function enqueueTier2Busy({
  line,
  engine,
  sessionId,
  msg,
  readBox,
  writeBox,
  receiptEntries = [],
  deliveryLevel = 2,
  fallbackQueueItemId = null,
  now: nowOverride,
  env = process.env,
  statePath,
  codexOps = null,
}) {
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const eng = normalizeEngine(engine);
  const key = targetKey(line, eng, sessionId);
  if (!key) return { ok: false, err: '缺少收件线或真实目标会话 ID' };
  const effectiveLevel = deliveryLevel === 1 ? 1 : 2;

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath });
    const entry = ensureTargetEntry(state, line, eng, sessionId);
    const box = readBox(line);
    const targetMsg = box.find((x) => x && x.id === msg.id) || msg;

    // 送达与入队严格分开：绝不提前写 readAt
    targetMsg.deliveryLevel = effectiveLevel;
    if (effectiveLevel === 1) targetMsg.steer = true;
    targetMsg.deliveryState = 'enqueued';
    targetMsg.enqueuedAt = targetMsg.enqueuedAt || t;
    targetMsg.targetKey = key;
    targetMsg.targetEngine = eng;
    targetMsg.targetSid = sessionId;
    delete targetMsg.readAt;
    writeBox(line, box);

    if (!entry.pendingMsgIds.includes(targetMsg.id)) {
      entry.pendingMsgIds.push(targetMsg.id);
    }
    for (const rcpt of receiptEntries) {
      if (!rcpt || !rcpt.code) continue;
      const exists = entry.pendingReceipts.some((r) => r.wakeKey === rcpt.wakeKey && r.msgId === targetMsg.id);
      if (!exists) {
        entry.pendingReceipts.push({
          msgId: targetMsg.id,
          code: rcpt.code,
          from: rcpt.from || targetMsg.from,
          wakeKey: rcpt.wakeKey,
          at: t,
        });
      }
    }
    entry.updatedAt = t;

    // 统计当前实际未读的二档积压（自动剔除已被 read/UserPromptSubmit 读掉的）
    const unreadMap = new Map(box.filter((x) => x && !x.readAt && !x.withdrawnAt).map((x) => [x.id, x]));
    entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => unreadMap.has(id));
    entry.pendingReceipts = entry.pendingReceipts.filter((r) => unreadMap.has(r.msgId));

    const pendingMsgs = entry.pendingMsgIds.map((id) => unreadMap.get(id)).filter(Boolean);
    const receiptCodes = [...new Set(entry.pendingReceipts.map((r) => r.code))];
    const urgentCount = pendingMsgs.filter(isUrgentMsg).length;

    let fallbackAction = 'already-armed';
    let fallbackErr = null;
    const fw = entry.fallbackWake;

    if (eng === 'codex' && codexOps) {
      const wakeText = buildFallbackWakeText({
        line,
        engine: eng,
        sessionId,
        pendingCount: pendingMsgs.length,
        receiptCodes,
        urgentCount,
      });

      let liveItems = null;
      let ownItem = null;
      if (typeof codexOps.list === 'function') {
        const lr = codexOps.list();
        if (lr && lr.ok && Array.isArray(lr.items)) {
          liveItems = lr.items;
          ownItem = liveItems.find((it) => isOwnFallbackQueueItem(it, line, eng, sessionId, fw.queueItemId)) || null;
        }
      }

      if (ownItem) {
        fw.armed = true;
        fw.queueItemId = ownItem.id;
        fw.lastErr = null;
        if (typeof codexOps.update === 'function') {
          const ur = codexOps.update(ownItem.id, wakeText, urgentCount > 0);
          fallbackAction = ur && ur.ok ? 'updated-single-fallback' : 'kept-single-fallback';
        } else {
          fallbackAction = 'kept-single-fallback';
        }
      } else if (fw.armed && liveItems === null) {
        // 列表查询不可用但状态已武装 ⇒ 不重复排第二条
        fallbackAction = 'kept-single-fallback';
      } else {
        // 尚无保底条目（含上次失败待重试或旧条目已消费）⇒ 排入唯一 1 条保底唤醒
        fw.attempts = Number(fw.attempts || 0) + 1;
        const eq = typeof codexOps.enqueue === 'function' ? codexOps.enqueue(wakeText) : { ok: false, err: '缺少 enqueue 实现' };
        if (eq && eq.ok) {
          fw.armed = true;
          fw.armedAt = t;
          fw.queueItemId = eq.queueItemId || null;
          fw.lastErr = null;
          fallbackAction = 'armed-single-fallback';
        } else {
          fw.armed = false;
          fw.queueItemId = null;
          fw.lastErr = eq?.err || '保底唤醒入队失败';
          fallbackErr = fw.lastErr;
          fallbackAction = 'fallback-enqueue-failed';
        }
      }
    } else {
      // Claude（或已由外部排好单条保底项）：状态表内武装单条保底唤醒并记录已有 queueItemId
      if (fallbackQueueItemId) {
        fw.queueItemId = fallbackQueueItemId;
      }
      if (!fw.armed) {
        fw.armed = true;
        fw.armedAt = t;
        fw.attempts = Number(fw.attempts || 0) + 1;
        fw.lastErr = null;
        fallbackAction = 'armed-single-fallback';
      } else {
        fallbackAction = fallbackQueueItemId ? 'updated-single-fallback' : 'already-armed';
      }
    }

    saveBoundaryState(state, { env, statePath });
    return {
      ok: true,
      targetKey: key,
      pendingCount: pendingMsgs.length,
      receiptCodes,
      fallbackArmed: Boolean(fw.armed),
      fallbackQueueItemId: fw.queueItemId || null,
      fallbackAction,
      fallbackErr,
    };
  }, { env, statePath });
}

/**
 * 一档引导（turn/steer 或 UDS 直发）失败后的最近安全工具边界优先入队：
 * - 保持 deliveryLevel=1、deliveryState='enqueued'、不写 readAt；
 * - 边界送达时按最高优先级（priorityRank=0）排在批次最前且跳过冷却；
 * - 送达后自动清理过时的保底队列项，避免重复消费。
 */
function queueUrgentFallback(opts) {
  return enqueueTier2Busy({ ...opts, deliveryLevel: 1 });
}

/**
 * 收集某 targetKey 下所有未读的待边界送达消息（1档 steer 失败回落 + 2档忙时积压；支持状态文件损坏后从 box 自愈）。
 * 严守三档隔离：纯三档消息绝不触发中途边界送达。
 */
function collectPendingTier2(box, entry, key, sessionId = '') {
  const pendingSet = new Set(entry?.pendingMsgIds || []);
  const pendingRcptMsgSet = new Set((entry?.pendingReceipts || []).map((r) => r.msgId));
  return box.filter((m) => {
    if (!m || m.readAt || m.withdrawnAt) return false;
    if (m.deliveryLevel === 3) return false;
    if (m.toSessionId && sessionId && m.toSessionId !== sessionId) return false;
    if (pendingSet.has(m.id) || pendingRcptMsgSet.has(m.id)) return true;
    // 自愈路径：状态文件丢失/损坏时，仍可从 box 中认出属于该会话且未送达的 1/2 档入队信件
    if ((m.deliveryLevel === 1 || m.deliveryLevel === 2) && m.deliveryState === 'enqueued' && (!m.targetKey || m.targetKey === key)) {
      return true;
    }
    return false;
  });
}

/**
 * 在安全工具步骤边界合并送达：
 * - 先检查 isSafeToolBoundary
 * - 持锁读取 box + boundary-state，剔除已读
 * - 若有积压且通过冷却/饥饿检查：按急缓 + 防饥饿排序、组批
 * - 先吐出 stdout（崩溃点之前不改 readAt），吐出成功后再原子提交 readAt/deliveredAt、清理 rw.pending 与过时 Codex 保底队列项
 */
function deliverAtBoundary({
  input,
  line,
  engine,
  sessionId,
  readBox,
  writeBox,
  emitStdout,
  rwLoad = null,
  rwSave = null,
  deleteFallbackQueueItem = null,
  now: nowOverride,
  env = process.env,
  statePath,
}) {
  const safety = isSafeToolBoundary(input);
  if (!safety.safe) {
    return { delivered: false, reason: safety.reason };
  }
  const eng = normalizeEngine(engine);
  const key = targetKey(line, eng, sessionId);
  if (!key) return { delivered: false, reason: 'missing-target' };
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath });
    const entry = state.targets[key] || ensureTargetEntry(state, line, eng, sessionId);
    const box = readBox(line);
    const pending = collectPendingTier2(box, entry, key, sessionId);

    if (!pending.length) {
      // 已全部通过 read / UserPromptSubmit 读掉 ⇒ 清理残余状态与过时保底队列项，绝不再投
      let cleanedFallback = false;
      const staleQid = entry.fallbackWake?.queueItemId || null;
      if (entry.fallbackWake?.armed || entry.pendingMsgIds.length || entry.pendingReceipts.length) {
        entry.pendingMsgIds = [];
        entry.pendingReceipts = [];
        entry.fallbackWake.armed = false;
        entry.fallbackWake.queueItemId = null;
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath });
        if (eng === 'codex' && staleQid && typeof deleteFallbackQueueItem === 'function') {
          try {
            const dr = deleteFallbackQueueItem(staleQid);
            cleanedFallback = Boolean(dr && dr.ok);
          } catch (_) {}
        }
      }
      return { delivered: false, reason: 'no-pending-tier2', cleanedFallback };
    }

    const starve = starveMs(env);
    const cd = cooldownMs(env);
    const hasStarving = pending.some((m) => (t - Number(m.at || t)) >= starve);
    const hasUrgent = pending.some(isUrgentMsg);
    if (cd > 0 && !hasStarving && !hasUrgent && entry.lastBoundaryDeliverAt > 0 && (t - entry.lastBoundaryDeliverAt) < cd) {
      return { delivered: false, reason: 'cooldown', pendingCount: pending.length };
    }

    const ordered = sortBoundaryMessages(pending, t, starve);
    const { out, seen, remaining } = formatBoundaryBatch(line, ordered, t, { env });
    if (!seen.length) {
      return { delivered: false, reason: 'empty-batch' };
    }

    const payload = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: safety.eventName,
        additionalContext: out,
      },
    });

    // 崩溃测试点 & 两阶段送达：必须先成功吐出 stdout，才提交已读/已送达状态
    if (env.INBOX_BOUNDARY_SIMULATE_CRASH === 'before_stdout') {
      throw new Error('simulated-crash-before-stdout');
    }
    if (typeof emitStdout === 'function') {
      emitStdout(payload);
    }

    const batchId = randomUUID();
    const seenIds = new Set(seen.map((m) => m.id));
    for (const m of seen) {
      m.readAt = t;
      m.deliveredAt = t;
      m.deliveryState = 'delivered';
      m.deliveredVia = safety.eventName;
      m.deliveryBatchId = batchId;
    }
    writeBox(line, box);

    // 同步清理 rw.pending 中已随本批送达的回执，防止 due 事后重复叫醒
    const deliveredRcpts = entry.pendingReceipts.filter((r) => seenIds.has(r.msgId));
    if (deliveredRcpts.length && typeof rwLoad === 'function' && typeof rwSave === 'function') {
      try {
        const rw = rwLoad();
        let rwDirty = false;
        for (const r of deliveredRcpts) {
          if (r.wakeKey && !rw.woken[r.wakeKey]) {
            rw.woken[r.wakeKey] = t;
            rwDirty = true;
          }
        }
        if (Array.isArray(rw.pending?.[line])) {
          const before = rw.pending[line].length;
          rw.pending[line] = rw.pending[line].filter((x) => !seenIds.has(x.msg));
          if (!rw.pending[line].length) delete rw.pending[line];
          if (before !== (rw.pending[line]?.length || 0)) rwDirty = true;
        }
        if (rwDirty) rwSave(rw);
      } catch (_) { /* fail-open: box 已写 readAt，due 也会按 !unread 过滤 */ }
    }

    entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => !seenIds.has(id));
    entry.pendingReceipts = entry.pendingReceipts.filter((r) => !seenIds.has(r.msgId));
    entry.lastBoundaryDeliverAt = t;
    entry.updatedAt = t;

    let cleanedFallback = false;
    const oldQueueItemId = entry.fallbackWake?.queueItemId || null;
    if (remaining === 0 && entry.pendingMsgIds.length === 0) {
      entry.fallbackWake.armed = false;
      entry.fallbackWake.queueItemId = null;
      entry.fallbackWake.lastErr = null;
    }
    saveBoundaryState(state, { env, statePath });

    // 若本批已清空全部积压，尝试删除 Codex 队列中过时的保底唤醒项（绝不碰人工条目）
    if (remaining === 0 && entry.pendingMsgIds.length === 0 && eng === 'codex' && oldQueueItemId && typeof deleteFallbackQueueItem === 'function') {
      try {
        const dr = deleteFallbackQueueItem(oldQueueItemId);
        cleanedFallback = Boolean(dr && dr.ok);
      } catch (_) {
        cleanedFallback = false;
      }
    }

    return {
      delivered: true,
      eventName: safety.eventName,
      targetKey: key,
      batchId,
      deliveredCount: seen.length,
      deliveredIds: [...seenIds],
      remaining,
      cleanedFallback,
      payload,
    };
  }, { env, statePath });
}

/**
 * 在 UserPromptSubmit 或 inbox.js read 后同步清理该 targetKey 的边界状态与过时保底唤醒，
 * 确保已读信件不再触发后续边界送达或保底唤醒。
 */
function acknowledgeDelivered({
  line,
  engine,
  sessionId,
  readBox,
  deleteFallbackQueueItem = null,
  now: nowOverride,
  env = process.env,
  statePath,
}) {
  const eng = normalizeEngine(engine);
  const key = targetKey(line, eng, sessionId);
  if (!key) return { cleaned: false };
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath });
    const entry = state.targets[key];
    if (!entry) return { cleaned: false };
    const box = readBox(line);
    const pending = collectPendingTier2(box, entry, key, sessionId);
    const pendingIdSet = new Set(pending.map((m) => m.id));
    entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => pendingIdSet.has(id));
    entry.pendingReceipts = entry.pendingReceipts.filter((r) => pendingIdSet.has(r.msgId));
    entry.updatedAt = t;

    let cleanedFallback = false;
    const oldQid = entry.fallbackWake?.queueItemId || null;
    if (pending.length === 0) {
      entry.fallbackWake.armed = false;
      entry.fallbackWake.queueItemId = null;
      entry.fallbackWake.lastErr = null;
    }
    saveBoundaryState(state, { env, statePath });

    if (pending.length === 0 && eng === 'codex' && oldQid && typeof deleteFallbackQueueItem === 'function') {
      try {
        const dr = deleteFallbackQueueItem(oldQid);
        cleanedFallback = Boolean(dr && dr.ok);
      } catch (_) {}
    }
    return { cleaned: true, remaining: pending.length, cleanedFallback };
  }, { env, statePath });
}

/**
 * 按收件线同步清理所有已读完的 targetKey 边界状态与过时 Codex 保底队列项
 * （供 `inbox.js read <线名>` 在未传 session_id 时调用，防止读完后又被边界或保底重复消费）。
 */
function acknowledgeLineDelivered({
  line,
  readBox,
  deleteFallbackQueueItemForSession = null,
  now: nowOverride,
  env = process.env,
  statePath,
}) {
  if (!line) return [];
  const initial = loadBoundaryState({ env, statePath });
  const matches = Object.values(initial.targets || {}).filter((e) => e && e.line === line);
  const out = [];
  for (const e of matches) {
    const deleter = typeof deleteFallbackQueueItemForSession === 'function'
      ? (qid) => deleteFallbackQueueItemForSession(e.engine, e.sessionId, qid)
      : null;
    out.push(acknowledgeDelivered({
      line: e.line,
      engine: e.engine,
      sessionId: e.sessionId,
      readBox,
      deleteFallbackQueueItem: deleter,
      now: nowOverride,
      env,
      statePath,
    }));
  }
  return out;
}

/**
 * 保底唤醒排空（用于无安全工具边界、整轮结束或 due 巡检时对仍未读的 targetKey 仅唤醒一次）。
 * - 若目标仍在忙：保持 armed，不重复排多条。
 * - 若目标已读完：自动撤防，不唤醒。
 * - 若目标空闲且仍有未读二档积压：一次唤醒送出全部合并批次，成功后标 deliveredAt/readAt 并撤防。
 */
function flushFallbackWakes({
  readBox,
  writeBox,
  wakeTarget,
  rwLoad = null,
  rwSave = null,
  now: nowOverride,
  env = process.env,
  statePath,
}) {
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const initialState = loadBoundaryState({ env, statePath });
  const keys = Object.keys(initialState.targets || {});
  const results = [];

  for (const key of keys) {
    const res = withTargetLock(key, () => {
      const state = loadBoundaryState({ env, statePath });
      const entry = state.targets[key];
      if (!entry || !entry.fallbackWake?.armed) return null;
      const { line, engine, sessionId } = entry;
      const box = readBox(line);
      const pending = collectPendingTier2(box, entry, key, sessionId);
      if (!pending.length) {
        entry.pendingMsgIds = [];
        entry.pendingReceipts = [];
        entry.fallbackWake.armed = false;
        entry.fallbackWake.queueItemId = null;
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath });
        return { targetKey: key, status: 'cleared-already-read' };
      }

      // Codex 已有队列内保底条目且已入队成功时，不需要 due 再发第二条
      if (engine === 'codex' && entry.fallbackWake.queueItemId) {
        return { targetKey: key, status: 'codex-queue-armed', queueItemId: entry.fallbackWake.queueItemId };
      }

      const starve = starveMs(env);
      const ordered = sortBoundaryMessages(pending, t, starve);
      const { out, seen } = formatBoundaryBatch(line, ordered, t, { env, mode: 'fallback' });
      const wr = wakeTarget({ line, engine, sessionId, text: out, pending: ordered });
      if (wr && wr.status === 'busy') {
        return { targetKey: key, line, status: 'still-busy', pendingCount: pending.length };
      }
      // 纯排队/未实际送达（如 Codex 忙时落轮末队列、合并指针或仅入队）：绝不写 readAt，保持 armed 并记录 queueItemId
      if (wr && (wr.queuedForTurnEnd || wr.queuedOnly || wr.mergedPointerOnly)) {
        if (wr.queueItemId) entry.fallbackWake.queueItemId = wr.queueItemId;
        entry.fallbackWake.armed = true;
        entry.fallbackWake.lastErr = null;
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath });
        return { targetKey: key, line, status: 'queued-turn-end', queueItemId: entry.fallbackWake.queueItemId || null, pendingCount: pending.length };
      }
      if (wr && wr.status === 'sent') {
        const seenIds = new Set(seen.map((m) => m.id));
        for (const m of seen) {
          m.readAt = t;
          m.deliveredAt = t;
          m.deliveryState = 'delivered';
          m.deliveredVia = 'fallback-wake';
        }
        writeBox(line, box);
        if (entry.pendingReceipts.length && typeof rwLoad === 'function' && typeof rwSave === 'function') {
          try {
            const rw = rwLoad();
            for (const r of entry.pendingReceipts) {
              if (seenIds.has(r.msgId) && r.wakeKey) rw.woken[r.wakeKey] = t;
            }
            if (Array.isArray(rw.pending?.[line])) {
              rw.pending[line] = rw.pending[line].filter((x) => !seenIds.has(x.msg));
              if (!rw.pending[line].length) delete rw.pending[line];
            }
            rwSave(rw);
          } catch (_) {}
        }
        entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => !seenIds.has(id));
        entry.pendingReceipts = entry.pendingReceipts.filter((r) => !seenIds.has(r.msgId));
        if (!entry.pendingMsgIds.length) {
          entry.fallbackWake.armed = false;
          entry.fallbackWake.queueItemId = null;
        }
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath });
        return { targetKey: key, line, status: 'woken', deliveredCount: seen.length, sid: wr.sid || sessionId };
      }
      entry.fallbackWake.lastErr = wr?.err || wr?.status || 'wake-failed';
      entry.updatedAt = t;
      saveBoundaryState(state, { env, statePath });
      return { targetKey: key, status: wr?.status || 'error', err: entry.fallbackWake.lastErr };
    }, { env, statePath });
    if (res) results.push(res);
  }
  return results;
}

module.exports = {
  MINUTE_MS,
  DEFAULT_STARVE_MS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_BOUNDARY_CAP,
  UNSAFE_TOOL_NAMES,
  targetKey,
  normalizeEngine,
  resolveStatePath,
  withTargetLock,
  loadBoundaryState,
  saveBoundaryState,
  isSafeToolBoundary,
  isBotCodexQueueItem,
  reorderPreservingHuman,
  isOwnFallbackQueueItem,
  fallbackMarker,
  buildFallbackWakeText,
  sortBoundaryMessages,
  formatBoundaryBatch,
  collectPendingTier2,
  enqueueTier2Busy,
  queueUrgentFallback,
  deliverAtBoundary,
  acknowledgeDelivered,
  acknowledgeLineDelivered,
  flushFallbackWakes,
};
