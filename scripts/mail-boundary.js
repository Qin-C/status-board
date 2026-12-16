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
 *    机器提醒残留自动消除严格要求：全部子条目逐个关联确切已处理证据（不可只凭 readAt），
 *    人工/未知/半批/更新过/别线程绝不碰，先写仅机器备份再逐条原子核对后删除，无安全接口降级只读。
 * 5. 三档不主动醒也不触发中途边界注入；急件可插队置顶；超饥饿阈值（默认 20m）自动提权防长期饥饿。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const receiptParse = require('./receipt-parse');
const lineAlias = require('./line-alias');
const failNotice = require(process.env.INBOX_FAIL_NOTICE_MODULE || './fail-notice');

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
// 依据: 跨进程文件锁等待上限 20s，须大于 LOCK_STALE_MS(15s) 以确保异常陈旧锁可被回收，并覆盖高负载下 4 并发发件依次执行队列 RPC 的排队耗时(12-14 实测 >5s 误报超时)。
const LOCK_WAIT_MS = 20000;
// 依据: 进程异常退出后 15s 自动回收陈旧锁，避免永久死锁。
const LOCK_STALE_MS = 15000;
// 依据: 持锁退避步长 15ms，在 5s 预算内兼顾低 CPU 占用与低并发延迟。
const LOCK_SLEEP_MS = 15;
// 依据: Codex 队列 RPC 超时上限 2s，子进程总超时 3.5s，避免拖慢工具边界钩子。
const DEFAULT_CODEX_QUEUE_RPC_TIMEOUT_MS = 2000;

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
const { RECEIPT_TAG, RECEIPT_HEAD } = receiptParse;
const URGENT_TAG = /^急(?:#[0-9a-f]{4})?$/i;
const URGENT_TEXT_HEAD = /^\s*【急(?:[^】\r\n]*)】/;

// 严格机器提醒头正则：仅匹配本系统标准机器提醒，人工输入与未知/直投条目一律归为非机器并立即脱敏。
const REMINDER_RECEIPT_WAKE_RE = /^【回执到了】发给\s+([^:：\n]+)[:：]/;
const REMINDER_INBOX_BUNDLE_RE = /^【信箱投递】发给\s+([^(\n:：]+)\(共\s*(\d+)\s*封[^)]*\)[:：]/;
const REMINDER_INBOX_SINGLE_RE = /^【信箱投递】发给\s+([^(\n:：]+)[:：]/;
const REMINDER_INBOX_DUE_RE = /^【信箱到点】发给\s+([^:：\n]+)[:：]/;
const REMINDER_INBOX_FALLBACK_RE = /^【(?:信箱待读|信箱指路)】发给\s+([^:：\n\[]+)/;
const TARGET_MARKER_RE = /\[target:([^:\]\s]+):([^\]\s]+)\]/g;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
  /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*['"]?[A-Za-z0-9._-]{12,}/i,
];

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

function lineOf(title) {
  let line = String(title || '').trim();
  const closers = [];
  const pairs = { '(': ')', '（': '）' };
  while (line) {
    const version = /v[0-9]+(?:\.[0-9]+)*$/i.exec(line);
    if (version) {
      line = line.slice(0, version.index).trimEnd();
      continue;
    }
    const end = line.at(-1);
    if (end !== ')' && end !== '）') break;
    let i = line.length;
    do {
      const ch = line[--i];
      if (ch === ')' || ch === '）') closers.push(ch);
      else if (pairs[ch]) {
        if (pairs[ch] !== closers.at(-1)) break;
        closers.pop();
      }
    } while (i > 0 && closers.length);
    if (closers.length) break;
    line = line.slice(0, i).trimEnd();
  }
  return line;
}

function canonicalLine(titleOrLine) {
  return lineAlias.canonicalizeLine(titleOrLine);
}

function targetKey(line, engine, sessionId) {
  const l = canonicalLine(line);
  const s = String(sessionId || '').trim();
  if (!l || !s) return '';
  return `${l}::${normalizeEngine(engine)}:${s}`;
}

function extractTitleVersion(title) {
  let s = String(title || '').trim();
  while (true) {
    const next = s.replace(/\s*[（(][^（）()]*[）)]\s*$/, '').trim();
    if (next === s) break;
    s = next;
  }
  const m = /(?:^|\s)(v[0-9]+(?:\.[0-9]+)*)$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

function isMessageForTarget(m, { line = '', engine = '', sessionId = '', title = '' } = {}) {
  if (!m) return false;
  const sid = String(sessionId || '').trim();
  if (m.toSessionId && sid && m.toSessionId !== sid) return false;
  const eng = engine ? normalizeEngine(engine) : '';
  if (m.toEngine && eng && normalizeEngine(m.toEngine) !== eng) return false;
  if (m.toTitle) {
    const canon = canonicalLine(line);
    const msgLine = canonicalLine(m.toTitle);
    if (canon && msgLine && msgLine !== canon) return false;
    const msgVer = extractTitleVersion(m.toTitle);
    const targetVer = extractTitleVersion(title);
    if (msgVer && targetVer && msgVer !== targetVer) return false;
  }
  return true;
}

function sha256(str) {
  return createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function keyHash(key) {
  return sha256(key).slice(0, 16);
}

function containsPotentialCredential(text) {
  const s = String(text || '');
  return SECRET_PATTERNS.some((re) => re.test(s));
}

function resolveInboxDir(opts = {}) {
  const env = opts.env || process.env;
  if (opts.inboxDir) return opts.inboxDir;
  if (opts.statePath) return path.dirname(opts.statePath);
  if (env.INBOX_DIR) return env.INBOX_DIR;
  if (env.INBOX_BOUNDARY_STATE) return path.dirname(env.INBOX_BOUNDARY_STATE);
  return path.join(os.homedir(), '.status-board', 'inbox');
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

function resolveBackupDir(opts = {}) {
  const env = opts.env || process.env;
  if (opts.backupDir) return opts.backupDir;
  if (env.INBOX_BOUNDARY_BACKUP_DIR) return env.INBOX_BOUNDARY_BACKUP_DIR;
  return path.join(resolveInboxDir(opts), '.mail-boundary-backups');
}

function resolveOpenTodosPath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.openTodosPath) return opts.openTodosPath;
  if (env.INBOX_OPEN_TODOS_PATH) return env.INBOX_OPEN_TODOS_PATH;
  return path.join(resolveInboxDir(opts), '.mail-open-todos.json');
}

function loadOpenTodos(opts = {}) {
  const file = resolveOpenTodosPath(opts);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.targets !== 'object' || Array.isArray(parsed.targets)) {
      throw new Error('已读待办台账结构损坏');
    }
    return { version: 1, targets: parsed.targets, recoveredFromCorrupt: false };
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { version: 1, targets: {}, recoveredFromCorrupt: false };
    }
    try {
      if (fs.existsSync(file)) {
        const bad = `${file}.${Date.now()}.bad`;
        fs.renameSync(file, bad);
      }
    } catch (_) {}
    return { version: 1, targets: {}, recoveredFromCorrupt: true };
  }
}

function saveOpenTodos(store, opts = {}) {
  const file = resolveOpenTodosPath(opts);
  writeAtomic(file, JSON.stringify({ version: 1, targets: store.targets || {} }, null, 2) + '\n');
}

function ensureOpenTodoBucket(store, line, engine, sessionId) {
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, engine, sessionId);
  if (!key) return null;
  if (!store.targets[key] || typeof store.targets[key] !== 'object') {
    store.targets[key] = {
      line: canonLine,
      engine: normalizeEngine(engine),
      sessionId,
      items: {},
      updatedAt: 0,
    };
  }
  const bucket = store.targets[key];
  if (!bucket.items || typeof bucket.items !== 'object' || Array.isArray(bucket.items)) {
    bucket.items = {};
  }
  return bucket;
}

function messagePriorityLabel(m, now, starveThresholdMs) {
  if (!m) return 'notice';
  if (isUrgentMsg(m)) return 'urgent';
  const age = Math.max(0, now - Number(m.at || now));
  if (starveThresholdMs > 0 && age >= starveThresholdMs) return 'starving';
  if (isAskMsg(m)) return 'ask';
  if (isReceiptMsg(m)) return 'receipt';
  return 'notice';
}

function summarizeMessagePriority(msgs, now, starveThresholdMs = DEFAULT_STARVE_MS) {
  const list = Array.isArray(msgs) ? msgs.filter(Boolean) : [];
  const summary = {
    total: list.length,
    urgent: 0,
    starving: 0,
    ask: 0,
    receipt: 0,
    notice: 0,
    codes: [],
    receiptCodes: [],
    askCodes: [],
  };
  const codeSet = new Set();
  const rcptCodeSet = new Set();
  const askCodeSet = new Set();
  for (const m of list) {
    const label = messagePriorityLabel(m, now, starveThresholdMs);
    summary[label] += 1;
    if (m.ask) {
      const c = String(m.ask).toLowerCase();
      codeSet.add(c);
      askCodeSet.add(c);
    }
    if (isReceiptMsg(m)) {
      for (const c of extractReceiptCodes(m)) {
        codeSet.add(c);
        rcptCodeSet.add(c);
      }
    }
  }
  summary.codes = [...codeSet];
  summary.receiptCodes = [...rcptCodeSet];
  summary.askCodes = [...askCodeSet];
  return summary;
}

function upsertOpenTodos({
  line,
  engine = 'codex',
  sessionId,
  entries = [],
  migrationMeta = null,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  openTodosPath,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (!key) return { ok: false, migratedCount: 0, openCount: 0, items: [] };
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const starve = starveMs(env);
  const store = loadOpenTodos({ env, statePath, inboxDir, openTodosPath });
  const bucket = ensureOpenTodoBucket(store, canonLine, eng, sessionId);
  let migratedCount = 0;
  const touched = [];

  for (const sub of Array.isArray(entries) ? entries : []) {
    const m = sub?.msg || sub;
    if (!m || !m.id) continue;
    const codes = [];
    if (m.ask) codes.push(String(m.ask).toLowerCase());
    if (isReceiptMsg(m)) {
      for (const c of extractReceiptCodes(m)) {
        if (!codes.includes(c)) codes.push(c);
      }
    }
    const existing = bucket.items[m.id];
    const nextItem = {
      msgId: m.id,
      line: canonLine,
      code: sub?.code || codes[0] || null,
      codes,
      tag: String(m.tag || ''),
      from: String(m.from || ''),
      at: Number(m.at || 0) || null,
      by: Number.isFinite(m.by) ? m.by : null,
      readAt: Number(m.readAt || 0) || null,
      priority: messagePriorityLabel(m, t, starve),
      status: 'open',
      sourceRef: `${canonLine}.jsonl:${m.id}`,
      migratedFrom: migrationMeta
        ? {
          ...(existing?.migratedFrom || {}),
          ...migrationMeta,
          migratedAt: migrationMeta.migratedAt || t,
        }
        : (existing?.migratedFrom || null),
      firstTrackedAt: existing?.firstTrackedAt || t,
      updatedAt: t,
    };
    if (!existing || existing.status !== 'open') migratedCount += 1;
    bucket.items[m.id] = nextItem;
    touched.push(nextItem);
  }

  bucket.updatedAt = t;
  saveOpenTodos(store, { env, statePath, inboxDir, openTodosPath });
  const openItems = Object.values(bucket.items).filter((x) => x && x.status === 'open');
  return {
    ok: true,
    path: resolveOpenTodosPath({ env, statePath, inboxDir, openTodosPath }),
    migratedCount,
    touchedCount: touched.length,
    openCount: openItems.length,
    items: touched,
  };
}

function listOpenTodos({
  line,
  engine = 'codex',
  sessionId,
  box = null,
  readSiblingBox = null,
  boardsDir = '',
  evidenceChecker = null,
  sync = false,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  openTodosPath,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (!key) return { open: [], closed: [], summary: summarizeMessagePriority([], Date.now()) };
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const starve = starveMs(env);
  const store = loadOpenTodos({ env, statePath, inboxDir, openTodosPath });
  const bucket = store.targets[key];
  if (!bucket || !bucket.items) {
    return { open: [], closed: [], summary: summarizeMessagePriority([], t, starve) };
  }
  const byId = new Map((Array.isArray(box) ? box : []).filter((m) => m && m.id).map((m) => [m.id, m]));
  let dirty = false;
  if (sync && byId.size > 0) {
    const resolvedInboxDir = resolveInboxDir({ env, statePath, inboxDir });
    const siblingCache = new Map();
    const readSibling = typeof readSiblingBox === 'function'
      ? readSiblingBox
      : (otherLine) => {
        const canonOther = canonicalLine(otherLine);
        if (!canonOther) return [];
        if (canonOther === canonLine) return Array.isArray(box) ? box : [];
        if (!siblingCache.has(canonOther)) {
          const f = path.join(resolvedInboxDir, `${String(canonOther).replace(/[\/\\:]/g, '_')}.jsonl`);
          siblingCache.set(canonOther, readJsonlReadOnly(f));
        }
        return siblingCache.get(canonOther);
      };
    for (const item of Object.values(bucket.items)) {
      if (!item || item.status !== 'open') continue;
      const m = byId.get(item.msgId);
      if (!m) continue;
      const v = verifyEntryProcessed({ msg: m, code: item.code }, {
        line: canonLine,
        inboxDir: resolvedInboxDir,
        boardsDir: boardsDir || env.INBOX_BOARDS_DIR || '',
        readSiblingBox: readSibling,
        evidenceChecker,
      });
      if (v.processed) {
        item.status = 'closed';
        item.closedAt = t;
        item.closeEvidence = v.evidence;
        item.updatedAt = t;
        dirty = true;
      } else {
        const nextPri = messagePriorityLabel(m, t, starve);
        if (item.priority !== nextPri) {
          item.priority = nextPri;
          item.updatedAt = t;
          dirty = true;
        }
      }
    }
    if (dirty) {
      bucket.updatedAt = t;
      saveOpenTodos(store, { env, statePath, inboxDir, openTodosPath });
    }
  }
  const all = Object.values(bucket.items).filter(Boolean);
  const open = all.filter((x) => x.status === 'open');
  const closed = all.filter((x) => x.status !== 'open');
  const openMsgs = open.map((x) => byId.get(x.msgId) || {
    id: x.msgId,
    tag: x.tag,
    ask: x.priority === 'ask' ? x.code : undefined,
    at: x.at,
    by: x.by,
    steer: x.priority === 'urgent',
  });
  return {
    open,
    closed,
    summary: summarizeMessagePriority(openMsgs, t, starve),
  };
}

/**
 * 按收件线（可选按 sessionId 过滤）列出所有已读未办项，供 inbox.js read / UserPromptSubmit 钩子直接可见展示，
 * 避免待办台账沦为无人读取的 sidecar。
 */
function listOpenTodosForLine({
  line,
  sessionId = '',
  box = null,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  openTodosPath,
}) {
  const canonLine = canonicalLine(line);
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const starve = starveMs(env);
  if (!canonLine) return { open: [], closed: [], summary: summarizeMessagePriority([], t, starve) };
  const store = loadOpenTodos({ env, statePath, inboxDir, openTodosPath });
  const byId = new Map((Array.isArray(box) ? box : []).filter((m) => m && m.id).map((m) => [m.id, m]));
  const openByMsgId = new Map();
  const closed = [];
  for (const bucket of Object.values(store.targets || {})) {
    if (!bucket || !bucket.items) continue;
    if (canonicalLine(bucket.line) !== canonLine) continue;
    if (sessionId && bucket.sessionId && bucket.sessionId !== sessionId) continue;
    for (const item of Object.values(bucket.items)) {
      if (!item || !item.msgId) continue;
      if (item.status === 'open') {
        if (!openByMsgId.has(item.msgId)) openByMsgId.set(item.msgId, item);
      } else {
        closed.push(item);
      }
    }
  }
  const open = [...openByMsgId.values()];
  const openMsgs = open.map((x) => byId.get(x.msgId) || {
    id: x.msgId,
    tag: x.tag,
    ask: x.priority === 'ask' ? x.code : undefined,
    at: x.at,
    by: x.by,
    steer: x.priority === 'urgent',
  });
  return {
    open,
    closed,
    summary: summarizeMessagePriority(openMsgs, t, starve),
  };
}

function formatOpenTodosSummary(openItems, line) {
  const list = Array.isArray(openItems) ? openItems.filter(Boolean) : [];
  if (!list.length) return '';
  const canon = canonicalLine(line) || String(line || '');
  const lines = [`【已读未办台账】(共 ${list.length} 项，原件保留在信箱，未凭已读自动销项):`];
  for (const item of list.slice(0, 8)) {
    const codePart = item.code ? `#${item.code}` : `#${item.msgId}`;
    const fromPart = item.from ? ` 来自 ${item.from}` : '';
    const refPart = item.sourceRef ? ` (${item.sourceRef})` : '';
    lines.push(`- [${item.tag || '信箱'}] ${codePart}${fromPart}${refPart}`);
  }
  if (list.length > 8) {
    lines.push(`... 其余 ${list.length - 8} 项见 node ~/.claude/scripts/queue-bundle-cli.js todos --line "${canon}" --session <sid>`);
  }
  return lines.join('\n');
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

const heldLocks = new Map();

function withTargetLock(key, fn, opts = {}) {
  const lockRoot = resolveLockRoot(opts);
  fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const lockDir = path.join(lockRoot, `${keyHash(key)}.lock`);
  const held = heldLocks.get(lockDir) || 0;
  if (held > 0) {
    heldLocks.set(lockDir, held + 1);
    try {
      return fn();
    } finally {
      heldLocks.set(lockDir, held);
    }
  }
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

  heldLocks.set(lockDir, 1);
  try {
    return fn();
  } finally {
    heldLocks.delete(lockDir);
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function withBoxLock(line, fn, opts = {}) {
  const canonical = canonicalLine(line);
  if (!canonical) return fn();
  return withTargetLock(`box::${canonical}`, fn, opts);
}

/**
 * 两端（Claude / Codex）统一的边界钩子引擎判别：
 * - 绝不因 hook_event_name === 'PostToolUse' 硬编码判成 codex（Claude Code 同样发 PostToolUse）；
 * - 保留 PostToolBatch -> claude；
 * - 优先使用显式声明、payload 专有字段、会话 ID 与环境变量精确比对、注册表 snap、
 *   以及 .mail-boundary-state.json 已登记 target 的 engine。
 */
function detectBoundaryEngine(input = {}, opts = {}) {
  const env = opts.env || process.env;
  if (env.INBOX_BOUNDARY_ENGINE) return normalizeEngine(env.INBOX_BOUNDARY_ENGINE);
  if (input && input.engine) return normalizeEngine(input.engine);
  const ev = String(input?.hook_event_name || '');
  if (ev === 'PostToolBatch') return 'claude';
  if (input?.thread_id || input?.threadId) return 'codex';

  const sid = String(
    opts.sessionId
    || input?.session_id
    || input?.sessionId
    || ''
  ).trim();

  const codexEnvSid = String(env.CODEX_THREAD_ID || '').trim();
  const claudeEnvSid = String(env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (sid) {
    if (codexEnvSid && sid === codexEnvSid && sid !== claudeEnvSid) return 'codex';
    if (claudeEnvSid && sid === claudeEnvSid && sid !== codexEnvSid) return 'claude';
  }

  const snap = opts.snap;
  if (sid && snap && typeof snap === 'object') {
    const lineHit = (Array.isArray(snap.lines) ? snap.lines : []).find((x) => x && x.sessionId === sid && x.engine);
    if (lineHit) return normalizeEngine(lineHit.engine);
    const rawHit = (Array.isArray(snap.allRaw) ? snap.allRaw : []).find((x) => x && x.sessionId === sid && x.engine);
    if (rawHit) return normalizeEngine(rawHit.engine);
  }

  if (sid) {
    try {
      const state = loadBoundaryState({ env, statePath: opts.statePath, inboxDir: opts.inboxDir });
      const hits = Object.values(state?.targets || {}).filter((e) => e && e.sessionId === sid && e.engine);
      if (hits.length) {
        const engines = [...new Set(hits.map((e) => normalizeEngine(e.engine)))];
        if (engines.length === 1) return engines[0];
        if (opts.line) {
          const canon = canonicalLine(opts.line);
          const lineMatch = hits.find((e) => canonicalLine(e.line) === canon);
          if (lineMatch) return normalizeEngine(lineMatch.engine);
        }
      }
    } catch (_) {}
  }

  if (!sid) {
    if (codexEnvSid && !claudeEnvSid) return 'codex';
    if (claudeEnvSid && !codexEnvSid) return 'claude';
  }

  const tp = String(input?.transcript_path || input?.transcriptPath || '');
  if (tp.includes('/.claude/') || tp.includes('\\.claude\\')) return 'claude';
  if (tp.includes('/.codex/') || tp.includes('\\.codex\\')) return 'codex';

  if (ev === 'PostToolUse' || ev === 'PreToolUse') return 'codex';
  return 'claude';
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
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, engine, sessionId);
  if (!key) return null;
  if (!state.targets[key]) {
    state.targets[key] = {
      line: canonLine,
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
        msgIds: [],
        textSha256: null,
      },
      lastBoundaryDeliverAt: 0,
      updatedAt: 0,
    };
  }
  const entry = state.targets[key];
  if (!Array.isArray(entry.pendingMsgIds)) entry.pendingMsgIds = [];
  if (!Array.isArray(entry.pendingReceipts)) entry.pendingReceipts = [];
  if (!entry.fallbackWake || typeof entry.fallbackWake !== 'object') {
    entry.fallbackWake = {
      armed: false,
      armedAt: 0,
      queueItemId: null,
      engine: normalizeEngine(engine),
      attempts: 0,
      lastErr: null,
      msgIds: [],
      textSha256: null,
    };
  }
  if (!Array.isArray(entry.fallbackWake.msgIds)) entry.fallbackWake.msgIds = [];
  return entry;
}

function isSafeToolBoundary(input) {
  if (!input || typeof input !== 'object') return { safe: false, reason: 'empty-input' };
  if (input.agent_id || input.is_subagent) return { safe: false, reason: 'subagent' };
  const eventName = String(input.hook_event_name || '');
  if (eventName !== 'PostToolBatch' && eventName !== 'PostToolUse' && eventName !== 'PreToolUse') {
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

function isUrgentMsg(m, ctx = {}) {
  if (!m) return false;
  const checkMsg = m.deliveryLevel === 1 ? { ...m, deliveryLevel: 2 } : m;
  return failNotice.isAuthorizedUrgent(checkMsg, ctx);
}

function isReceiptMsg(m) {
  if (!m) return false;
  return receiptParse.isReceiptMessage(m.tag, m.text);
}

function isAskMsg(m) {
  return Boolean(m && (m.ask || ASK_TAG.test(String(m.tag || ''))));
}

function extractHashCodes(text) {
  return receiptParse.extractHashCodes(text);
}

function extractReceiptCodes(m) {
  return receiptParse.extractReceiptCodes(m);
}

function sanitizePendingReceipts(pendingReceipts, msgById) {
  if (!Array.isArray(pendingReceipts) || !pendingReceipts.length) return [];
  const out = [];
  const seen = new Set();
  for (const r of pendingReceipts) {
    if (!r || !r.msgId || !r.code) continue;
    const msg = msgById.get(r.msgId);
    if (!msg) continue;
    if (!receiptParse.isValidPendingReceiptCode(msg, r.code)) continue;
    const dedupeKey = `${r.msgId}|${r.wakeKey || String(r.code).toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(r);
  }
  return out;
}

function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fallbackMarker(line, engine, sessionId) {
  return `【信箱待读】发给 ${canonicalLine(line)} [target:${normalizeEngine(engine)}:${sessionId}]`;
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
  const names = lineAlias.equivalentLineNames(line);
  if (!txt || !names.length) return false;
  if (sessionId) {
    for (const nm of names) {
      const prefix = `【信箱待读】发给 ${nm} [target:${normalizeEngine(engine)}:${sessionId}]`;
      if (txt.startsWith(prefix)) return true;
    }
    // 若条目显式带 [target:...] 且不属于当前 sessionId，严守换棒隔离绝不误认
    if (/\[target:[^\]]+\]/.test(txt)) return false;
  }
  return names.some((nm) => {
    const escapedLine = escapeRegExp(nm);
    return new RegExp(`^【(?:信箱投递|信箱指路|信箱待读)】发给 ${escapedLine}(?:[:：]|\\(共\\s*\\d+\\s*封|\\s*\\[)`).test(txt);
  });
}

function buildFallbackWakeText({
  line,
  engine,
  sessionId,
  pendingCount,
  unreadCount,
  receiptCodes = [],
  urgentCount = 0,
  askCount = 0,
  starvingCount = 0,
  openTodoCount = 0,
}) {
  const canonLine = canonicalLine(line) || String(line || '');
  const prefix = fallbackMarker(canonLine, engine, sessionId);
  const effectiveUnread = Number.isFinite(unreadCount) ? Math.max(0, Math.floor(unreadCount)) : Math.max(0, Math.floor(Number(pendingCount || 0)));
  const cleanReceipts = [...new Set((Array.isArray(receiptCodes) ? receiptCodes : []).map((c) => String(c || '').replace(/^#/, '').toLowerCase()).filter(Boolean))];
  const priorityParts = [];
  if (urgentCount > 0) priorityParts.push(`含 ${urgentCount} 条急件`);
  if (starvingCount > 0) priorityParts.push(`含 ${starvingCount} 条久等提权`);
  if (askCount > 0) priorityParts.push(`含 ${askCount} 条要你做`);
  if (cleanReceipts.length > 0) priorityParts.push(`含回执 ${cleanReceipts.slice(0, 6).map((c) => `#${c}`).join(' ')}${cleanReceipts.length > 6 ? ` 等${cleanReceipts.length}条` : ''}`);
  const parts = [`忙时有 ${effectiveUnread} 条二档新信/回执待读`];
  if (priorityParts.length > 0) parts.push(...priorityParts);
  const todoSuffix = openTodoCount > 0 ? `；另有 ${openTodoCount} 项已读待办` : '';
  return `${prefix}: ${parts.join('，')}${todoSuffix}。若当前轮工具边界已读完请直接忽略；否则按钩子处理或 node ~/.claude/scripts/inbox.js read "${canonLine}" --unread。已读需查原文用 --id。`;
}

/**
 * 严格分类单条 Codex 队列项：
 * - 非纯文本、人工输入、未知格式或含疑似凭据一律立即丢弃正文返回脱敏对象（绝不落盘/不打印/不删）。
 * - 显式 [target:<eng>:<sid>] 或收件线不匹配当前目标线程 ⇒ 标记 other-thread，绝不碰。
 */
function classifyCodexMachineReminder(item, { line, engine = 'codex', sessionId = '' } = {}) {
  const id = String(item?.id || '');
  const inputs = Array.isArray(item?.input) ? item.input : [];
  if (!id || !inputs.length || inputs.some((x) => !x || x.type !== 'text' || typeof x.text !== 'string')) {
    return { id, isMachine: false, belongsToTarget: false, kind: 'non-machine', redacted: true, keepReason: 'human-or-unknown' };
  }
  const txt = codexItemText(item);
  if (!txt) {
    return { id, isMachine: false, belongsToTarget: false, kind: 'non-machine', redacted: true, keepReason: 'human-or-unknown' };
  }
  if (containsPotentialCredential(txt)) {
    return { id, isMachine: false, belongsToTarget: false, kind: 'credential-redacted', redacted: true, keepReason: 'credential-risk' };
  }

  let kind = null;
  let targetLine = '';
  let declaredCount = null;
  let m;
  if ((m = REMINDER_RECEIPT_WAKE_RE.exec(txt))) {
    kind = 'receipt-wake';
    targetLine = m[1].trim();
  } else if ((m = REMINDER_INBOX_BUNDLE_RE.exec(txt))) {
    kind = 'inbox-bundle';
    targetLine = m[1].trim();
    declaredCount = Number(m[2]);
  } else if ((m = REMINDER_INBOX_SINGLE_RE.exec(txt))) {
    kind = 'inbox-single';
    targetLine = m[1].trim();
    declaredCount = 1;
  } else if ((m = REMINDER_INBOX_DUE_RE.exec(txt))) {
    kind = 'inbox-due';
    targetLine = m[1].trim();
  } else if ((m = REMINDER_INBOX_FALLBACK_RE.exec(txt))) {
    kind = 'inbox-fallback';
    targetLine = m[1].trim();
    const cm = /(?:忙时有|待读)\s*(\d+)\s*条/.exec(txt);
    if (cm) declaredCount = Number(cm[1]);
  } else {
    return { id, isMachine: false, belongsToTarget: false, kind: 'human-or-unknown', redacted: true, keepReason: 'human-or-unknown' };
  }

  const normalizedEng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  let belongsToTarget = Boolean(canonLine && canonicalLine(targetLine) === canonLine);
  let keepReason = belongsToTarget ? null : 'other-thread';

  if (belongsToTarget && sessionId) {
    const markerRe = new RegExp(TARGET_MARKER_RE.source, 'g');
    let mm;
    while ((mm = markerRe.exec(txt)) !== null) {
      const mEng = normalizeEngine(mm[1]);
      const mSid = String(mm[2] || '').trim();
      if (mEng !== normalizedEng || mSid !== sessionId) {
        belongsToTarget = false;
        keepReason = 'other-thread';
        break;
      }
    }
  }

  return {
    id,
    isMachine: true,
    belongsToTarget,
    kind,
    targetLine,
    declaredCount,
    redacted: false,
    keepReason,
    textSha256: sha256(txt),
    exactText: txt,
  };
}

function parseInboxBlockHeader(block) {
  const firstLine = String(block || '').split('\n')[0] || '';
  const m = /^-\s*\[([^\]]+)\]\s+(\d{2}-\d{2}\s+\d{2}:\d{2})\s+来自\s+([^:(（\n]+?)(?:\([^)]*\))?[:：](.*)$/.exec(firstLine);
  if (m) {
    return {
      tag: m[1].trim(),
      sentStamp: m[2].trim(),
      from: m[3].trim(),
      bodyHead: m[4].trim(),
      raw: block,
    };
  }
  const tagOnly = /^-\s*\[([^\]]+)\]/.exec(firstLine);
  return {
    tag: tagOnly ? tagOnly[1].trim() : '',
    sentStamp: '',
    from: '',
    bodyHead: '',
    raw: block,
  };
}

function narrowBlockCandidates(candidates, parsedBlock, queueItemId) {
  if (!candidates.length) return { msg: null, ambiguous: false };
  if (candidates.length === 1) return { msg: candidates[0], ambiguous: false };

  let pool = candidates;
  const bySlot = pool.filter((m) => m.codexQueueItemId === queueItemId);
  if (bySlot.length === 1) return { msg: bySlot[0], ambiguous: false };
  if (bySlot.length > 1) pool = bySlot;

  if (parsedBlock.sentStamp) {
    const byStamp = pool.filter((m) => stamp(m.at) === parsedBlock.sentStamp);
    if (byStamp.length === 1) return { msg: byStamp[0], ambiguous: false };
    if (byStamp.length > 1) pool = byStamp;
  }

  if (parsedBlock.from) {
    const byFrom = pool.filter((m) => m.from === parsedBlock.from || canonicalLine(m.from) === canonicalLine(parsedBlock.from));
    if (byFrom.length === 1) return { msg: byFrom[0], ambiguous: false };
    if (byFrom.length > 1) pool = byFrom;
  }

  if (parsedBlock.bodyHead) {
    const head = parsedBlock.bodyHead.replace(/…$/, '');
    if (head) {
      const byBody = pool.filter((m) => String(m.text || '').trim().startsWith(head.slice(0, 24)));
      if (byBody.length === 1) return { msg: byBody[0], ambiguous: false };
      if (byBody.length > 1) pool = byBody;
    }
  }

  const uniqueIds = [...new Set(pool.map((m) => m.id).filter(Boolean))];
  if (uniqueIds.length === 1) return { msg: pool[pool.length - 1], ambiguous: false };
  return { msg: null, ambiguous: true, candidates: pool };
}

function matchInboxBlockToMessage(parsedBlock, box, queueItemId, targetCtx = null) {
  const targetFilter = (m) => !targetCtx?.sessionId || isMessageForTarget(m, targetCtx);
  const tag = parsedBlock.tag;
  const askMatch = ASK_TAG.exec(tag);
  if (askMatch) {
    const code = askMatch[1].toLowerCase();
    const candidates = box.filter((m) => m && targetFilter(m) && String(m.ask || '').toLowerCase() === code);
    return narrowBlockCandidates(candidates, parsedBlock, queueItemId);
  }

  if (RECEIPT_TAG.test(tag)) {
    const codes = extractHashCodes(tag);
    const candidates = box.filter((m) => {
      if (!m || !targetFilter(m) || !isReceiptMsg(m)) return false;
      if (codes.length) {
        const mCodes = extractReceiptCodes(m);
        return codes.every((c) => mCodes.includes(c));
      }
      return true;
    });
    return narrowBlockCandidates(candidates, parsedBlock, queueItemId);
  }

  // 知会 / 急 等普通信件
  const candidates = box.filter((m) => {
    if (!m || !targetFilter(m)) return false;
    if (tag && String(m.tag || '') !== tag) return false;
    if (parsedBlock.from && m.from !== parsedBlock.from && canonicalLine(m.from) !== canonicalLine(parsedBlock.from)) return false;
    if (parsedBlock.sentStamp && stamp(m.at) !== parsedBlock.sentStamp) return false;
    if (parsedBlock.bodyHead) {
      const head = parsedBlock.bodyHead.replace(/…$/, '');
      if (head && !String(m.text || '').trim().startsWith(head.slice(0, 24))) return false;
    }
    return true;
  });
  return narrowBlockCandidates(candidates, parsedBlock, queueItemId);
}

/**
 * 将单条机器提醒拆解并逐个关联到信箱记录；只要有任何未知/未关联/歧义/声明数矛盾/被外部更新的子项即返回 ok:false。
 * 同时精确记录重复子项（duplicateEntries）与合并编号，供只读诊断与可控迁移使用。
 */
function linkReminderEntries(classified, { line, box, entry, engine = '', sessionId = '' } = {}) {
  const safeBox = Array.isArray(box) ? box : [];
  const targetCtx = { line, engine, sessionId };
  const targetBox = sessionId ? safeBox.filter((m) => isMessageForTarget(m, targetCtx)) : safeBox;
  const txt = classified.exactText || '';
  const linked = [];
  const duplicateEntries = [];
  const seenMsgIds = new Set();
  const addLinked = (subKind, code, msg, dupMeta = null) => {
    if (!msg || !msg.id) return false;
    const resolvedCode = code || msg.ask || extractReceiptCodes(msg)[0] || null;
    if (seenMsgIds.has(msg.id)) {
      if (dupMeta) {
        duplicateEntries.push({
          msgId: msg.id,
          code: resolvedCode,
          tag: dupMeta.tag || msg.tag || '',
          blockIndex: dupMeta.blockIndex,
        });
      }
      return false;
    }
    seenMsgIds.add(msg.id);
    linked.push({ kind: subKind, code: resolvedCode, msg });
    return true;
  };

  if (classified.kind === 'receipt-wake') {
    const firstLine = txt.split('\n')[0] || '';
    const afterHead = firstLine.replace(REMINDER_RECEIPT_WAKE_RE, '');
    const wakePart = afterHead.split('到了')[0] || afterHead;
    const codes = extractHashCodes(wakePart);
    if (!codes.length) {
      return { ok: false, keepReason: 'unknown-entries', entries: [], codes: [], duplicateEntries: [] };
    }
    for (const code of codes) {
      const matches = targetBox.filter((m) => m && isReceiptMsg(m) && extractReceiptCodes(m).includes(code));
      if (!matches.length) {
        return { ok: false, keepReason: 'unlinked-entry', detail: `#${code}`, entries: linked, codes, duplicateEntries };
      }
      // 若同号存在任一未读回执，绝不消除
      const unreadMatch = matches.find((m) => !m.readAt && !m.withdrawnAt);
      if (unreadMatch) {
        return { ok: false, keepReason: 'unread-entry', detail: `#${code}`, entries: linked, codes, duplicateEntries };
      }
      addLinked('receipt', code, matches[matches.length - 1]);
    }
    return {
      ok: true,
      entries: linked,
      codes,
      duplicateEntries,
      declaredCount: codes.length,
      uniqueCount: linked.length,
    };
  }

  if (classified.kind === 'inbox-fallback') {
    const fw = entry?.fallbackWake;
    if (fw && fw.queueItemId === classified.id && fw.textSha256 && fw.textSha256 !== classified.textSha256) {
      return { ok: false, keepReason: 'updated-since-armed', entries: [], codes: extractHashCodes(txt), duplicateEntries: [] };
    }
    const codes = extractHashCodes(txt);
    const byId = new Map(safeBox.filter((m) => m && m.id).map((m) => [m.id, m]));
    if (fw && fw.queueItemId === classified.id && Array.isArray(fw.msgIds)) {
      for (const id of fw.msgIds) {
        const m = byId.get(id);
        if (!m) {
          return { ok: false, keepReason: 'unlinked-entry', detail: id, entries: linked, codes, duplicateEntries };
        }
        addLinked(isAskMsg(m) ? 'ask' : isReceiptMsg(m) ? 'receipt' : 'notice', null, m);
      }
    }
    for (const m of targetBox) {
      if (m && m.codexQueueItemId === classified.id) {
        addLinked(isAskMsg(m) ? 'ask' : isReceiptMsg(m) ? 'receipt' : 'notice', null, m);
      }
    }
    for (const code of codes) {
      const matched = targetBox.filter((m) =>
        m && (String(m.ask || '').toLowerCase() === code || (isReceiptMsg(m) && extractReceiptCodes(m).includes(code)))
      );
      if (!matched.length) {
        return { ok: false, keepReason: 'unlinked-entry', detail: `#${code}`, entries: linked, codes, duplicateEntries };
      }
      addLinked(isAskMsg(matched[matched.length - 1]) ? 'ask' : 'receipt', code, matched[matched.length - 1]);
    }
    if (!linked.length) {
      return { ok: false, keepReason: 'unlinked-entries', entries: [], codes, duplicateEntries };
    }
    if (Number.isFinite(classified.declaredCount) && classified.declaredCount > 0 && linked.length < classified.declaredCount) {
      return { ok: false, keepReason: 'unlinked-entries', detail: `${linked.length}/${classified.declaredCount}`, entries: linked, codes, duplicateEntries };
    }
    return {
      ok: true,
      entries: linked,
      codes,
      duplicateEntries,
      declaredCount: classified.declaredCount,
      uniqueCount: linked.length,
    };
  }

  // inbox-bundle / inbox-single / inbox-due
  const bodyLines = txt.split('\n').slice(1);
  const blocks = [];
  const trailingLines = [];
  for (const ln of bodyLines) {
    if (/^-\s*\[/.test(ln)) {
      blocks.push(ln);
    } else if (REMINDER_INBOX_FALLBACK_RE.test(ln.trim())) {
      trailingLines.push(ln.trim());
    } else if (blocks.length > 0 && trailingLines.length === 0) {
      blocks[blocks.length - 1] += `\n${ln}`;
    } else if (ln.trim()) {
      trailingLines.push(ln.trim());
    }
  }

  const recognizedPointers = [];
  const canonLine = canonicalLine(line);
  for (const tl of trailingLines) {
    const pm = REMINDER_INBOX_FALLBACK_RE.exec(tl);
    if (!pm || canonicalLine(pm[1].trim()) !== canonLine) {
      return { ok: false, keepReason: 'unknown-entries', entries: [], codes: extractHashCodes(txt), duplicateEntries: [] };
    }
    recognizedPointers.push(tl);
  }

  if (!blocks.length) {
    return { ok: false, keepReason: 'unknown-entries', entries: [], codes: extractHashCodes(txt), duplicateEntries: [] };
  }
  const parsedSlotCount = blocks.length + recognizedPointers.length;
  if (classified.kind === 'inbox-bundle' && Number.isFinite(classified.declaredCount) && classified.declaredCount > 0) {
    if (parsedSlotCount < classified.declaredCount) {
      return {
        ok: false,
        keepReason: 'unparseable-bundle',
        detail: `${parsedSlotCount}/${classified.declaredCount}`,
        entries: [],
        codes: extractHashCodes(txt),
        duplicateEntries: [],
      };
    }
    if (parsedSlotCount > classified.declaredCount) {
      return {
        ok: false,
        keepReason: 'declared-count-mismatch',
        detail: `${parsedSlotCount}/${classified.declaredCount}`,
        entries: [],
        codes: extractHashCodes(txt),
        duplicateEntries: [],
      };
    }
  }

  const allCodes = new Set();
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const parsed = parseInboxBlockHeader(block);
    const matchRes = matchInboxBlockToMessage(parsed, targetBox, classified.id, targetCtx);
    if (matchRes.ambiguous) {
      return {
        ok: false,
        keepReason: 'ambiguous-match',
        detail: `${parsed.tag || 'block'}(${matchRes.candidates.length} candidates)`,
        entries: linked,
        codes: [...allCodes],
        duplicateEntries,
      };
    }
    const matched = matchRes.msg;
    if (!matched) {
      return { ok: false, keepReason: 'unlinked-entry', detail: parsed.tag || 'block', entries: linked, codes: [...allCodes], duplicateEntries };
    }
    const subKind = isAskMsg(matched) ? 'ask' : isReceiptMsg(matched) ? 'receipt' : 'notice';
    const subCodes = [];
    if (matched.ask) subCodes.push(String(matched.ask).toLowerCase());
    if (isReceiptMsg(matched)) {
      for (const rc of extractReceiptCodes(matched)) {
        if (!subCodes.includes(rc)) subCodes.push(rc);
      }
    }
    for (const sc of subCodes) allCodes.add(sc);
    addLinked(subKind, subCodes[0] || null, matched, { tag: parsed.tag, blockIndex: i });
  }

  // 合并进来的所有 codexQueueItemId 引用记录也必须全部关联并核验，杜绝半批误删
  for (const m of targetBox) {
    if (m && m.codexQueueItemId === classified.id) {
      const subKind = isAskMsg(m) ? 'ask' : isReceiptMsg(m) ? 'receipt' : 'notice';
      const subCodes = [];
      if (m.ask) subCodes.push(String(m.ask).toLowerCase());
      if (isReceiptMsg(m)) {
        for (const rc of extractReceiptCodes(m)) {
          if (!subCodes.includes(rc)) subCodes.push(rc);
        }
      }
      for (const sc of subCodes) allCodes.add(sc);
      addLinked(subKind, subCodes[0] || null, m);
    }
  }

  for (const ptr of recognizedPointers) {
    for (const code of extractHashCodes(ptr)) {
      allCodes.add(code);
      const matched = targetBox.filter((m) =>
        m && (String(m.ask || '').toLowerCase() === code || (isReceiptMsg(m) && extractReceiptCodes(m).includes(code)))
      );
      if (!matched.length) {
        return { ok: false, keepReason: 'unlinked-entry', detail: `#${code}`, entries: linked, codes: [...allCodes], duplicateEntries };
      }
      addLinked(isAskMsg(matched[matched.length - 1]) ? 'ask' : 'receipt', code, matched[matched.length - 1]);
    }
  }

  return {
    ok: true,
    entries: linked,
    codes: [...allCodes],
    duplicateEntries,
    declaredCount: classified.declaredCount,
    uniqueCount: linked.length,
    rawBlockCount: blocks.length,
    pointerCount: recognizedPointers.length,
  };
}

function readJsonlReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const out = [];
    for (const row of raw.split('\n')) {
      if (!row.trim()) continue;
      try { out.push(JSON.parse(row)); } catch (_) {}
    }
    return out;
  } catch (_) {
    return [];
  }
}

function hasBoardSelfCloseEvidence(boardsDir, code) {
  if (!boardsDir || !code) return null;
  try {
    if (!fs.existsSync(boardsDir)) return null;
    const files = fs.readdirSync(boardsDir).filter((f) => f.endsWith('.html') && !f.startsWith('_'));
    const needle = `#${String(code).toLowerCase()}`;
    for (const f of files) {
      let html;
      try { html = fs.readFileSync(path.join(boardsDir, f), 'utf8'); } catch (_) { continue; }
      const lower = html.toLowerCase();
      let pos = lower.indexOf(needle);
      while (pos >= 0) {
        const slice = html.slice(Math.max(0, pos - 200), pos + 400);
        if (slice.includes('自收:')) return `board-self-closed:${f}:#${code}`;
        pos = lower.indexOf(needle, pos + needle.length);
      }
    }
  } catch (_) {}
  return null;
}

/**
 * 核验单条子项是否具备「确切已处理证据」（严格禁止只凭 readAt 判定已处理）。
 */
function verifyEntryProcessed(subEntry, ctx = {}) {
  const m = subEntry?.msg;
  if (!m) return { processed: false, reason: 'unlinked-entry' };
  if (m.withdrawnAt) {
    return { processed: true, evidence: `withdrawn:${m.id}` };
  }
  if (!m.readAt && !m.deliveredAt) {
    return { processed: false, reason: 'unread-entry' };
  }
  if (m.processedAt || m.handledAt || m.resolvedAt) {
    return { processed: true, evidence: `explicit-processed:${m.id}` };
  }
  if (typeof ctx.evidenceChecker === 'function') {
    try {
      const custom = ctx.evidenceChecker(m, subEntry, ctx);
      if (custom && custom.processed) {
        return { processed: true, evidence: String(custom.evidence || `custom-evidence:${m.id}`) };
      }
    } catch (_) {}
  }
  // 经由安全工具步骤边界（PostToolUse / PreToolUse / PostToolBatch）已确认吐出 stdout 并写齐 deliveryBatchId
  if (
    m.deliveredAt &&
    m.deliveryState === 'delivered' &&
    m.deliveryBatchId &&
    (m.deliveredVia === 'PostToolUse' || m.deliveredVia === 'PreToolUse' || m.deliveredVia === 'PostToolBatch')
  ) {
    return { processed: true, evidence: `boundary-delivered:${m.deliveredVia}:${m.deliveryBatchId}` };
  }

  const line = canonicalLine(ctx.line || '');
  const senderLine = canonicalLine(m.from);
  const readSibling = typeof ctx.readSiblingBox === 'function' ? ctx.readSiblingBox : () => [];

  // 派活【要你做#xxxx】：必须有收件线回发给发件线的同号回执作为双向闭环证据
  if (isAskMsg(m)) {
    const code = String(m.ask || subEntry.code || '').toLowerCase();
    if (code && senderLine) {
      const senderBox = readSibling(senderLine);
      const rcpt = senderBox.find((r) =>
        r &&
        !r.withdrawnAt &&
        canonicalLine(r.from) === line &&
        (!m.toSessionId || !r.fromSessionId || r.fromSessionId === m.toSessionId) &&
        Number(r.at || 0) >= Number(m.at || 0) &&
        isReceiptMsg(r) &&
        extractReceiptCodes(r).includes(code)
      );
      if (rcpt) {
        return { processed: true, evidence: `receipt-sent:${senderLine}.jsonl:${rcpt.id || code}` };
      }
    }
    return { processed: false, reason: 'read-only-no-processed-evidence' };
  }

  // 回执【回执#xxxx】：必须有后续处置动作（向发件线发出的含同号确认/后续派活）或板面自收证据
  if (isReceiptMsg(m)) {
    const codes = subEntry.code ? [String(subEntry.code).toLowerCase()] : extractReceiptCodes(m);
    if (codes.length && senderLine) {
      const senderBox = readSibling(senderLine);
      for (const code of codes) {
        const re = new RegExp(`#${code}(?![0-9a-f])`, 'i');
        const followup = senderBox.find((r) =>
          r &&
          canonicalLine(r.from) === line &&
          Number(r.at || 0) >= Number(m.at || 0) &&
          (re.test(String(r.text || '')) || re.test(String(r.tag || '')))
        );
        if (followup) {
          return { processed: true, evidence: `followup:${senderLine}.jsonl:${followup.id || code}` };
        }
        const boardEv = hasBoardSelfCloseEvidence(ctx.boardsDir, code);
        if (boardEv) {
          return { processed: true, evidence: boardEv };
        }
      }
    }
    return { processed: false, reason: 'read-only-no-processed-evidence' };
  }

  // 普通知会/急件：没有 boundary-delivered / processedAt / withdrawnAt / custom evidence 时，绝不凭 readAt 消除
  return { processed: false, reason: 'read-only-no-processed-evidence' };
}

function resolveCodexQueueSocket(env = process.env, opts = {}) {
  const codexHome = opts.codexHome || env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const socketPath = opts.socketPath
    || env.LINE_REGISTRY_CODEX_SOCKET
    || env.CODEX_DAEMON_SOCKET
    || path.join(codexHome, 'app-server-control', 'app-server-control.sock');
  const scriptsDir = opts.scriptsDir || env.INBOX_SCRIPTS_DIR || __dirname;
  const inboxScript = opts.inboxScript || env.INBOX_TEST_TARGET || path.join(scriptsDir, 'inbox.js');
  return { socketPath, remote: `unix://${socketPath}`, inboxScript };
}

function isRealUnixSocket(socketPath) {
  if (!socketPath) return false;
  try {
    return fs.statSync(socketPath).isSocket();
  } catch (_) {
    return false;
  }
}

/**
 * 构造安全的 Codex 队列只读+删除接口（通过 inbox.js _codex-steer 调用 thread/queue/list 与 thread/queue/delete）。
 * 无真实 Unix socket 或脚本不可用时返回 null，调用方必须降级为只读报告、绝不触碰队列。
 */
function createCodexQueueOps(sessionId, opts = {}) {
  const env = opts.env || process.env;
  if (!sessionId) return null;
  const { socketPath, remote, inboxScript } = resolveCodexQueueSocket(env, opts);
  if (!isRealUnixSocket(socketPath) || !fs.existsSync(inboxScript)) return null;
  const timeoutMs = positiveOrZeroInt(env.INBOX_CODEX_QUEUE_RPC_TIMEOUT_MS, DEFAULT_CODEX_QUEUE_RPC_TIMEOUT_MS) || DEFAULT_CODEX_QUEUE_RPC_TIMEOUT_MS;
  const callRpc = (op, extra = {}) => {
    const req = JSON.stringify({
      socketPath,
      remote,
      threadId: sessionId,
      op,
      timeoutMs,
      ...extra,
    });
    const r = cp.spawnSync(process.execPath, [inboxScript, '_codex-steer'], {
      input: req,
      encoding: 'utf8',
      timeout: timeoutMs + 1500,
      killSignal: 'SIGKILL',
      env,
    });
    try {
      const out = String(r.stdout || '').trim().split('\n').pop();
      return out ? JSON.parse(out) : { ok: false, err: String(r.stderr || r.error || `exit ${r.status}`).trim() };
    } catch (e) {
      return { ok: false, err: e.message };
    }
  };
  return {
    list: () => callRpc('queue-list'),
    delete: (queuedSubmissionId) => callRpc('queue-delete', { queuedSubmissionId }),
    update: (queuedSubmissionId, text, moveToFront = false) =>
      callRpc('queue-update', { queuedSubmissionId, text, moveToFront: Boolean(moveToFront) }),
    enqueue: (text) => {
      const bin = env.INBOX_CODEX_CMD || 'codex';
      const args = ['queue', '--thread', sessionId, '--message', text, '--remote', remote];
      const p = cp.spawnSync(bin, args, {
        encoding: 'utf8',
        timeout: timeoutMs + 1500,
        killSignal: 'SIGKILL',
        env,
      });
      if (p.status !== 0) {
        return { ok: false, err: String(p.stderr || p.stdout || p.error || `exit ${p.status}`).trim() };
      }
      const lr = callRpc('queue-list');
      const items = lr && lr.ok && Array.isArray(lr.items) ? lr.items : [];
      const matched = [...items].reverse().find((it) => codexItemText(it) === String(text || '').trim());
      return { ok: true, queueItemId: matched?.id || null };
    },
  };
}

/**
 * 计算队列身份与快照哈希：
 * - 人工/非机器/含疑似凭据条目仅纳入脱敏占位（id + NON_MACHINE），绝不哈希或暴露人工正文；
 * - 机器条目纳入 (id, kind, belongsToTarget, textSha256)，用于可控原位修正前的原子身份核验。
 */
function computeQueueIdentityHash(items, { line, engine = 'codex', sessionId = '' } = {}) {
  const safeItems = Array.isArray(items) ? items : [];
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const descriptors = safeItems.map((raw, index) => {
    const c = classifyCodexMachineReminder(raw, { line: canonLine, engine: eng, sessionId });
    if (!c.isMachine) {
      return `${index}:${c.id || ''}:NON_MACHINE:${c.kind}`;
    }
    return `${index}:${c.id}:${c.kind}:${c.belongsToTarget ? '1' : '0'}:${c.textSha256}`;
  });
  return sha256(JSON.stringify({ line: String(canonLine || ''), engine: eng, sessionId: String(sessionId || ''), descriptors }));
}

function evaluateCodexQueueItems(items, {
  line,
  engine = 'codex',
  sessionId = '',
  box = [],
  entry = null,
  resolvedInboxDir = '',
  resolvedBoardsDir = '',
  readSiblingBox = () => [],
  evidenceChecker = null,
  openTodoCount = 0,
  existingOpenTodoIds = null,
  now = Date.now(),
  env = process.env,
} = {}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const starve = starveMs(env);
  const trackedTodoIdSet = existingOpenTodoIds instanceof Set ? existingOpenTodoIds : new Set();
  const plan = [];
  const humanRedactedIds = [];

  for (const rawItem of Array.isArray(items) ? items : []) {
    const c = classifyCodexMachineReminder(rawItem, { line: canonLine, engine: eng, sessionId });
    if (!c.isMachine) {
      humanRedactedIds.push(c.id);
      plan.push({
        id: c.id,
        isMachine: false,
        belongsToTarget: false,
        kind: c.kind,
        action: 'keep',
        keepReason: c.keepReason,
        redacted: true,
      });
      continue;
    }
    if (!c.belongsToTarget) {
      plan.push({
        id: c.id,
        isMachine: true,
        belongsToTarget: false,
        kind: c.kind,
        targetLine: c.targetLine,
        action: 'keep',
        keepReason: c.keepReason || 'other-thread',
        textSha256: c.textSha256,
      });
      continue;
    }

    const linked = linkReminderEntries(c, { line: canonLine, box, entry });
    if (!linked.ok) {
      plan.push({
        id: c.id,
        isMachine: true,
        belongsToTarget: true,
        kind: c.kind,
        declaredCount: c.declaredCount,
        codes: linked.codes || [],
        action: 'keep',
        keepReason: linked.keepReason,
        ...(linked.detail ? { detail: linked.detail } : {}),
        textSha256: c.textSha256,
      });
      continue;
    }

    const processedEntries = [];
    const unreadEntries = [];
    const readUnprocessedEntries = [];

    for (const sub of linked.entries) {
      const m = sub.msg;
      const v = verifyEntryProcessed(sub, {
        line: canonLine,
        inboxDir: resolvedInboxDir,
        boardsDir: resolvedBoardsDir,
        readSiblingBox,
        evidenceChecker,
      });
      if (v.processed) {
        processedEntries.push({ ...sub, evidence: v.evidence });
      } else if (!m.readAt && !m.deliveredAt && !m.withdrawnAt) {
        unreadEntries.push({ ...sub, reason: v.reason });
      } else {
        readUnprocessedEntries.push({ ...sub, reason: v.reason });
      }
    }

    const unreadSummary = summarizeMessagePriority(unreadEntries.map((x) => x.msg), now, starve);
    const readUnprocessedSummary = summarizeMessagePriority(readUnprocessedEntries.map((x) => x.msg), now, starve);
    const unmigratedReadOnlyEntries = readUnprocessedEntries.filter((x) => !trackedTodoIdSet.has(x.msg.id));

    let action = 'keep';
    let keepReason = null;
    let replacementText = null;

    if (unreadEntries.length === 0 && readUnprocessedEntries.length === 0) {
      action = 'delete-processed';
    } else if (unreadEntries.length === 0 && readUnprocessedEntries.length > 0) {
      action = 'migrate-to-open-todos-and-clear-queue';
    } else if (unreadEntries.length > 0) {
      const nextOpenTodos = Math.max(openTodoCount, trackedTodoIdSet.size) + unmigratedReadOnlyEntries.length;
      const pointerText = buildFallbackWakeText({
        line: canonLine,
        engine: eng,
        sessionId,
        unreadCount: unreadSummary.total,
        urgentCount: unreadSummary.urgent,
        starvingCount: unreadSummary.starving,
        askCount: unreadSummary.ask,
        receiptCodes: unreadSummary.receiptCodes,
        openTodoCount: nextOpenTodos,
      });
      if (
        c.kind === 'inbox-fallback' &&
        unmigratedReadOnlyEntries.length === 0 &&
        linked.duplicateEntries.length === 0 &&
        c.exactText === pointerText
      ) {
        action = 'keep';
        keepReason = 'already-compact-pointer';
      } else {
        action = 'migrate-to-open-todos-and-replace-pointer';
        replacementText = pointerText;
      }
    }

    plan.push({
      id: c.id,
      isMachine: true,
      belongsToTarget: true,
      kind: c.kind,
      declaredCount: c.declaredCount,
      uniqueCount: linked.entries.length,
      duplicateEntries: linked.duplicateEntries || [],
      codes: linked.codes || [],
      textSha256: c.textSha256,
      exactText: c.exactText,
      action,
      keepReason,
      replacementText,
      hasUrgentUnread: unreadSummary.urgent > 0,
      counts: {
        processed: processedEntries.length,
        unread: unreadEntries.length,
        readUnprocessed: readUnprocessedEntries.length,
        duplicates: (linked.duplicateEntries || []).length,
      },
      unreadSummary,
      readUnprocessedSummary,
      evidences: [...new Set(processedEntries.map((x) => x.evidence))],
      processedMsgIds: processedEntries.map((x) => x.msg.id),
      unreadMsgIds: unreadEntries.map((x) => x.msg.id),
      readUnprocessedEntries,
      readUnprocessedMsgIds: readUnprocessedEntries.map((x) => x.msg.id),
      allMsgIds: linked.entries.map((x) => x.msg.id),
      restoreRefs: linked.entries.map((x) => `${canonLine}.jsonl:${x.msg.id}`),
    });
  }

  return { plan, humanRedactedIds };
}

function publicPlanItem(it) {
  const { exactText, readUnprocessedEntries, ...pub } = it;
  return pub;
}

/**
 * 纯只读诊断入口：检查 Codex 队列中的机器提醒、重复子项、已读未办、未读新信、人工与错线程。
 * 绝不写入队列、信箱、状态文件或待办台账。
 */
function diagnoseCodexQueue({
  line,
  engine = 'codex',
  sessionId,
  readBox,
  queueOps = null,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  boardsDir = '',
  openTodosPath,
  evidenceChecker = null,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (eng !== 'codex' || !key) {
    return { ok: false, mode: 'read-only', reason: 'unsupported-target', items: [] };
  }
  line = canonLine;
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const ops = queueOps || createCodexQueueOps(sessionId, { env });
  if (!ops || typeof ops.list !== 'function') {
    return { ok: false, mode: 'read-only', reason: 'no-safe-queue-interface', items: [] };
  }
  let listRes;
  try {
    listRes = ops.list();
  } catch (e) {
    return { ok: false, mode: 'read-only', reason: 'queue-list-error', err: e.message, items: [] };
  }
  if (!listRes || !listRes.ok || !Array.isArray(listRes.items)) {
    return { ok: false, mode: 'read-only', reason: 'queue-list-failed', err: listRes?.err || 'queue-list-failed', items: [] };
  }

  const state = loadBoundaryState({ env, statePath, inboxDir });
  const entry = state.targets[key] || null;
  const box = typeof readBox === 'function' ? readBox(line) : [];
  const resolvedInboxDir = resolveInboxDir({ env, statePath, inboxDir });
  const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
  const siblingCache = new Map();
  const readSiblingBox = (otherLine) => {
    const canonOther = canonicalLine(otherLine);
    if (!canonOther) return [];
    if (canonOther === line) return box;
    if (!siblingCache.has(canonOther)) {
      const f = path.join(resolvedInboxDir, `${String(canonOther).replace(/[\/\\:]/g, '_')}.jsonl`);
      siblingCache.set(canonOther, readJsonlReadOnly(f));
    }
    return siblingCache.get(canonOther);
  };
  const existingTodos = listOpenTodos({
    line,
    engine: eng,
    sessionId,
    box,
    sync: false,
    now: t,
    env,
    statePath,
    inboxDir,
    openTodosPath,
  });

  const queueIdentityHash = computeQueueIdentityHash(listRes.items, { line, engine: eng, sessionId });
  const { plan, humanRedactedIds } = evaluateCodexQueueItems(listRes.items, {
    line,
    engine: eng,
    sessionId,
    box,
    entry,
    resolvedInboxDir,
    resolvedBoardsDir,
    readSiblingBox,
    evidenceChecker,
    openTodoCount: existingTodos.open.length,
    existingOpenTodoIds: new Set(existingTodos.open.map((x) => x.msgId).filter(Boolean)),
    now: t,
    env,
  });

  const boxUnread = box.filter((m) => m && !m.readAt && !m.withdrawnAt && (!m.toSessionId || m.toSessionId === sessionId));
  const boxUnreadSummary = summarizeMessagePriority(boxUnread, t, starveMs(env));

  return {
    ok: true,
    mode: 'read-only',
    targetKey: key,
    line,
    engine: eng,
    sessionId,
    queueIdentityHash,
    queueCount: listRes.items.length,
    humanRedactedCount: humanRedactedIds.length,
    existingOpenTodoCount: existingTodos.open.length,
    existingOpenTodoSummary: existingTodos.summary,
    boxUnreadSummary,
    summary: {
      totalQueueItems: plan.length,
      keep: plan.filter((x) => x.action === 'keep').length,
      deleteProcessed: plan.filter((x) => x.action === 'delete-processed').length,
      migrateAndClear: plan.filter((x) => x.action === 'migrate-to-open-todos-and-clear-queue').length,
      migrateAndReplacePointer: plan.filter((x) => x.action === 'migrate-to-open-todos-and-replace-pointer').length,
      duplicateSubItemCount: plan.reduce((acc, x) => acc + (x.counts?.duplicates || 0), 0),
    },
    items: plan.map(publicPlanItem),
  };
}

/**
 * 可控原位修正入口：
 * - 默认 apply=false（只读 dry-run）；
 * - apply=true 时：校验队列身份与 expectedQueueHash（若提供）→ 写 0o600 原子可恢复备份（含待办/状态快照与仅机器正文）
 *   → 逐条实时重读 queue-list 与 box 原子复核（id、kind、SHA-256、逐字正文未变、无并发新信）
 *   → 先原子迁移已读未办项至 .mail-open-todos.json（保留完整来源，不改原信，不标已处理）
 *   → 再安全删除过时整包或原位替换为单条短指针（绝不 reorder，人工与歧义条目原样保留）。
 */
function repairCodexQueueInPlace({
  line,
  engine = 'codex',
  sessionId,
  readBox,
  queueOps = null,
  apply = false,
  expectedQueueHash = null,
  expectedItemHashes = null,
  onlyItemIds = null,
  alreadyLocked = false,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  boardsDir = '',
  backupDir = '',
  openTodosPath,
  evidenceChecker = null,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (eng !== 'codex' || !key) {
    return { ok: false, mode: 'read-only', reason: 'unsupported-target', applied: [], kept: [], skipped: [] };
  }
  line = canonLine;

  const run = () => {
    const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
    const ops = queueOps || createCodexQueueOps(sessionId, { env });
    if (!ops || typeof ops.list !== 'function') {
      return { ok: false, mode: 'read-only', reason: 'no-safe-queue-interface', applied: [], kept: [], skipped: [] };
    }

    let initialList;
    try {
      initialList = ops.list();
    } catch (e) {
      return { ok: false, mode: 'read-only', reason: 'queue-list-error', err: e.message, applied: [], kept: [], skipped: [] };
    }
    if (!initialList || !initialList.ok || !Array.isArray(initialList.items)) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'queue-list-failed',
        err: initialList?.err || 'queue-list-failed',
        applied: [],
        kept: [],
        skipped: [],
      };
    }

    const liveQueueHash = computeQueueIdentityHash(initialList.items, { line, engine: eng, sessionId });
    if (expectedQueueHash && expectedQueueHash !== liveQueueHash) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'queue-hash-mismatch',
        expectedQueueHash,
        actualQueueHash: liveQueueHash,
        applied: [],
        kept: [],
        skipped: [],
      };
    }

    const state = loadBoundaryState({ env, statePath, inboxDir });
    const entry = state.targets[key] || null;
    const box = typeof readBox === 'function' ? readBox(line) : [];
    const resolvedInboxDir = resolveInboxDir({ env, statePath, inboxDir });
    const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
    const siblingCache = new Map();
    const readSiblingBox = (otherLine) => {
      const canonOther = canonicalLine(otherLine);
      if (!canonOther) return [];
      if (canonOther === line) return box;
      if (!siblingCache.has(canonOther)) {
        const f = path.join(resolvedInboxDir, `${String(canonOther).replace(/[\/\\:]/g, '_')}.jsonl`);
        siblingCache.set(canonOther, readJsonlReadOnly(f));
      }
      return siblingCache.get(canonOther);
    };
    const todosBefore = loadOpenTodos({ env, statePath, inboxDir, openTodosPath });
    const existingOpenItems = Object.values(todosBefore.targets?.[key]?.items || {}).filter((x) => x && x.status === 'open');
    const existingOpenCount = existingOpenItems.length;
    const existingOpenTodoIds = new Set(existingOpenItems.map((x) => x.msgId).filter(Boolean));

    const { plan, humanRedactedIds } = evaluateCodexQueueItems(initialList.items, {
      line,
      engine: eng,
      sessionId,
      box,
      entry,
      resolvedInboxDir,
      resolvedBoardsDir,
      readSiblingBox,
      evidenceChecker,
      openTodoCount: existingOpenCount,
      existingOpenTodoIds,
      now: t,
      env,
    });

    const onlyIdSet = Array.isArray(onlyItemIds) && onlyItemIds.length ? new Set(onlyItemIds) : null;
    const actionable = [];
    const kept = [];
    for (const item of plan) {
      if (item.action === 'keep') {
        kept.push(publicPlanItem(item));
      } else if (onlyIdSet && !onlyIdSet.has(item.id)) {
        kept.push({ ...publicPlanItem(item), action: 'keep', keepReason: 'excluded-by-filter' });
      } else {
        actionable.push(item);
      }
    }

    if (!apply) {
      return {
        ok: true,
        mode: 'dry-run',
        targetKey: key,
        queueIdentityHash: liveQueueHash,
        plannedCount: actionable.length,
        planned: actionable.map(publicPlanItem),
        kept,
        applied: [],
        skipped: [],
      };
    }

    if (actionable.length === 0) {
      return {
        ok: true,
        mode: 'noop',
        targetKey: key,
        queueIdentityHash: liveQueueHash,
        applied: [],
        kept,
        skipped: [],
      };
    }

    const needsDelete = actionable.some((x) => x.action === 'delete-processed' || x.action === 'migrate-to-open-todos-and-clear-queue');
    const needsUpdate = actionable.some((x) => x.action === 'migrate-to-open-todos-and-replace-pointer');
    if ((needsDelete && typeof ops.delete !== 'function') || (needsUpdate && typeof ops.update !== 'function')) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'no-safe-queue-interface',
        applied: [],
        kept,
        skipped: [],
      };
    }

    const opId = `repair-${keyHash(key)}-${t}-${randomUUID().slice(0, 8)}`;
    const bDir = resolveBackupDir({ env, statePath, inboxDir, backupDir });
    const backupFile = path.join(bDir, `${opId}.json`);
    const beforeOrder = initialList.items.map((x) => x?.id || '');
    const backupPayload = {
      version: 2,
      kind: 'codex-queue-repair',
      opId,
      createdAt: new Date(t).toISOString(),
      line,
      engine: eng,
      sessionId,
      targetKey: key,
      queueIdentityHash: liveQueueHash,
      beforeOrder,
      humanRedactedIds,
      stateBefore: state,
      openTodosBefore: todosBefore,
      candidates: actionable.map((x) => ({
        id: x.id,
        kind: x.kind,
        action: x.action,
        declaredCount: x.declaredCount,
        uniqueCount: x.uniqueCount,
        codes: x.codes,
        textSha256: x.textSha256,
        exactText: x.exactText,
        replacementText: x.replacementText || null,
        restoreRefs: x.restoreRefs,
        allMsgIds: x.allMsgIds,
        readUnprocessedMsgIds: x.readUnprocessedMsgIds,
        evidences: x.evidences,
      })),
    };

    try {
      writeAtomic(backupFile, JSON.stringify(backupPayload, null, 2) + '\n');
    } catch (e) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'backup-failed',
        err: e.message,
        applied: [],
        kept,
        skipped: [],
      };
    }

    const applied = [];
    const skipped = [];
    const deletedOrGoneIds = new Set();
    let migratedTodoCount = 0;

    for (const cand of actionable) {
      if (expectedItemHashes && expectedItemHashes[cand.id] && expectedItemHashes[cand.id] !== cand.textSha256) {
        skipped.push({ id: cand.id, action: cand.action, status: 'skipped-expected-hash-mismatch' });
        continue;
      }

      // 逐条操作前实时重读 queue-list 原子核对 id / kind / SHA-256 / 逐字正文
      let liveList;
      try {
        liveList = ops.list();
      } catch (e) {
        skipped.push({ id: cand.id, action: cand.action, status: 'skipped-list-error', err: e.message });
        continue;
      }
      if (!liveList || !liveList.ok || !Array.isArray(liveList.items)) {
        skipped.push({ id: cand.id, action: cand.action, status: 'skipped-list-error', err: liveList?.err || 'list-failed' });
        continue;
      }
      const liveItem = liveList.items.find((x) => x && x.id === cand.id);
      if (!liveItem) {
        skipped.push({ id: cand.id, action: cand.action, status: 'already-gone' });
        deletedOrGoneIds.add(cand.id);
        continue;
      }
      const liveClassified = classifyCodexMachineReminder(liveItem, { line, engine: eng, sessionId });
      if (
        !liveClassified.isMachine ||
        !liveClassified.belongsToTarget ||
        liveClassified.kind !== cand.kind ||
        liveClassified.textSha256 !== cand.textSha256 ||
        liveClassified.exactText !== cand.exactText
      ) {
        skipped.push({ id: cand.id, action: cand.action, status: 'skipped-mutated' });
        continue;
      }

      // 实时重读信箱，检查是否有并发新到达未读信件引用该槽位或同号编号
      const latestBox = typeof readBox === 'function' ? readBox(line) : box;
      const candMsgIdSet = new Set(cand.allMsgIds || []);
      const concurrentSlotMsg = latestBox.find((m) => m && m.codexQueueItemId === cand.id && !candMsgIdSet.has(m.id));
      const concurrentUnreadCode = (cand.codes || []).some((code) =>
        latestBox.some((m) =>
          m &&
          !candMsgIdSet.has(m.id) &&
          !m.readAt &&
          !m.withdrawnAt &&
          (String(m.ask || '').toLowerCase() === code || (isReceiptMsg(m) && extractReceiptCodes(m).includes(code)))
        )
      );
      if (concurrentSlotMsg || concurrentUnreadCode) {
        skipped.push({ id: cand.id, action: cand.action, status: 'skipped-concurrent-new-mail' });
        continue;
      }

      // 若需要迁移已读未办项，先原子落盘至 .mail-open-todos.json，失败则绝不动队列
      let todoRes = null;
      if (cand.readUnprocessedEntries && cand.readUnprocessedEntries.length > 0) {
        try {
          todoRes = upsertOpenTodos({
            line,
            engine: eng,
            sessionId,
            entries: cand.readUnprocessedEntries,
            migrationMeta: {
              opId,
              queueItemId: cand.id,
              queueKind: cand.kind,
              queueTextSha256: cand.textSha256,
              declaredCount: cand.declaredCount,
              uniqueCount: cand.uniqueCount,
              migratedAt: t,
              backupPath: backupFile,
            },
            now: t,
            env,
            statePath,
            inboxDir,
            openTodosPath,
          });
          if (!todoRes || !todoRes.ok) {
            skipped.push({ id: cand.id, action: cand.action, status: 'todo-migration-failed' });
            continue;
          }
          migratedTodoCount += cand.readUnprocessedEntries.length;
        } catch (e) {
          skipped.push({ id: cand.id, action: cand.action, status: 'todo-migration-failed', err: e.message });
          continue;
        }
      }

      if (cand.action === 'delete-processed' || cand.action === 'migrate-to-open-todos-and-clear-queue') {
        let delRes;
        try {
          delRes = ops.delete(cand.id);
        } catch (e) {
          skipped.push({ id: cand.id, action: cand.action, status: 'delete-failed', err: e.message });
          continue;
        }
        if (delRes && delRes.ok && delRes.deleted !== false) {
          applied.push({
            id: cand.id,
            kind: cand.kind,
            action: cand.action,
            codes: cand.codes,
            migratedTodoIds: cand.readUnprocessedMsgIds,
            evidences: cand.evidences,
            backupPath: backupFile,
          });
          deletedOrGoneIds.add(cand.id);
        } else {
          skipped.push({ id: cand.id, action: cand.action, status: 'delete-failed', err: delRes?.err || 'deleted=false' });
        }
      } else if (cand.action === 'migrate-to-open-todos-and-replace-pointer') {
        let updRes;
        try {
          updRes = ops.update(cand.id, cand.replacementText, cand.hasUrgentUnread);
        } catch (e) {
          skipped.push({ id: cand.id, action: cand.action, status: 'update-failed', err: e.message });
          continue;
        }
        if (updRes && updRes.ok) {
          const nextEntry = ensureTargetEntry(state, line, eng, sessionId);
          nextEntry.pendingMsgIds = [...cand.unreadMsgIds];
          nextEntry.fallbackWake.armed = true;
          nextEntry.fallbackWake.queueItemId = cand.id;
          nextEntry.fallbackWake.msgIds = [...cand.unreadMsgIds];
          nextEntry.fallbackWake.textSha256 = sha256(cand.replacementText);
          nextEntry.fallbackWake.lastErr = null;
          nextEntry.updatedAt = t;
          saveBoundaryState(state, { env, statePath, inboxDir });
          applied.push({
            id: cand.id,
            kind: cand.kind,
            action: cand.action,
            codes: cand.codes,
            unreadMsgIds: cand.unreadMsgIds,
            migratedTodoIds: cand.readUnprocessedMsgIds,
            replacementSha256: sha256(cand.replacementText),
            backupPath: backupFile,
          });
        } else {
          skipped.push({ id: cand.id, action: cand.action, status: 'update-failed', err: updRes?.err || 'update-failed' });
        }
      }
    }

    if (entry && entry.fallbackWake?.queueItemId && deletedOrGoneIds.has(entry.fallbackWake.queueItemId)) {
      entry.fallbackWake.queueItemId = null;
      entry.fallbackWake.textSha256 = null;
      entry.fallbackWake.msgIds = [];
      if (!entry.pendingMsgIds.length) {
        entry.fallbackWake.armed = false;
      }
      entry.updatedAt = t;
      saveBoundaryState(state, { env, statePath, inboxDir });
    }

    let afterOrder = null;
    try {
      const afterList = ops.list();
      if (afterList && afterList.ok && Array.isArray(afterList.items)) {
        afterOrder = afterList.items.map((x) => x?.id || '');
      }
    } catch (_) {}

    // 更新备份文件记录实际 applied 明细，供回滚精确还原
    try {
      writeAtomic(backupFile, JSON.stringify({
        ...backupPayload,
        applied,
        skipped,
        afterOrder,
      }, null, 2) + '\n');
    } catch (_) {}

    return {
      ok: true,
      mode: 'applied',
      opId,
      targetKey: key,
      queueIdentityHash: liveQueueHash,
      backupPath: backupFile,
      appliedCount: applied.length,
      migratedTodoCount,
      applied,
      kept,
      skipped,
      beforeOrder,
      afterOrder,
    };
  };

  return alreadyLocked ? run() : withTargetLock(key, run, { env, statePath, inboxDir });
}

/**
 * 可恢复回滚入口：从 repairCodexQueueInPlace 生成的 0o600 备份文件还原待办台账、边界状态与被改/删的机器队列条目。
 * 严禁触碰任何人工条目；同一备份仅允许回滚一次（幂等防重）。
 */
function rollbackCodexQueueRepair({
  backupPath,
  queueOps = null,
  expectedLine = null,
  expectedSessionId = null,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  openTodosPath,
}) {
  if (!backupPath || !fs.existsSync(backupPath)) {
    return { ok: false, reason: 'backup-not-found' };
  }
  let backup;
  try {
    backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  } catch (e) {
    return { ok: false, reason: 'backup-corrupt', err: e.message };
  }
  if (!backup || backup.kind !== 'codex-queue-repair' || !backup.line || !backup.sessionId) {
    return { ok: false, reason: 'invalid-backup-format' };
  }
  if (expectedLine && canonicalLine(backup.line) !== canonicalLine(expectedLine)) {
    return { ok: false, reason: 'identity-mismatch', detail: `line ${backup.line} != ${expectedLine}` };
  }
  if (expectedSessionId && backup.sessionId !== expectedSessionId) {
    return { ok: false, reason: 'identity-mismatch', detail: `sessionId mismatch` };
  }
  if (backup.rolledBackAt) {
    return { ok: false, reason: 'already-rolled-back', rolledBackAt: backup.rolledBackAt };
  }

  const key = targetKey(backup.line, backup.engine || 'codex', backup.sessionId);
  return withTargetLock(key, () => {
    const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
    const ops = queueOps || createCodexQueueOps(backup.sessionId, { env });
    if (!ops || typeof ops.list !== 'function') {
      return { ok: false, reason: 'no-safe-queue-interface' };
    }
    const candById = new Map((backup.candidates || []).map((c) => [c.id, c]));
    const appliedList = Array.isArray(backup.applied) ? backup.applied : [];
    const restored = [];
    const errors = [];

    let liveItems = [];
    try {
      const lr = ops.list();
      if (!lr || !lr.ok || !Array.isArray(lr.items)) {
        return { ok: false, reason: 'queue-list-failed', err: lr?.err || 'list-failed' };
      }
      liveItems = lr.items;
    } catch (e) {
      return { ok: false, reason: 'queue-list-error', err: e.message };
    }

    for (const act of appliedList) {
      const orig = candById.get(act.id);
      if (!orig || !orig.exactText) continue;
      if (act.action === 'migrate-to-open-todos-and-replace-pointer') {
        const cur = liveItems.find((x) => x && x.id === act.id);
        if (cur && typeof ops.update === 'function') {
          const ur = ops.update(act.id, orig.exactText, false);
          if (ur && ur.ok) {
            restored.push({ id: act.id, mode: 'updated-original' });
          } else {
            errors.push({ id: act.id, err: ur?.err || 'update-restore-failed' });
          }
        } else if (typeof ops.enqueue === 'function') {
          const eq = ops.enqueue(orig.exactText);
          if (eq && eq.ok) {
            restored.push({ id: act.id, newQueueItemId: eq.queueItemId || null, mode: 're-enqueued' });
          } else {
            errors.push({ id: act.id, err: eq?.err || 'enqueue-restore-failed' });
          }
        } else {
          errors.push({ id: act.id, err: 'no-restore-op' });
        }
      } else if (act.action === 'delete-processed' || act.action === 'migrate-to-open-todos-and-clear-queue') {
        const alreadyPresent = liveItems.find((x) => x && x.id === act.id);
        if (alreadyPresent) {
          restored.push({ id: act.id, mode: 'already-present' });
        } else if (typeof ops.enqueue === 'function') {
          const eq = ops.enqueue(orig.exactText);
          if (eq && eq.ok) {
            restored.push({ id: act.id, newQueueItemId: eq.queueItemId || null, mode: 're-enqueued' });
          } else {
            errors.push({ id: act.id, err: eq?.err || 'enqueue-restore-failed' });
          }
        } else {
          errors.push({ id: act.id, err: 'no-enqueue-op' });
        }
      }
    }

    // 恢复 .mail-open-todos.json 与 .mail-boundary-state.json 到修复前快照
    if (backup.openTodosBefore && typeof backup.openTodosBefore === 'object') {
      saveOpenTodos(backup.openTodosBefore, { env, statePath, inboxDir, openTodosPath });
    }
    if (backup.stateBefore && typeof backup.stateBefore === 'object') {
      saveBoundaryState(backup.stateBefore, { env, statePath, inboxDir });
    }

    if (errors.length === 0) {
      writeAtomic(backupPath, JSON.stringify({ ...backup, rolledBackAt: new Date(t).toISOString(), restored }, null, 2) + '\n');
    }

    return {
      ok: errors.length === 0,
      opId: backup.opId,
      restoredCount: restored.length,
      restored,
      errors,
    };
  }, { env, statePath, inboxDir });
}

/**
 * 安全核对并自动消除已处理的 Codex 机器提醒残留：
 * 1. 要求安全接口同时具备 list + delete；无安全接口或 list 失败时降级为只读结果，绝不触碰队列。
 * 2. 人工、未知、疑似凭据、别线程、半批、仅已读无确切已处理证据、更新过条目一律保留。
 * 3. 删前先写仅机器备份（0o600 原子落盘，不含任何人工正文）；备份失败则中止且零删除。
 * 4. 每删一条前实时重读 queue-list + readBox 原子核对 id、类型、SHA-256、逐字正文未变且无并发新信，再 delete；绝不 reorder。
 */
function reconcileCodexQueueResiduals({
  line,
  engine = 'codex',
  sessionId,
  readBox,
  state: existingState = null,
  entry: existingEntry = null,
  queueOps = null,
  dryRun = false,
  alreadyLocked = false,
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
  boardsDir,
  backupDir,
  evidenceChecker = null,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (eng !== 'codex' || !key) {
    return { ok: false, mode: 'read-only', reason: 'unsupported-target', deletedCount: 0, deleted: [], kept: [], skipped: [] };
  }
  line = canonLine;

  const run = () => {
    const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
    const ops = queueOps || createCodexQueueOps(sessionId, { env });
    if (!ops || typeof ops.list !== 'function' || (!dryRun && typeof ops.delete !== 'function')) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'no-safe-queue-interface',
        deletedCount: 0,
        deleted: [],
        kept: [],
        skipped: [],
      };
    }

    let initialList;
    try {
      initialList = ops.list();
    } catch (e) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'queue-list-error',
        err: e.message,
        deletedCount: 0,
        deleted: [],
        kept: [],
        skipped: [],
      };
    }
    if (!initialList || !initialList.ok || !Array.isArray(initialList.items)) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'queue-list-failed',
        err: initialList?.err || initialList?.state || 'queue-list-failed',
        deletedCount: 0,
        deleted: [],
        kept: [],
        skipped: [],
      };
    }

    const state = existingState || loadBoundaryState({ env, statePath, inboxDir });
    const entry = existingEntry || state.targets[key] || null;
    const box = typeof readBox === 'function' ? readBox(line) : [];
    const resolvedInboxDir = resolveInboxDir({ env, statePath, inboxDir });
    const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
    const siblingCache = new Map();
    const readSiblingBox = (otherLine) => {
      if (!otherLine) return [];
      if (otherLine === line) return box;
      if (!siblingCache.has(otherLine)) {
        const f = path.join(resolvedInboxDir, `${String(otherLine).replace(/[\/\\:]/g, '_')}.jsonl`);
        siblingCache.set(otherLine, readJsonlReadOnly(f));
      }
      return siblingCache.get(otherLine);
    };

    const deleteCandidates = [];
    const kept = [];
    const humanRedactedIds = [];

    for (const rawItem of initialList.items) {
      const c = classifyCodexMachineReminder(rawItem, { line, engine: eng, sessionId });
      if (!c.isMachine) {
        humanRedactedIds.push(c.id);
        kept.push({ id: c.id, isMachine: false, kind: c.kind, keepReason: c.keepReason });
        continue;
      }
      if (!c.belongsToTarget) {
        kept.push({ id: c.id, isMachine: true, kind: c.kind, keepReason: c.keepReason || 'other-thread' });
        continue;
      }

      const linked = linkReminderEntries(c, { line, box, entry, engine: eng, sessionId });
      if (!linked.ok) {
        kept.push({
          id: c.id,
          isMachine: true,
          kind: c.kind,
          codes: linked.codes || [],
          keepReason: linked.keepReason,
          ...(linked.detail ? { detail: linked.detail } : {}),
        });
        continue;
      }

      const evidences = [];
      const unresolved = [];
      for (const sub of linked.entries) {
        const v = verifyEntryProcessed(sub, {
          line,
          inboxDir: resolvedInboxDir,
          boardsDir: resolvedBoardsDir,
          readSiblingBox,
          evidenceChecker,
        });
        if (v.processed) {
          evidences.push(v.evidence);
        } else {
          unresolved.push({ msgId: sub.msg?.id || null, code: sub.code || null, reason: v.reason, msg: sub.msg });
        }
      }

      // 短指针（inbox-fallback）本身不含正文；若目标会话在信箱中已无任何未读二档信件且所有关联条目均已读/已撤回/已闭环，
      // 则在可控出队边界可安全消除过时指针，避免轮末再出过时提醒。
      if (c.kind === 'inbox-fallback' && unresolved.length > 0) {
        const allReadOrWithdrawn = unresolved.every((u) => u.msg && (u.msg.withdrawnAt || (!isAskMsg(u.msg) && u.msg.readAt)));
        const targetUnreadNow = box.filter((m) => {
          if (!m || m.readAt || m.withdrawnAt || m.deliveryLevel === 3) return false;
          if (!isMessageForTarget(m, { line, engine: eng, sessionId })) return false;
          if (isAskMsg(m)) {
            const av = verifyEntryProcessed({ kind: 'ask', code: m.ask, msg: m }, {
              line,
              inboxDir: resolvedInboxDir,
              boardsDir: resolvedBoardsDir,
              readSiblingBox,
              evidenceChecker,
            });
            if (av.processed) return false;
          }
          return true;
        });
        if (allReadOrWithdrawn && targetUnreadNow.length === 0) {
          for (const u of unresolved) {
            evidences.push(`pointer-read:${u.msgId || 'none'}`);
          }
          unresolved.length = 0;
        }
      }

      if (unresolved.length > 0) {
        const isPartial = evidences.length > 0;
        const primaryReason = isPartial
          ? 'partial-batch'
          : (unresolved.some((u) => u.reason === 'unread-entry') ? 'unread-entry' : unresolved[0].reason);
        kept.push({
          id: c.id,
          isMachine: true,
          kind: c.kind,
          codes: linked.codes || [],
          keepReason: primaryReason,
          resolvedCount: evidences.length,
          unresolvedCount: unresolved.length,
        });
        continue;
      }

      deleteCandidates.push({
        id: c.id,
        kind: c.kind,
        codes: linked.codes || [],
        textSha256: c.textSha256,
        exactText: c.exactText,
        evidence: [...new Set(evidences)],
        restoreRefs: linked.entries.map((e) => `${line}.jsonl:${e.msg.id}`),
        msgIds: linked.entries.map((e) => e.msg.id),
      });
    }

    if (dryRun || deleteCandidates.length === 0) {
      return {
        ok: true,
        mode: dryRun ? 'read-only' : 'noop',
        deletedCount: 0,
        deleted: [],
        kept,
        skipped: [],
        deleteCandidates: deleteCandidates.map(({ exactText, ...pub }) => pub),
      };
    }

    // 删前先写仅机器备份（原子写 + 0o600，绝不含人工正文）；备份失败立即中止、零删除
    const bDir = resolveBackupDir({ env, statePath, inboxDir, backupDir });
    const backupFile = path.join(bDir, `${keyHash(key)}-${t}-${randomUUID().slice(0, 8)}.json`);
    const backupPayload = {
      version: 1,
      createdAt: new Date(t).toISOString(),
      line,
      engine: eng,
      sessionId,
      humanRedactedIds,
      candidates: deleteCandidates,
    };
    try {
      writeAtomic(backupFile, JSON.stringify(backupPayload, null, 2) + '\n');
    } catch (e) {
      return {
        ok: false,
        mode: 'read-only',
        reason: 'backup-failed',
        err: e.message,
        deletedCount: 0,
        deleted: [],
        kept,
        skipped: [],
      };
    }

    const deleted = [];
    const skipped = [];
    const deletedOrGoneIds = new Set();

    for (const cand of deleteCandidates) {
      // 逐条删除前实时重读 queue-list 原子核对，防止竞态误删更新过条目
      let liveList;
      try {
        liveList = ops.list();
      } catch (e) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'skipped-list-error', err: e.message });
        continue;
      }
      if (!liveList || !liveList.ok || !Array.isArray(liveList.items)) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'skipped-list-error', err: liveList?.err || 'list-failed' });
        continue;
      }
      const liveItem = liveList.items.find((x) => x && x.id === cand.id);
      if (!liveItem) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'already-gone' });
        deletedOrGoneIds.add(cand.id);
        continue;
      }
      const liveClassified = classifyCodexMachineReminder(liveItem, { line, engine: eng, sessionId });
      if (
        !liveClassified.isMachine ||
        !liveClassified.belongsToTarget ||
        liveClassified.kind !== cand.kind ||
        liveClassified.textSha256 !== cand.textSha256 ||
        liveClassified.exactText !== cand.exactText
      ) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'skipped-mutated' });
        continue;
      }

      // 删除前再重读信箱，确认无并发新到达的未读/未处理信件引用该槽位或同号回执
      const latestBox = typeof readBox === 'function' ? readBox(line) : box;
      const candMsgIdSet = new Set(cand.msgIds || []);
      const concurrentSlotMsg = latestBox.find((m) => m && m.codexQueueItemId === cand.id && !candMsgIdSet.has(m.id));
      const concurrentUnreadCode = (cand.codes || []).some((code) =>
        latestBox.some((m) =>
          m &&
          !m.readAt &&
          !m.withdrawnAt &&
          isMessageForTarget(m, { line, engine: eng, sessionId }) &&
          (String(m.ask || '').toLowerCase() === code || (isReceiptMsg(m) && extractReceiptCodes(m).includes(code)))
        )
      );
      if (concurrentSlotMsg || concurrentUnreadCode) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'skipped-concurrent-new-mail' });
        continue;
      }

      let delRes;
      try {
        delRes = ops.delete(cand.id);
      } catch (e) {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'delete-failed', err: e.message });
        continue;
      }
      if (delRes && delRes.ok && delRes.deleted !== false) {
        deleted.push({ id: cand.id, kind: cand.kind, codes: cand.codes, evidence: cand.evidence, backupPath: backupFile });
        deletedOrGoneIds.add(cand.id);
      } else {
        skipped.push({ id: cand.id, codes: cand.codes, status: 'delete-failed', err: delRes?.err || delRes?.state || 'deleted=false' });
      }
    }

    // 仅当 tracked fallback queueItemId 确认已删除或已不存在时才清除记录
    if (entry && entry.fallbackWake?.queueItemId && deletedOrGoneIds.has(entry.fallbackWake.queueItemId)) {
      entry.fallbackWake.queueItemId = null;
      entry.fallbackWake.textSha256 = null;
      entry.fallbackWake.msgIds = [];
      if (!entry.pendingMsgIds.length) {
        entry.fallbackWake.armed = false;
      }
      entry.updatedAt = t;
      saveBoundaryState(state, { env, statePath, inboxDir });
    }

    return {
      ok: true,
      mode: 'applied',
      backupPath: backupFile,
      deletedCount: deleted.length,
      deleted,
      kept,
      skipped,
    };
  };

  return alreadyLocked ? run() : withTargetLock(key, run, { env, statePath, inboxDir });
}

function priorityRank(m, now, starveThresholdMs, ctx = {}) {
  if (isUrgentMsg(m, ctx)) return 0;
  if (failNotice.isTrustedFailureNotice(m, ctx)) return 0.5;
  const age = Math.max(0, now - Number(m.at || now));
  if (starveThresholdMs > 0 && age >= starveThresholdMs) return 1;
  if (isAskMsg(m)) return 2;
  if (isReceiptMsg(m)) return 3;
  return 4;
}

function sortBoundaryMessages(list, now, starveThresholdMs, ctx = {}) {
  return [...list].sort((a, b) => {
    const ra = priorityRank(a, now, starveThresholdMs, ctx);
    const rb = priorityRank(b, now, starveThresholdMs, ctx);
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

function rowText(m, now, starveThresholdMs, ctx = {}) {
  const failureEntry = ctx.failureLedgerByMsgId?.get(m.id) || null;
  if (failureEntry) {
    return { line: failNotice.formatFailureAlertLine(failureEntry), truncated: false, isFailure: true };
  }
  const cls = failNotice.classifyMessage(m, ctx);
  if (cls.isFailure) {
    return {
      line: failNotice.formatFailureAlertLine({
        taskKey: cls.taskKey,
        statusLabel: cls.statusLabel,
        takeoverOwner: cls.takeoverOwner,
        deliveryVerifiedOnly: cls.deliveryVerifiedOnly,
        summary: cls.summary,
        lastFailureAt: m.at || now,
        deliveryCount: 1,
        latestMsgId: m.id || '',
        remindedCount: 0,
      }),
      truncated: false,
      isFailure: true,
    };
  }
  const aged = !isUrgentMsg(m, ctx) && starveThresholdMs > 0 && (now - Number(m.at || now) >= starveThresholdMs);
  const agedPrefix = aged ? '[久等提权] ' : '';
  const rawText = String(m.text || '').trim();
  const cap = (isAskMsg(m) || isUrgentMsg(m, ctx)) ? DEFAULT_ITEM_CAP : DEFAULT_FYI_CAP;
  const body = rawText.length > cap ? `${rawText.slice(0, cap)}…` : rawText;
  const truncated = rawText.length > cap;
  let line;
  if (isAskMsg(m)) {
    line = `- ${agedPrefix}[要你做#${m.ask}] ${stamp(m.at)} 来自 ${m.from}(最晚 ${stamp(m.by)} 前要):${body}`;
  } else {
    line = `- ${agedPrefix}[${m.tag}] ${stamp(m.at)} 来自 ${m.from}:${body}`;
  }
  return { line, truncated, isFailure: false };
}

function formatBoundaryBatch(line, orderedMsgs, now, opts = {}) {
  const cap = boundaryCap(opts.env || process.env);
  const starve = starveMs(opts.env || process.env);
  const isFallback = opts.mode === 'fallback';
  const ctx = { line, sessionId: opts.sessionId || '', failureLedgerByMsgId: opts.failureLedgerByMsgId || null };
  const unresolvedReminders = Array.isArray(opts.unresolvedReminders) ? opts.unresolvedReminders : [];
  const receipts = orderedMsgs.filter(isReceiptMsg).length;
  const asks = orderedMsgs.filter(isAskMsg).length;
  const urgents = orderedMsgs.filter((m) => isUrgentMsg(m, ctx)).length;
  const failures = orderedMsgs.filter((m) => failNotice.isTrustedFailureNotice(m, ctx)).length + unresolvedReminders.length;
  const totalCount = orderedMsgs.length + unresolvedReminders.length;
  const headerParts = [isFallback
    ? `【信箱待处理】发给 ${line} 的合并汇总 ${totalCount} 条`
    : `📬 [中途安全边界] 信箱合并送达 ${totalCount} 条`];
  const breakdown = [];
  if (urgents) breakdown.push(`急 ${urgents}`);
  if (failures) breakdown.push(`失败待接手 ${failures}`);
  if (asks) breakdown.push(`要你做 ${asks}`);
  if (receipts) breakdown.push(`回执 ${receipts}`);
  if (breakdown.length) headerParts.push(`(${breakdown.join(' / ')})`);
  headerParts.push(isFallback
    ? '，请按序读信处理(未确认前保留未读):'
    : '，当前轮可直接消化，无需另开新轮:');
  let out = headerParts.join('');
  const seen = [];
  const markReadSeen = [];
  const shownFailureTaskKeys = [];
  const truncatedIds = [];
  let anyTruncated = false;
  let renderedRows = 0;

  for (const rem of unresolvedReminders) {
    const nextRow = `\n${failNotice.formatFailureAlertLine(rem)}`;
    if (renderedRows > 0 && out.length + nextRow.length > cap) {
      break;
    }
    out += nextRow;
    renderedRows += 1;
    if (rem.taskKey) shownFailureTaskKeys.push(rem.taskKey);
  }

  for (const m of orderedMsgs) {
    const { line: rLine, truncated, isFailure } = rowText(m, now, starve, ctx);
    const nextRow = `\n${rLine}`;
    if (renderedRows > 0 && out.length + nextRow.length > cap) {
      break;
    }
    out += nextRow;
    renderedRows += 1;
    seen.push(m);
    if (isFailure) {
      const fEntry = ctx.failureLedgerByMsgId?.get(m.id);
      const tk = fEntry?.taskKey || failNotice.extractTaskKey(m);
      if (tk) shownFailureTaskKeys.push(tk);
    }
    if (!truncated || !isFailure) {
      markReadSeen.push(m);
    }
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
  return { out, seen, markReadSeen, shownFailureTaskKeys: [...new Set(shownFailureTaskKeys)], remaining };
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
  fallbackFailed = false,
  fallbackErr: fallbackErrOpt = null,
  now: nowOverride,
  env = process.env,
  statePath,
  codexOps = null,
}) {
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (!key) return { ok: false, err: '缺少收件线或真实目标会话 ID' };
  line = canonLine;
  const effectiveLevel = deliveryLevel === 1 ? 1 : 2;

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath });
    const entry = ensureTargetEntry(state, line, eng, sessionId);
    let targetMsg = null;
    const box = withBoxLock(line, () => {
      const latestBox = readBox(line);
      targetMsg = (msg && msg.id) ? (latestBox.find((x) => x && x.id === msg.id) || null) : null;
      if (!targetMsg) return null;
      // 若消息已被并发读走或作废，绝不删 readAt 复活已读消息
      if (!targetMsg.readAt && !targetMsg.withdrawnAt) {
        // 送达与入队严格分开：绝不提前写 readAt
        targetMsg.deliveryLevel = effectiveLevel;
        targetMsg.deliveryState = 'enqueued';
        targetMsg.enqueuedAt = targetMsg.enqueuedAt || t;
        targetMsg.targetKey = key;
        targetMsg.targetEngine = eng;
        targetMsg.targetSid = sessionId;
        delete targetMsg.readAt;
        writeBox(line, latestBox);
      }
      return latestBox;
    }, { env, statePath });
    if (!box || !targetMsg) {
      return { ok: false, err: '信箱中未找到原信，拒绝入队与武装保底' };
    }

    if (!entry.pendingMsgIds.includes(targetMsg.id)) {
      entry.pendingMsgIds.push(targetMsg.id);
    }
    for (const rcpt of receiptEntries) {
      if (!rcpt || !rcpt.code) continue;
      if (!receiptParse.isValidPendingReceiptCode(targetMsg, rcpt.code)) continue;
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

    // 统计当前实际未读的二档积压（自动剔除已被 read/UserPromptSubmit 读掉的，以及旧状态里误提取的错误回执编号）
    const unreadMap = new Map(box.filter((x) => x && !x.readAt && !x.withdrawnAt).map((x) => [x.id, x]));
    entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => unreadMap.has(id));
    entry.pendingReceipts = sanitizePendingReceipts(entry.pendingReceipts, unreadMap);

    const pendingMsgs = entry.pendingMsgIds.map((id) => unreadMap.get(id)).filter(Boolean);
    const pendingSummary = summarizeMessagePriority(pendingMsgs, t, starveMs(env));
    const receiptCodes = [...new Set([...entry.pendingReceipts.map((r) => r.code), ...pendingSummary.receiptCodes])];
    const urgentCount = pendingSummary.urgent;
    const existingTodos = listOpenTodos({
      line,
      engine: eng,
      sessionId,
      box,
      sync: false,
      now: t,
      env,
      statePath,
    });

    let fallbackAction = 'already-armed';
    let fallbackErr = null;
    const fw = entry.fallbackWake;

    if (eng === 'codex' && codexOps) {
      const wakeText = buildFallbackWakeText({
        line,
        engine: eng,
        sessionId,
        unreadCount: pendingMsgs.length,
        pendingCount: pendingMsgs.length,
        receiptCodes,
        urgentCount,
        starvingCount: pendingSummary.starving,
        askCount: pendingSummary.ask,
        openTodoCount: existingTodos.open.length,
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
        fw.msgIds = [...entry.pendingMsgIds];

        // 若已有队列条目是旧格式正文大包(inbox-bundle/single/due)，先严格核验：
        // 无歧义时先安全迁移其中的只读未办项至待办台账并写备份，再原位替换为短指针；任何歧义则保留原状绝不覆盖。
        const ownClassified = classifyCodexMachineReminder(ownItem, { line, engine: eng, sessionId });
        let allowUpdateOwn = true;
        if (ownClassified.isMachine && ownClassified.belongsToTarget && ownClassified.kind !== 'inbox-fallback') {
          const linkedOld = linkReminderEntries(ownClassified, { line, box, entry });
          if (!linkedOld.ok) {
            allowUpdateOwn = false;
            fw.textSha256 = ownClassified.textSha256;
            fallbackAction = 'kept-ambiguous-legacy-bundle';
          } else {
            const resolvedInboxDir = resolveInboxDir({ env, statePath });
            const resolvedBoardsDir = env.INBOX_BOARDS_DIR || '';
            const siblingCache = new Map();
            const readSiblingBox = (otherLine) => {
              const canonOther = canonicalLine(otherLine);
              if (!canonOther) return [];
              if (canonOther === line) return box;
              if (!siblingCache.has(canonOther)) {
                const f = path.join(resolvedInboxDir, `${String(canonOther).replace(/[\/\\:]/g, '_')}.jsonl`);
                siblingCache.set(canonOther, readJsonlReadOnly(f));
              }
              return siblingCache.get(canonOther);
            };
            const oldReadOnly = [];
            const oldUnreadMsgs = [];
            for (const sub of linkedOld.entries) {
              const v = verifyEntryProcessed(sub, { line, inboxDir: resolvedInboxDir, boardsDir: resolvedBoardsDir, readSiblingBox });
              if (!v.processed) {
                if (!sub.msg.readAt && !sub.msg.deliveredAt && !sub.msg.withdrawnAt) {
                  oldUnreadMsgs.push(sub.msg);
                  if (!entry.pendingMsgIds.includes(sub.msg.id)) entry.pendingMsgIds.push(sub.msg.id);
                } else {
                  oldReadOnly.push(sub);
                }
              }
            }
            if (oldReadOnly.length > 0) {
              try {
                const bDir = resolveBackupDir({ env, statePath });
                const bFile = path.join(bDir, `migrate-${keyHash(key)}-${t}-${randomUUID().slice(0, 8)}.json`);
                writeAtomic(bFile, JSON.stringify({
                  version: 2,
                  kind: 'codex-queue-repair',
                  opId: `auto-migrate-${t}`,
                  createdAt: new Date(t).toISOString(),
                  line,
                  engine: eng,
                  sessionId,
                  targetKey: key,
                  candidates: [{
                    id: ownItem.id,
                    kind: ownClassified.kind,
                    action: 'migrate-to-open-todos-and-replace-pointer',
                    textSha256: ownClassified.textSha256,
                    exactText: ownClassified.exactText,
                  }],
                  openTodosBefore: loadOpenTodos({ env, statePath }),
                  stateBefore: state,
                }, null, 2) + '\n');
                upsertOpenTodos({
                  line,
                  engine: eng,
                  sessionId,
                  entries: oldReadOnly,
                  migrationMeta: {
                    queueItemId: ownItem.id,
                    queueKind: ownClassified.kind,
                    queueTextSha256: ownClassified.textSha256,
                    declaredCount: ownClassified.declaredCount,
                    uniqueCount: linkedOld.entries.length,
                    migratedAt: t,
                    backupPath: bFile,
                  },
                  now: t,
                  env,
                  statePath,
                });
              } catch (_) {
                allowUpdateOwn = false;
                fw.textSha256 = ownClassified.textSha256;
                fallbackAction = 'kept-legacy-backup-failed';
              }
            }
            if (allowUpdateOwn && oldUnreadMsgs.length > 0) {
              fw.msgIds = [...entry.pendingMsgIds];
            }
          }
        }

        if (allowUpdateOwn && typeof codexOps.update === 'function') {
          const refreshedMsgs = entry.pendingMsgIds.map((id) => unreadMap.get(id)).filter(Boolean);
          const refreshedSummary = summarizeMessagePriority(refreshedMsgs, t, starveMs(env));
          const refreshedTodos = listOpenTodos({ line, engine: eng, sessionId, box, sync: false, now: t, env, statePath });
          const finalWakeText = buildFallbackWakeText({
            line,
            engine: eng,
            sessionId,
            unreadCount: refreshedMsgs.length,
            pendingCount: refreshedMsgs.length,
            receiptCodes: [...new Set([...receiptCodes, ...refreshedSummary.receiptCodes])],
            urgentCount: refreshedSummary.urgent,
            starvingCount: refreshedSummary.starving,
            askCount: refreshedSummary.ask,
            openTodoCount: refreshedTodos.open.length,
          });
          const ur = codexOps.update(ownItem.id, finalWakeText, refreshedSummary.urgent > 0);
          if (ur && ur.ok) {
            fw.textSha256 = sha256(finalWakeText);
            fallbackAction = 'updated-single-fallback';
          } else {
            fw.textSha256 = sha256(codexItemText(ownItem));
            fallbackAction = 'kept-single-fallback';
          }
        } else if (allowUpdateOwn) {
          fw.textSha256 = sha256(codexItemText(ownItem));
          fallbackAction = 'kept-single-fallback';
        }
      } else if (fw.armed && liveItems === null) {
        // 列表查询不可用但状态已武装 ⇒ 不重复排第二条
        fw.msgIds = [...entry.pendingMsgIds];
        fallbackAction = 'kept-single-fallback';
      } else {
        // 尚无保底条目（含上次失败待重试或旧条目已消费）⇒ 排入唯一 1 条保底唤醒
        fw.attempts = Number(fw.attempts || 0) + 1;
        const eq = typeof codexOps.enqueue === 'function' ? codexOps.enqueue(wakeText) : { ok: false, err: '缺少 enqueue 实现' };
        if (eq && eq.ok) {
          fw.armed = true;
          fw.armedAt = t;
          fw.queueItemId = eq.queueItemId || null;
          fw.msgIds = [...entry.pendingMsgIds];
          fw.textSha256 = sha256(wakeText);
          fw.lastErr = null;
          fallbackAction = 'armed-single-fallback';
        } else {
          fw.armed = false;
          fw.queueItemId = null;
          fw.textSha256 = null;
          fw.lastErr = eq?.err || '保底唤醒入队失败';
          fallbackErr = fw.lastErr;
          fallbackAction = 'fallback-enqueue-failed';
        }
      }
    } else if (fallbackFailed) {
      fw.armed = false;
      fw.queueItemId = null;
      fw.textSha256 = null;
      fw.lastErr = fallbackErrOpt || 'fallback-enqueue-failed';
      fallbackErr = fw.lastErr;
      fallbackAction = 'fallback-enqueue-failed';
    } else {
      // Claude（或已由外部排好单条保底项）：状态表内武装单条保底唤醒并记录已有 queueItemId
      if (fallbackQueueItemId) {
        fw.queueItemId = fallbackQueueItemId;
        fw.textSha256 = null; // 外部排入的条目正文可能被合并，由 reconcile 按正文子项逐条核验
      }
      fw.msgIds = [...entry.pendingMsgIds];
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
function collectPendingTier2(box, entry, key, sessionId = '', ctx = {}) {
  const pendingSet = new Set(entry?.pendingMsgIds || []);
  const unreadById = new Map(box.filter((m) => m && !m.readAt && !m.withdrawnAt).map((m) => [m.id, m]));
  const pendingRcptMsgSet = new Set(sanitizePendingReceipts(entry?.pendingReceipts || [], unreadById).map((r) => r.msgId));
  const ownCtx = { line: ctx.line || entry?.line || '', sessionId };
  const suppressed = ctx.suppressedMsgIds instanceof Set ? ctx.suppressedMsgIds : new Set();
  return box.filter((m) => {
    if (!m || m.readAt || m.withdrawnAt) return false;
    if (suppressed.has(m.id)) return false;
    const own = failNotice.verifyTargetOwnership(m, ownCtx);
    if (!own.ok) return false;
    // 可信机器失败/未完成/失联/确认待接手回执不受 3 档埋没，下次安全工具边界即可见
    if (failNotice.isTrustedFailureNotice(m, ownCtx)) return true;
    if (m.deliveryLevel === 3) return false;
    if (!isMessageForTarget(m, { line: ownCtx.line, engine: ctx.engine || entry?.engine || '', sessionId })) return false;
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
 * - 先吐出 stdout（崩溃点之前不改 readAt），吐出成功后再原子提交 readAt/deliveredAt、
 *   清理 rw.pending，并通过 reconcileCodexQueueResiduals 安全消除全部子项均有确切已处理证据的机器提醒。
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
  queueOps = null,
  evidenceChecker = null,
  boardsDir = '',
  backupDir = '',
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
}) {
  const safety = isSafeToolBoundary(input);
  if (!safety.safe) {
    return { delivered: false, reason: safety.reason };
  }
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (!key) return { delivered: false, reason: 'missing-target' };
  line = canonLine;
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath, inboxDir });
    const entry = state.targets[key] || ensureTargetEntry(state, line, eng, sessionId);
    const box = withBoxLock(line, () => readBox(line), { env, statePath, inboxDir });
    const resolvedInboxDir = resolveInboxDir({ env, statePath, inboxDir });
    const ledgerSync = failNotice.syncBoxWithLedger({
      line,
      sessionId,
      box,
      now: t,
      env,
      inboxDir: resolvedInboxDir,
      persist: true,
    });
    const rawPending = collectPendingTier2(box, entry, key, sessionId, {
      line,
      suppressedMsgIds: ledgerSync.suppressedMsgIds,
    });
    // 同 taskKey 重投的未读失败回执去重：仅保留最新一条渲染，旧重投副本随同闭环
    const dedupedPending = [];
    const seenFailureTaskKeys = new Set();
    const dedupedExtraFailIds = new Set();
    const failureLedgerByMsgId = new Map();
    const unresolvedByTask = new Map(ledgerSync.unresolved.map((u) => [u.taskKey, u]));
    for (const m of [...rawPending].reverse()) {
      const fMeta = ledgerSync.failureMetaByMsgId.get(m.id);
      if (fMeta && fMeta.isFailure && fMeta.taskKey) {
        if (seenFailureTaskKeys.has(fMeta.taskKey)) {
          if (m.id) dedupedExtraFailIds.add(m.id);
          continue;
        }
        seenFailureTaskKeys.add(fMeta.taskKey);
        const uEntry = unresolvedByTask.get(fMeta.taskKey);
        if (uEntry) failureLedgerByMsgId.set(m.id, uEntry);
      }
      dedupedPending.push(m);
    }
    dedupedPending.reverse();
    const pending = dedupedPending;
    // 未处理失败仅在「有新未读信」或「出现实质变化（首次未提醒 / 有更新的失败重投）」时于工具边界提醒，
    // 绝不每条工具调用重复刷屏；轮首 UserPromptSubmit 仍保持可见直至接手有据。
    const unresolvedCandidates = ledgerSync.unresolved.filter((u) => !seenFailureTaskKeys.has(u.taskKey));
    const unresolvedReminders = unresolvedCandidates.filter((u) =>
      pending.length > 0 ||
      Number(u.remindedCount || 0) === 0 ||
      (u.latestMsgId && u.latestMsgId !== u.lastRemindedLatestMsgId) ||
      Number(u.deliveryCount || 0) > Number(u.lastRemindedDeliveryCount || 0)
    );

    if (!pending.length && !unresolvedReminders.length) {
      let cleanedFallback = false;
      let reconcile = null;
      const hadState = Boolean(entry.fallbackWake?.armed || entry.pendingMsgIds.length || entry.pendingReceipts.length);
      if (hadState) {
        entry.pendingMsgIds = [];
        entry.pendingReceipts = [];
        entry.fallbackWake.armed = false;
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath, inboxDir });
      }
      if (eng === 'codex' && (hadState || entry.fallbackWake?.queueItemId || box.length > 0)) {
        const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
        const resolvedBackupDir = backupDir || env.INBOX_BOUNDARY_BACKUP_DIR || '';
        try {
          reconcile = reconcileCodexQueueResiduals({
            line,
            engine: eng,
            sessionId,
            readBox,
            state,
            entry,
            queueOps,
            alreadyLocked: true,
            now: t,
            env,
            statePath,
            inboxDir,
            boardsDir: resolvedBoardsDir,
            backupDir: resolvedBackupDir,
            evidenceChecker,
          });
          cleanedFallback = Boolean(reconcile && reconcile.deletedCount > 0);
        } catch (_) {
          cleanedFallback = false;
        }
      }
      return { delivered: false, reason: 'no-pending-tier2', cleanedFallback, ...(reconcile ? { reconcile } : {}) };
    }

    const starve = starveMs(env);
    const cd = cooldownMs(env);
    const ownCtx = { line, sessionId };
    const hasStarving = pending.some((m) => (t - Number(m.at || t)) >= starve);
    const hasUrgent = pending.some((m) => isUrgentMsg(m, ownCtx));
    const hasFailure = pending.some((m) => failNotice.isTrustedFailureNotice(m, ownCtx)) || unresolvedReminders.length > 0;
    if (cd > 0 && !hasStarving && !hasUrgent && !hasFailure && entry.lastBoundaryDeliverAt > 0 && (t - entry.lastBoundaryDeliverAt) < cd) {
      return { delivered: false, reason: 'cooldown', pendingCount: pending.length };
    }

    const ordered = sortBoundaryMessages(pending, t, starve, ownCtx);
    const { out: batchOut, seen, markReadSeen, shownFailureTaskKeys, remaining } = formatBoundaryBatch(line, ordered, t, {
      env,
      sessionId,
      failureLedgerByMsgId,
      unresolvedReminders,
    });
    if (!seen.length && !shownFailureTaskKeys.length) {
      return { delivered: false, reason: 'empty-batch' };
    }
    const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
    const resolvedBackupDir = backupDir || env.INBOX_BOUNDARY_BACKUP_DIR || '';
    let out = batchOut;
    try {
      const openTodos = listOpenTodos({
        line,
        engine: eng,
        sessionId,
        box,
        boardsDir: resolvedBoardsDir,
        evidenceChecker,
        sync: true,
        now: t,
        env,
        statePath,
        inboxDir,
      });
      if (openTodos.open.length > 0) {
        const todoBlock = formatOpenTodosSummary(openTodos.open, line);
        if (todoBlock) out = `${out}\n\n${todoBlock}`;
      }
    } catch (_) {}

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
    const seenIds = new Set([...(markReadSeen || seen).map((m) => m.id), ...dedupedExtraFailIds].filter(Boolean));
    if (seenIds.size > 0) {
      withBoxLock(line, () => {
        const latestBox = readBox(line);
        let dirty = false;
        for (const m of latestBox) {
          if (!m || m.withdrawnAt || !seenIds.has(m.id)) continue;
          if (!m.readAt) m.readAt = t;
          m.deliveredAt = m.deliveredAt || t;
          m.deliveryState = 'delivered';
          m.deliveredVia = safety.eventName;
          m.deliveryBatchId = batchId;
          dirty = true;
        }
        if (dirty) writeBox(line, latestBox);
      }, { env, statePath, inboxDir });
    }
    if (shownFailureTaskKeys.length > 0) {
      try {
        failNotice.recordReminderShown({ line, taskKeys: shownFailureTaskKeys, now: t, env, inboxDir: resolvedInboxDir });
      } catch (_) {}
    }

    // 同步清理 rw.pending 中已随本批送达的回执，防止 due 事后重复叫醒（并过滤旧状态里误提取的错误编号）
    const boxMap = new Map(box.filter((m) => m && m.id).map((m) => [m.id, m]));
    const validPendingRcpts = sanitizePendingReceipts(entry.pendingReceipts, boxMap);
    const deliveredRcpts = validPendingRcpts.filter((r) => seenIds.has(r.msgId));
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
    entry.pendingReceipts = validPendingRcpts.filter((r) => !seenIds.has(r.msgId));
    entry.lastBoundaryDeliverAt = t;
    entry.updatedAt = t;

    if (remaining === 0 && entry.pendingMsgIds.length === 0) {
      entry.fallbackWake.armed = false;
      entry.fallbackWake.lastErr = null;
    }
    saveBoundaryState(state, { env, statePath, inboxDir });

    let cleanedFallback = false;
    let reconcile = null;
    if (eng === 'codex') {
      try {
        listOpenTodos({
          line,
          engine: eng,
          sessionId,
          box,
          boardsDir: resolvedBoardsDir,
          evidenceChecker,
          sync: true,
          now: t,
          env,
          statePath,
          inboxDir,
        });
      } catch (_) {}
      try {
        reconcile = reconcileCodexQueueResiduals({
          line,
          engine: eng,
          sessionId,
          readBox,
          state,
          entry,
          queueOps,
          alreadyLocked: true,
          now: t,
          env,
          statePath,
          inboxDir,
          boardsDir: resolvedBoardsDir,
          backupDir: resolvedBackupDir,
          evidenceChecker,
        });
        cleanedFallback = Boolean(reconcile && reconcile.deletedCount > 0);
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
      ...(reconcile ? { reconcile } : {}),
      payload,
    };
  }, { env, statePath, inboxDir });
}

/**
 * 在 UserPromptSubmit 或 inbox.js read 后同步清理该 targetKey 的边界状态，
 * 并仅在队列机器提醒的全部条目都具备确切已处理证据时（不可只凭 readAt）安全消除过时提醒。
 */
function acknowledgeDelivered({
  line,
  engine,
  sessionId,
  readBox,
  deleteFallbackQueueItem = null,
  queueOps = null,
  evidenceChecker = null,
  boardsDir = '',
  backupDir = '',
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
}) {
  const eng = normalizeEngine(engine);
  const canonLine = canonicalLine(line);
  const key = targetKey(canonLine, eng, sessionId);
  if (!key) return { cleaned: false };
  line = canonLine;
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);

  return withTargetLock(key, () => {
    const state = loadBoundaryState({ env, statePath, inboxDir });
    const entry = state.targets[key];
    if (!entry) return { cleaned: false };
    const box = withBoxLock(line, () => readBox(line), { env, statePath, inboxDir });
    const pending = collectPendingTier2(box, entry, key, sessionId);
    const pendingMap = new Map(pending.map((m) => [m.id, m]));
    entry.pendingMsgIds = entry.pendingMsgIds.filter((id) => pendingMap.has(id));
    entry.pendingReceipts = sanitizePendingReceipts(entry.pendingReceipts, pendingMap);
    entry.updatedAt = t;

    if (pending.length === 0) {
      entry.fallbackWake.armed = false;
      entry.fallbackWake.lastErr = null;
    }
    saveBoundaryState(state, { env, statePath, inboxDir });

    let cleanedFallback = false;
    let reconcile = null;
    if (eng === 'codex') {
      const resolvedBoardsDir = boardsDir || env.INBOX_BOARDS_DIR || '';
      const resolvedBackupDir = backupDir || env.INBOX_BOUNDARY_BACKUP_DIR || '';
      try {
        listOpenTodos({
          line,
          engine: eng,
          sessionId,
          box,
          boardsDir: resolvedBoardsDir,
          evidenceChecker,
          sync: true,
          now: t,
          env,
          statePath,
          inboxDir,
        });
      } catch (_) {}
      try {
        reconcile = reconcileCodexQueueResiduals({
          line,
          engine: eng,
          sessionId,
          readBox,
          state,
          entry,
          queueOps,
          alreadyLocked: true,
          now: t,
          env,
          statePath,
          inboxDir,
          boardsDir: resolvedBoardsDir,
          backupDir: resolvedBackupDir,
          evidenceChecker,
        });
        cleanedFallback = Boolean(reconcile && reconcile.deletedCount > 0);
      } catch (_) {}
    }
    return { cleaned: true, remaining: pending.length, cleanedFallback, ...(reconcile ? { reconcile } : {}) };
  }, { env, statePath, inboxDir });
}

/**
 * 按收件线同步清理所有已读完的 targetKey 边界状态，并按确切已处理证据安全核对 Codex 队列残留。
 */
function acknowledgeLineDelivered({
  line,
  readBox,
  deleteFallbackQueueItemForSession = null,
  queueOpsForSession = null,
  evidenceChecker = null,
  boardsDir = '',
  backupDir = '',
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
}) {
  const canonLine = canonicalLine(line);
  if (!canonLine) return [];
  const initial = loadBoundaryState({ env, statePath, inboxDir });
  const matches = Object.values(initial.targets || {}).filter((e) => e && canonicalLine(e.line) === canonLine);
  const out = [];
  for (const e of matches) {
    const deleter = typeof deleteFallbackQueueItemForSession === 'function'
      ? (qid) => deleteFallbackQueueItemForSession(e.engine, e.sessionId, qid)
      : null;
    const ops = typeof queueOpsForSession === 'function'
      ? queueOpsForSession(e.engine, e.sessionId)
      : null;
    out.push(acknowledgeDelivered({
      line: e.line,
      engine: e.engine,
      sessionId: e.sessionId,
      readBox,
      deleteFallbackQueueItem: deleter,
      queueOps: ops,
      evidenceChecker,
      boardsDir,
      backupDir,
      now: nowOverride,
      env,
      statePath,
      inboxDir,
    }));
  }
  return out;
}

/**
 * 保底唤醒排空（用于无安全工具边界、整轮结束或 due 巡检时对仍未读的 targetKey 仅唤醒一次）。
 * - 若目标仍在忙：保持 armed，不重复排多条。
 * - 若目标已读完：自动撤防，不唤醒；Codex 侧顺带按确切已处理证据安全核对队列残留。
 * - 若目标空闲且仍有未读二档积压：一次唤醒送出全部合并批次，成功后标 deliveredAt/readAt 并撤防。
 */
function flushFallbackWakes({
  readBox,
  writeBox,
  wakeTarget,
  rwLoad = null,
  rwSave = null,
  queueOpsForSession = null,
  evidenceChecker = null,
  boardsDir = '',
  backupDir = '',
  now: nowOverride,
  env = process.env,
  statePath,
  inboxDir,
}) {
  const t = Number.isFinite(nowOverride) ? nowOverride : nowMs(env);
  const initialState = loadBoundaryState({ env, statePath, inboxDir });
  const keys = Object.keys(initialState.targets || {});
  const results = [];

  for (const key of keys) {
    const res = withTargetLock(key, () => {
      const state = loadBoundaryState({ env, statePath, inboxDir });
      const entry = state.targets[key];
      if (!entry) return null;
      const { line, engine, sessionId } = entry;
      const box = withBoxLock(line, () => readBox(line), { env, statePath, inboxDir });
      const pending = collectPendingTier2(box, entry, key, sessionId);
      if (!pending.length) {
        const hadArmed = Boolean(entry.fallbackWake?.armed || entry.pendingMsgIds.length || entry.pendingReceipts.length);
        if (hadArmed) {
          entry.pendingMsgIds = [];
          entry.pendingReceipts = [];
          entry.fallbackWake.armed = false;
          entry.updatedAt = t;
          saveBoundaryState(state, { env, statePath, inboxDir });
        }
        let reconcile = null;
        if (engine === 'codex' && (hadArmed || entry.fallbackWake?.queueItemId)) {
          try {
            const ops = typeof queueOpsForSession === 'function' ? queueOpsForSession(engine, sessionId) : null;
            reconcile = reconcileCodexQueueResiduals({
              line,
              engine,
              sessionId,
              readBox,
              state,
              entry,
              queueOps: ops,
              alreadyLocked: true,
              now: t,
              env,
              statePath,
              inboxDir,
              boardsDir,
              backupDir,
              evidenceChecker,
            });
          } catch (_) {}
        }
        if (!hadArmed && (!reconcile || !reconcile.deletedCount)) return null;
        return { targetKey: key, status: 'cleared-already-read', ...(reconcile ? { reconcile } : {}) };
      }

      if (!entry.fallbackWake?.armed) return null;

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
        saveBoundaryState(state, { env, statePath, inboxDir });
        return { targetKey: key, line, status: 'queued-turn-end', queueItemId: entry.fallbackWake.queueItemId || null, pendingCount: pending.length };
      }
      if (wr && wr.status === 'sent') {
        const seenIds = new Set(seen.map((m) => m.id));
        withBoxLock(line, () => {
          const latestBox = readBox(line);
          let dirty = false;
          for (const m of latestBox) {
            if (!m || m.withdrawnAt || !seenIds.has(m.id)) continue;
            if (!m.readAt) m.readAt = t;
            m.deliveredAt = m.deliveredAt || t;
            m.deliveryState = 'delivered';
            m.deliveredVia = 'fallback-wake';
            dirty = true;
          }
          if (dirty) writeBox(line, latestBox);
        }, { env, statePath, inboxDir });
        const boxMap = new Map(box.filter((m) => m && m.id).map((m) => [m.id, m]));
        const validPendingRcpts = sanitizePendingReceipts(entry.pendingReceipts, boxMap);
        if (validPendingRcpts.length && typeof rwLoad === 'function' && typeof rwSave === 'function') {
          try {
            const rw = rwLoad();
            for (const r of validPendingRcpts) {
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
        entry.pendingReceipts = validPendingRcpts.filter((r) => !seenIds.has(r.msgId));
        if (!entry.pendingMsgIds.length) {
          entry.fallbackWake.armed = false;
          entry.fallbackWake.queueItemId = null;
        }
        entry.updatedAt = t;
        saveBoundaryState(state, { env, statePath, inboxDir });
        return { targetKey: key, line, status: 'woken', deliveredCount: seen.length, sid: wr.sid || sessionId };
      }
      entry.fallbackWake.lastErr = wr?.err || wr?.status || 'wake-failed';
      entry.updatedAt = t;
      saveBoundaryState(state, { env, statePath, inboxDir });
      return { targetKey: key, status: wr?.status || 'error', err: entry.fallbackWake.lastErr };
    }, { env, statePath, inboxDir });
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
  lineOf,
  sha256,
  targetKey,
  normalizeEngine,
  resolveStatePath,
  resolveBackupDir,
  resolveOpenTodosPath,
  loadOpenTodos,
  saveOpenTodos,
  summarizeMessagePriority,
  upsertOpenTodos,
  listOpenTodos,
  listOpenTodosForLine,
  formatOpenTodosSummary,
  withTargetLock,
  withBoxLock,
  detectBoundaryEngine,
  loadBoundaryState,
  saveBoundaryState,
  isReceiptMsg,
  extractReceiptCodes,
  sanitizePendingReceipts,
  isSafeToolBoundary,
  isBotCodexQueueItem,
  reorderPreservingHuman,
  isOwnFallbackQueueItem,
  fallbackMarker,
  buildFallbackWakeText,
  classifyCodexMachineReminder,
  linkReminderEntries,
  verifyEntryProcessed,
  createCodexQueueOps,
  computeQueueIdentityHash,
  diagnoseCodexQueue,
  repairCodexQueueInPlace,
  rollbackCodexQueueRepair,
  reconcileCodexQueueResiduals,
  sortBoundaryMessages,
  formatBoundaryBatch,
  collectPendingTier2,
  enqueueTier2Busy,
  queueUrgentFallback,
  deliverAtBoundary,
  acknowledgeDelivered,
  acknowledgeLineDelivered,
  flushFallbackWakes,
  isMessageForTarget,
};
