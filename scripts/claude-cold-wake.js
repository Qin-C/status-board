#!/usr/bin/env node
'use strict';
/**
 * 隔离实现：Codex -> Claude Desktop 跨引擎唤醒与休眠精确处理（wip/claude-cold-wake-1214）
 *
 * 定位与诚实边界：
 * - 本机当前不存在供 Codex/外部脚本安全直接唤醒 isRunning=false（UDS wake=dead）
 *   Claude Desktop 原会话的受支持直接入口。
 * - 本模块实现：
 *   1) 严格核对完整标题、desktopSessionId（local_...）与 cliSessionId、归档/双活状态；
 *   2) 活跃态走原路（UDS 直发/steer、2 档忙时 mail-boundary 合批、闲时热窗直发、3 档只落箱）；
 *   3) 休眠/进程不在态：
 *      - 1 档：若配置了受支持的非双写冷唤醒通道（coldWakeTransport）则精确按 local_... 投递；
 *        否则绝不退回 `claude -p --resume` / `--bg --resume`（禁第二写者），落明确未送达状态并
 *        返回非 0（exitCode=1），绝不假绿；
 *      - 2 档：进程不在不冷唤醒，留信箱待下次醒来由 UserPromptSubmit 贴出；
 *      - 3 档：绝不唤醒、绝不探活，只落信箱。
 *   4) 未确认不重发（dispatched_unconfirmed 持久化账本，防止超时/中断后盲目重发双投）。
 *
 * ⛔ 本文件仅在 wip/claude-cold-wake-1214/ 隔离开发与自测，不直接修改现役脚本，
 *    不触碰真实信箱、真实会话目录、凭据或第三方数据。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 依据: Claude 1 小时提示缓存窗口（与 scripts/inbox.js CLAUDE_CACHE_TTL_MS 保持一致）
const DEFAULT_CLAUDE_CACHE_TTL_MS = 60 * 60e3;
const DESKTOP_SESSION_ID_RE = /^local_[A-Za-z0-9-]+$/;
const FORBIDDEN_SECOND_WRITER_PATTERNS = [
  /\bclaude\b[^\n]*\s(?:-p|--print)\b[^\n]*\s(?:-r|--resume)\b/i,
  /\bclaude\b[^\n]*\s(?:-r|--resume)\b[^\n]*\s(?:-p|--print)\b/i,
  /\bclaude\b[^\n]*\s(?:--bg|--background)\b[^\n]*\s(?:-r|--resume)\b/i,
  /\bclaude\b[^\n]*\s(?:-r|--resume)\b[^\n]*\s(?:--bg|--background)\b/i,
  /\bclaude\b[^\n]*\s--fork-session\b/i,
];

function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

function normalizeTitle(title) {
  return String(title || '').trim().replace(/\s+/g, ' ');
}

function isValidDesktopSessionId(id) {
  return DESKTOP_SESSION_ID_RE.test(String(id || '').trim());
}

/**
 * 禁止任何会建立第二写者的 CLI/进程派生命令或传输器。
 */
function assertNoSecondWriterTransport(transport) {
  if (!transport) return { ok: true };
  if (transport.spawnsCliWriter === true || transport.kind === 'cli-resume') {
    return {
      ok: false,
      errorCode: 'FORBIDDEN_SECOND_WRITER',
      err: '禁止通过 CLI --resume / --bg / -p 建立第二个写者进程',
    };
  }
  const cmd = String(transport.command || transport.description || '');
  for (const re of FORBIDDEN_SECOND_WRITER_PATTERNS) {
    if (re.test(cmd)) {
      return {
        ok: false,
        errorCode: 'FORBIDDEN_SECOND_WRITER',
        err: `检测到禁止的第二写者调用模式（${re.source}），已拒绝执行`,
      };
    }
  }
  if (typeof transport.send !== 'function') {
    return {
      ok: false,
      errorCode: 'INVALID_TRANSPORT',
      err: 'coldWakeTransport 缺少受支持的 send() 方法',
    };
  }
  return { ok: true };
}

/**
 * 严格核对目标会话身份：
 * - 必须是未归档的 claude 会话，非双活冲突
 * - 完整标题核对（若调用方指定 expectedTitle，必须与解析出的完整标题一致）
 * - 原始 ID 核对：分离 desktopSessionId (local_...) 与 cliSessionId（裸 UUID），禁止混用
 */
function verifyClaudeTarget(target, constraints = {}) {
  if (!target || typeof target !== 'object') {
    return { ok: false, errorCode: 'TARGET_MISSING', err: '缺少目标会话记录' };
  }
  if (target.engine && target.engine !== 'claude') {
    return { ok: false, errorCode: 'ENGINE_MISMATCH', err: `目标引擎不是 claude（实际: ${target.engine}）` };
  }
  if (target.isArchived === true || target.archived === true) {
    return { ok: false, errorCode: 'TARGET_ARCHIVED', err: `目标会话「${target.title || ''}」已归档，拒绝唤醒` };
  }
  if (target.dualActiveConflict === true) {
    return { ok: false, errorCode: 'DUAL_ACTIVE_CONFLICT', err: `目标线存在双活冲突，拒绝模糊唤醒` };
  }

  const title = normalizeTitle(target.title);
  if (!title) {
    return { ok: false, errorCode: 'MISSING_FULL_TITLE', err: '目标会话缺少完整标题，拒绝投递' };
  }
  if (constraints.expectedTitle && normalizeTitle(constraints.expectedTitle) !== title) {
    return {
      ok: false,
      errorCode: 'TITLE_MISMATCH',
      err: `完整标题不匹配：期望「${normalizeTitle(constraints.expectedTitle)}」，实际「${title}」`,
    };
  }

  const desktopSessionId = String(target.desktopSessionId || '').trim();
  const cliSessionId = String(target.cliSessionId || target.sessionId || '').trim();

  if (constraints.requireDesktopSessionId && !isValidDesktopSessionId(desktopSessionId)) {
    return {
      ok: false,
      errorCode: 'MISSING_DESKTOP_SESSION_ID',
      err: `缺少合法的 Claude Desktop 原始 ID（需 local_...，实际: ${desktopSessionId || '空'}）`,
    };
  }
  if (desktopSessionId && !isValidDesktopSessionId(desktopSessionId)) {
    return {
      ok: false,
      errorCode: 'INVALID_DESKTOP_SESSION_ID',
      err: `desktopSessionId 格式非法（必须是 local_...，不能传 cliSessionId）：${desktopSessionId}`,
    };
  }
  if (!cliSessionId) {
    return { ok: false, errorCode: 'MISSING_CLI_SESSION_ID', err: '缺少目标 cliSessionId' };
  }
  if (isValidDesktopSessionId(cliSessionId) && desktopSessionId && cliSessionId === desktopSessionId) {
    // 允许老记录仅存在 local_...，但在冷唤醒和 UDS 间必须显式区分
  }
  if (constraints.expectedDesktopSessionId && desktopSessionId !== String(constraints.expectedDesktopSessionId).trim()) {
    return {
      ok: false,
      errorCode: 'DESKTOP_ID_MISMATCH',
      err: `desktopSessionId 不匹配：期望 ${constraints.expectedDesktopSessionId}，实际 ${desktopSessionId || '空'}`,
    };
  }
  if (constraints.expectedCliSessionId && cliSessionId !== String(constraints.expectedCliSessionId).trim()) {
    return {
      ok: false,
      errorCode: 'CLI_ID_MISMATCH',
      err: `cliSessionId 不匹配：期望 ${constraints.expectedCliSessionId}，实际 ${cliSessionId}`,
    };
  }

  return {
    ok: true,
    verified: {
      line: String(target.line || title).trim(),
      title,
      desktopSessionId: desktopSessionId || null,
      cliSessionId,
      lastActivityAt: Number(target.lastActivityAt || 0),
    },
  };
}

/**
 * 探测目标 Claude 会话当前运行态（只读）：
 * - 'busy' | 'idle'：本地存在存活进程及 UDS 入口
 * - 'cold'：进程不在（isRunning=false，UDS wake=dead）
 */
function detectRuntimeState(verified, { probeUds, liveStatusMap } = {}) {
  const fromMap = liveStatusMap && verified.cliSessionId ? liveStatusMap.get(verified.cliSessionId) : null;
  if (fromMap === 'busy' || fromMap === 'idle') {
    return { state: fromMap, isRunning: true, source: 'live-map' };
  }
  if (typeof probeUds === 'function') {
    const pr = probeUds(verified);
    if (pr && pr.status === 'busy') return { state: 'busy', isRunning: true, source: 'uds-probe' };
    if (pr && pr.status === 'alive') return { state: 'idle', isRunning: true, source: 'uds-probe' };
    if (pr && pr.status === 'dead') return { state: 'cold', isRunning: false, source: 'uds-probe' };
    return { state: 'error', isRunning: false, source: 'uds-probe', err: pr?.err || `probe:${pr?.status || 'unknown'}` };
  }
  return { state: 'cold', isRunning: false, source: 'default-cold' };
}

function loadLedger(stateFile) {
  if (!stateFile) return { version: 1, deliveries: {} };
  const data = readJsonSafe(stateFile, { version: 1, deliveries: {} });
  if (!data.deliveries || typeof data.deliveries !== 'object') data.deliveries = {};
  return data;
}

function saveLedger(stateFile, data) {
  if (!stateFile) return;
  writeAtomic(stateFile, JSON.stringify(data, null, 2) + '\n');
}

function makeIdempotencyKey(verified, message) {
  if (message.idempotencyKey) return String(message.idempotencyKey).trim();
  const base = `${verified.desktopSessionId || verified.cliSessionId}::${message.id || ''}`;
  if (message.id) return base;
  const h = crypto.createHash('sha256').update(`${base}::${message.tag || ''}::${message.text || ''}`).digest('hex').slice(0, 16);
  return `${base}::${h}`;
}

/**
 * 核心 3×3 路由与投递状态机：
 *   level ∈ {1 (急), 2 (普通), 3 (知会)}
 *   runtime ∈ {busy (忙), idle (闲), cold (进程不在)}
 *
 * 严格约束：
 * - 任何失败/未确认/无安全入口的 1 档投递均返回 ok=false, exitCode=1（绝不假绿）
 * - 未确认（dispatched_unconfirmed）绝不盲目重发
 * - 严禁建立第二写者
 */
function deliverClaudeMessage({
  target,
  constraints = {},
  level,
  message,
  now = Date.now(),
  cacheTtlMs = DEFAULT_CLAUDE_CACHE_TTL_MS,
  stateFile = null,
  liveStatusMap = null,
  probeUds = null,
  sendUds = null,
  enqueueBoundaryBusy = null,
  enqueueBoundaryUrgent = null,
  coldWakeTransport = null,
} = {}) {
  const numericLevel = Number(level);
  if (![1, 2, 3].includes(numericLevel)) {
    return {
      ok: false,
      exitCode: 2,
      outcome: 'invalid-level',
      deliveryState: 'rejected',
      err: `非法档位: ${level}（仅支持 1/2/3）`,
    };
  }
  if (!message || typeof message.text !== 'string' || !message.text.trim()) {
    return {
      ok: false,
      exitCode: 2,
      outcome: 'invalid-message',
      deliveryState: 'rejected',
      err: '缺少有效消息正文',
    };
  }

  // 1) 严格核对完整标题、原始 ID 与目标
  const check = verifyClaudeTarget(target, {
    ...constraints,
    requireDesktopSessionId: numericLevel === 1 && Boolean(constraints.requireDesktopSessionId),
  });
  if (!check.ok) {
    return {
      ok: false,
      exitCode: 2,
      outcome: 'target-verification-failed',
      deliveryState: 'rejected',
      errorCode: check.errorCode,
      err: check.err,
    };
  }
  const verified = check.verified;

  // 2) 3 档（知会）：无论对方忙/闲/进程不在，绝不探活、绝不叫醒、绝不进边界
  if (numericLevel === 3) {
    return {
      ok: true,
      exitCode: 0,
      level: 3,
      runtimeState: 'skipped-tier3',
      outcome: 'inbox-only',
      deliveryState: 'inbox-only',
      woke: false,
      target: verified,
    };
  }

  // 3) 只读探测运行态
  const rt = detectRuntimeState(verified, { probeUds, liveStatusMap });
  const elapsedIdle = verified.lastActivityAt > 0 ? Math.max(0, now - verified.lastActivityAt) : Infinity;
  const withinCache = elapsedIdle <= cacheTtlMs;

  // === 2 档（普通）：忙时工具边界合批；闲且热窗内走 UDS；闲超窗退 3 档；进程不在不冷唤醒 ===
  if (numericLevel === 2) {
    if (rt.state === 'busy') {
      const boundaryRes = typeof enqueueBoundaryBusy === 'function'
        ? enqueueBoundaryBusy({ verified, message, now })
        : { ok: true };
      if (boundaryRes && boundaryRes.ok === false) {
        return {
          ok: false,
          exitCode: 1,
          level: 2,
          runtimeState: 'busy',
          outcome: 'claude-busy-boundary-failed',
          deliveryState: 'inbox-only',
          err: boundaryRes.err || '登记工具边界合批失败',
          target: verified,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        level: 2,
        runtimeState: 'busy',
        outcome: 'claude-busy-batched',
        deliveryState: 'enqueued',
        woke: false,
        batchedAtBoundary: true,
        target: verified,
      };
    }

    if (rt.state === 'idle') {
      if (!withinCache) {
        return {
          ok: true,
          exitCode: 0,
          level: 3,
          requestedLevel: 2,
          degradedFromCache: true,
          runtimeState: 'idle',
          outcome: 'inbox-only',
          deliveryState: 'inbox-only',
          woke: false,
          target: verified,
        };
      }
      if (typeof sendUds !== 'function') {
        return {
          ok: false,
          exitCode: 1,
          level: 2,
          runtimeState: 'idle',
          outcome: 'claude-uds-unavailable',
          deliveryState: 'inbox-only',
          err: '缺少活跃 UDS 发送通道',
          target: verified,
        };
      }
      const wr = sendUds(verified, message, { steer: false });
      if (wr && wr.status === 'sent') {
        return {
          ok: true,
          exitCode: 0,
          level: 2,
          runtimeState: 'idle',
          outcome: 'claude-warm-woken',
          deliveryState: 'delivered',
          woke: true,
          via: 'uds',
          sid: wr.sid || verified.cliSessionId,
          target: verified,
        };
      }
      if (wr && wr.status === 'busy') {
        if (typeof enqueueBoundaryBusy === 'function') {
          enqueueBoundaryBusy({ verified, message, now });
        }
        return {
          ok: true,
          exitCode: 0,
          level: 2,
          runtimeState: 'busy',
          outcome: 'claude-busy-batched',
          deliveryState: 'enqueued',
          woke: false,
          batchedAtBoundary: true,
          target: verified,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        level: 2,
        runtimeState: 'cold',
        outcome: 'claude-cold-queued',
        deliveryState: 'queued-cold',
        woke: false,
        reason: wr?.status || 'dead',
        target: verified,
      };
    }

    // 2 档 × 进程不在（cold）：绝不冷唤醒，明确留箱待下次醒来贴出
    return {
      ok: true,
      exitCode: 0,
      level: 2,
      runtimeState: 'cold',
      outcome: 'claude-cold-queued',
      deliveryState: 'queued-cold',
      woke: false,
      reason: rt.err || 'process-absent',
      target: verified,
    };
  }

  // === 1 档（急） ===
  // 3a) 活跃原路（busy / idle）：走现有 UDS 直发（忙时 steer=true）
  if (rt.state === 'busy' || rt.state === 'idle') {
    if (typeof sendUds !== 'function') {
      return {
        ok: false,
        exitCode: 1,
        level: 1,
        runtimeState: rt.state,
        outcome: 'claude-wake-undelivered',
        deliveryState: 'undelivered',
        err: '缺少活跃 UDS 发送通道',
        target: verified,
      };
    }
    const wr = sendUds(verified, message, { steer: true });
    if (wr && wr.status === 'sent') {
      return {
        ok: true,
        exitCode: 0,
        level: 1,
        runtimeState: rt.state,
        outcome: (wr.steered || rt.state === 'busy') ? 'claude-steered' : 'claude-woken',
        deliveryState: 'delivered',
        woke: true,
        steered: Boolean(wr.steered || rt.state === 'busy'),
        via: 'uds',
        sid: wr.sid || verified.cliSessionId,
        target: verified,
      };
    }
    // 若发送瞬间进程刚退出（status === 'dead'），落入下面的冷唤醒/未送达分支；
    // 若仍活跃但 steer/发送被拒，登记安全工具边界优先送达，但必须返回非 0（不假绿！）
    if (wr && wr.status !== 'dead') {
      if (typeof enqueueBoundaryUrgent === 'function') {
        enqueueBoundaryUrgent({ verified, message, now });
      }
      return {
        ok: false,
        exitCode: 1,
        level: 1,
        runtimeState: rt.state,
        outcome: 'claude-wake-undelivered',
        deliveryState: 'enqueued',
        woke: false,
        boundaryPriority: true,
        err: `活跃 UDS 1 档直发未送达(${wr.status}${wr.err ? ':' + wr.err : ''})，已登记最近安全工具边界优先送达`,
        target: verified,
      };
    }
  }

  // 3b) 1 档 × 休眠/进程不在（cold）：必须具备合法 local_... 原始 ID
  if (!isValidDesktopSessionId(verified.desktopSessionId)) {
    return {
      ok: false,
      exitCode: 1,
      level: 1,
      runtimeState: 'cold',
      outcome: 'claude-cold-wake-invalid-id',
      deliveryState: 'undelivered-cold-session',
      woke: false,
      errorCode: 'MISSING_DESKTOP_SESSION_ID',
      err: `休眠精确唤醒需要合法 desktopSessionId（local_...），当前缺失或非法（cliSessionId=${verified.cliSessionId} 不可用于桌面 SendMessage）`,
      target: verified,
    };
  }

  // 禁第二写者防线
  const transportCheck = assertNoSecondWriterTransport(coldWakeTransport);
  if (!transportCheck.ok) {
    return {
      ok: false,
      exitCode: 1,
      level: 1,
      runtimeState: 'cold',
      outcome: 'claude-cold-wake-forbidden-second-writer',
      deliveryState: 'undelivered-cold-session',
      woke: false,
      errorCode: transportCheck.errorCode,
      err: transportCheck.err,
      target: verified,
    };
  }

  const idempotencyKey = makeIdempotencyKey(verified, message);
  const ledger = loadLedger(stateFile);
  const existing = ledger.deliveries[idempotencyKey];

  // 未确认不重发守卫
  if (existing) {
    if (existing.status === 'confirmed') {
      return {
        ok: true,
        exitCode: 0,
        level: 1,
        runtimeState: 'cold',
        outcome: 'cold-wake-already-confirmed',
        deliveryState: 'delivered',
        woke: false,
        idempotentHit: true,
        idempotencyKey,
        confirmedAt: existing.confirmedAt,
        target: verified,
      };
    }
    if (existing.status === 'dispatched_unconfirmed') {
      return {
        ok: false,
        exitCode: 1,
        level: 1,
        runtimeState: 'cold',
        outcome: 'cold-wake-unconfirmed-no-resend',
        deliveryState: 'undelivered-unconfirmed',
        woke: false,
        idempotencyKey,
        dispatchedAt: existing.dispatchedAt,
        err: `同幂等键(${idempotencyKey})上次冷唤醒未收到确认回执，禁止盲目重发；请先核实目标会话是否已收到后再决定`,
        target: verified,
      };
    }
  }

  // 默认现状：本机无受支持的直接冷唤醒入口 -> 明确报告未送达 + 非 0 退出 + 精确人工/桥接定位信息（绝不假绿）
  if (!coldWakeTransport) {
    const manualHandoff = {
      line: verified.line,
      fullTitle: verified.title,
      desktopSessionId: verified.desktopSessionId,
      cliSessionId: verified.cliSessionId,
      messageId: message.id || null,
      idempotencyKey,
      note: '本机无受支持的 Codex 直达休眠 Claude Desktop 会话入口；严禁使用 claude -p --resume 建第二写者。请通过 Claude Desktop 原生 SendMessage(to=desktopSessionId) 或在目标会话唤醒后由 UserPromptSubmit 自动贴出信箱。',
    };
    ledger.deliveries[idempotencyKey] = {
      status: 'undelivered_no_entrypoint',
      recordedAt: now,
      targetTitle: verified.title,
      desktopSessionId: verified.desktopSessionId,
      cliSessionId: verified.cliSessionId,
      messageId: message.id || null,
    };
    saveLedger(stateFile, ledger);
    return {
      ok: false,
      exitCode: 1,
      level: 1,
      runtimeState: 'cold',
      outcome: 'claude-cold-wake-unavailable',
      deliveryState: 'undelivered-cold-session',
      woke: false,
      errorCode: 'NO_SUPPORTED_COLD_WAKE_ENTRYPOINT',
      idempotencyKey,
      err: `目标 Claude 会话「${verified.title}」(${verified.desktopSessionId}) 进程不在(isRunning=false, UDS=dead)，本机无受支持的直接冷唤醒入口；已保留信箱未读并标记明确未送达（不建第二写者、不假绿）`,
      manualHandoff,
      target: verified,
    };
  }

  // 已接入受支持的非双写冷唤醒通道（如未来官方本地受控 API 或常驻 Claude Desktop 受控桥接）：
  // 先落 dispatched_unconfirmed 再调用，确保进程异常中断后也不会盲目重发
  ledger.deliveries[idempotencyKey] = {
    status: 'dispatched_unconfirmed',
    dispatchedAt: now,
    targetTitle: verified.title,
    desktopSessionId: verified.desktopSessionId,
    cliSessionId: verified.cliSessionId,
    messageId: message.id || null,
  };
  saveLedger(stateFile, ledger);

  let tr;
  try {
    tr = coldWakeTransport.send({
      targetTitle: verified.title,
      line: verified.line,
      desktopSessionId: verified.desktopSessionId,
      cliSessionId: verified.cliSessionId,
      idempotencyKey,
      messageId: message.id || null,
      tag: message.tag || '急',
      text: message.text,
    });
  } catch (e) {
    ledger.deliveries[idempotencyKey].lastError = String(e?.message || e);
    saveLedger(stateFile, ledger);
    return {
      ok: false,
      exitCode: 1,
      level: 1,
      runtimeState: 'cold',
      outcome: 'claude-cold-wake-unconfirmed',
      deliveryState: 'undelivered-unconfirmed',
      woke: false,
      idempotencyKey,
      err: `冷唤醒通道异常且未确认送达(${String(e?.message || e)})；已锁定未确认状态，禁止盲目重发`,
      target: verified,
    };
  }

  const confirmedTargetMatches = Boolean(
    tr && tr.confirmed === true &&
    String(tr.matchedDesktopSessionId || '').trim() === verified.desktopSessionId &&
    String(tr.idempotencyKey || idempotencyKey).trim() === idempotencyKey
  );
  if (confirmedTargetMatches) {
    ledger.deliveries[idempotencyKey] = {
      ...ledger.deliveries[idempotencyKey],
      status: 'confirmed',
      confirmedAt: now,
      receiptId: tr.receiptId || null,
    };
    saveLedger(stateFile, ledger);
    return {
      ok: true,
      exitCode: 0,
      level: 1,
      runtimeState: 'cold',
      outcome: 'claude-cold-woken',
      deliveryState: 'delivered',
      woke: true,
      via: tr.via || 'cold-wake-transport',
      idempotencyKey,
      receiptId: tr.receiptId || null,
      desktopSessionId: verified.desktopSessionId,
      target: verified,
    };
  }

  // 通道未给出匹配 local_... 的明确确认（例如超时、返回 accepted 但无回执、或目标 ID 回显不符）：
  // 维持 dispatched_unconfirmed（不重发）并返回非 0（不假绿）
  ledger.deliveries[idempotencyKey].lastError = tr?.err || `unconfirmed(${tr?.status || 'unknown'})`;
  saveLedger(stateFile, ledger);
  return {
    ok: false,
    exitCode: 1,
    level: 1,
    runtimeState: 'cold',
    outcome: 'claude-cold-wake-unconfirmed',
    deliveryState: 'undelivered-unconfirmed',
    woke: false,
    idempotencyKey,
    err: `冷唤醒未获得匹配 ${verified.desktopSessionId} 的确认回执(${tr?.err || tr?.status || 'no-confirmation'})；已锁定未确认状态，禁止重发`,
    target: verified,
  };
}

module.exports = {
  DEFAULT_CLAUDE_CACHE_TTL_MS,
  DESKTOP_SESSION_ID_RE,
  isValidDesktopSessionId,
  assertNoSecondWriterTransport,
  verifyClaudeTarget,
  detectRuntimeState,
  makeIdempotencyKey,
  deliverClaudeMessage,
};
