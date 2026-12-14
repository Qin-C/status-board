#!/usr/bin/env node
'use strict';
/**
 * fail-notice.js —— 失败/未完成/失联/确认待接手机器回执的防吞、实时可见、重投去重与接手闭环模块
 *
 * 解决的问题（2026-12-14 事故复盘）：
 * - 21:40:18 claude-cold-wake-1214 回 partial、delivery.json=verified，
 *   21:42:22 6 条机器回执折叠只显示前 3 条，该条未展示却被标 readAt。
 *
 * 核心不变量：
 * 1. 可信来源校验：仅可信机器发件人 + 结构化/受信任失败信号可触发失败告警与提权；
 *    人工或普通正文里伪造 partial/failed/退出码 8/【急】绝不越权。
 * 2. 线/会话严格隔离：非本线、错会话、路由头「发给 <别线>」的误投（含紧急误投）绝不越权、
 *    不注入当前会话、不入当前线未决台账。
 * 3. 独立渲染与未决台账：失败/部分完成/退出码非零/失联/确认待接手从普通机器回执折叠中剥离独立展示；
 *    delivery.json verified / inbox=verified / readAt 均不等于接手，未决项在下次工具边界
 *    (Claude PostToolBatch / Codex PostToolUse) 及轮首 (UserPromptSubmit) 持续提醒直至接手有据。
 * 4. 重投去重与接手抑制：同线同 taskKey 重投自动合并去重；收到更新的成功回执或确切接手凭证后
 *    立即抑制陈旧失败提醒，不再打扰主会话。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

let lineAlias = null;
try {
  lineAlias = require(path.join(__dirname, 'line-alias'));
} catch (_) {
  try {
    lineAlias = require(path.join(os.homedir(), '.claude', 'scripts', 'line-alias'));
  } catch (__) {
    lineAlias = null;
  }
}

const TRUSTED_MACHINE_FROM_RE = /(?:[（(]机器|^(?:codex-run|gemini-app-run|gemini-web-run|agent-run|dispatch-failure-reconcile|sink-ledger|patrol|持续故障看门|派活巡检|状态板)(?:\b|[（(:/_\-\s]|$))/i;
const ROUTING_HEADER_TARGET_RE = /^\s*【[^】\r\n]{1,24}】\s*发给\s*([^:：\n(\[（【]{1,40})/;
const URGENT_TAG_RE = /^急(?:#[0-9a-f]{4})?$/i;
const URGENT_LINE1_HEAD_RE = /^\s*【急(?:[^】\r\n]*)】/;

// 失败 / 未完成 / 失联 / 确认待接手信号（仅对已核验的可信机器回执生效）
const FAILURE_OUTCOMES = new Set([
  'failed',
  'fail',
  'partial',
  'lost',
  'lost_unrecorded',
  'timeout',
  'blocked',
  'empty',
  'network',
  'app-stopped',
  'stalled',
  'handoff_failed',
  'unclaimed',
  'await_confirm_unclaimed',
  'pending_handoff',
]);

const SUCCESS_OUTCOMES = new Set([
  'ok',
  'success',
  'succeeded',
  'completed',
  'done',
  'accepted',
  '完成',
  '成功',
  '合格',
  '作废',
]);

const FAILURE_TEXT_PATTERNS = [
  { kind: 'partial', re: /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:partial|部分完成|未完成)\b|\bpartial\b|部分完成)/i },
  { kind: 'failed', re: /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:failed|fail|error|失败)\b|\bfailed\b|执行失败|任务失败|异常退出)/i },
  { kind: 'lost', re: /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:lost|lost_unrecorded|失联)\b|\blost_unrecorded\b|已失联|会话失联|进程消失|失联)/i },
  { kind: 'pending_handoff', re: /(?:确认待接手|待接手|仍未接手|未接手|handoff_failed|await_confirm_unclaimed|需(?:立即)?接手)/i },
  { kind: 'timeout', re: /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:timeout|stalled|超时)\b|运行超时|超时被杀)/i },
  { kind: 'blocked', re: /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:blocked|停下|没做成|app-stopped)\b|阻塞待处理)/i },
];

const NONZERO_EXIT_RE = /(?:退出码|exit[_\s-]?code|app_exit_code|\brc)\s*[:=：]?\s*([1-9]\d*)(?!\d)/i;
const ZERO_EXIT_RE = /(?:退出码|exit[_\s-]?code|app_exit_code|\brc)\s*[:=：]?\s*0(?!\d)/i;
const DELIVERY_VERIFIED_ONLY_RE = /(?:delivery\.json[^\n]{0,40}verified|inbox\s*=\s*verified|board\s*=\s*verified|delivery\s*[:=：]\s*verified)/i;

const TAKEOVER_VERIFIED_RE = /(?:接手成功|已接手(?:并|完成|闭环|验证|核验)?|接手有据|已验收(?:[:：]?\s*(?:合格|作废))?|takeover[_\s-]?verified|accepted[_\s-]?by|resolution[_\s-]?evidence)/i;
const SUCCESS_TEXT_RE = /(?:(?:状态|outcome|status|结果)\s*[:=：]\s*(?:ok|完成|成功|done|completed)\b|跑完\s*[—–-]{1,3}\s*ok\b|全部通过|已完成且验收)/i;
const HEADLINE_OK_RE = /(?:跑完\s*[—–-]{1,3}\s*ok\b|(?:状态|outcome|status|结果)\s*[:=：]\s*(?:ok|完成|成功|done|completed)\b)/i;
const TRANSFER_REASON_PAREN_RE = /[（(][^()（）\r\n]{0,80}(?:转派|回退|改派|上次|上一轮|上轮|前任|前次|旧轮|重试)[^()（）\r\n]{0,40}[）)]/g;
const ENGINE_SPEC_RE = /(?:引擎|engine|model)\s*[:=：]?\s*[A-Za-z0-9._/-]+/gi;
const ENGINE_OR_MODEL_NAME_RE = /^(?:gemini-\d[a-z0-9.-]*|claude-(?:opus|sonnet|haiku|\d)[a-z0-9.-]*|gpt-\d[a-z0-9.-]*|o[1-9](?:-[a-z0-9.-]+)?|agy|codex|qwen\d[a-z0-9.-]*|deepseek-[a-z0-9.-]+)$/i;

const TASK_KEY_PATTERNS = [
  /(?:任务|task|run|job|demand)[_\s-]?(?:id|key|name)?\s*[:=：]\s*([A-Za-z0-9][A-Za-z0-9._-]{2,64})/i,
  /\b((?:\d{8}-)?\d{6}-[a-z][a-z0-9]+(?:-[a-z0-9]+){1,8})(?=\/rounds\/|\/|\b)/i,
  /`([a-z][a-z0-9]+(?:-[a-z0-9]+){1,8})`/,
  /\b([a-z][a-z0-9]+(?:-[a-z0-9]+){2,8})\b/,
  /#([0-9a-f]{4})(?![0-9a-f])/i,
];

const TAKEOVER_OWNER_PATTERNS = [
  /(?:接手(?:人|线|方|责任人)?|待接手方|owner|takeover(?:_owner)?)\s*[:=：]\s*([^\r\n，。,;；()（）]{1,36}?)(?=\s*(?:[，。,;；\r\n()（）]|$))/i,
  /由\s*([^\r\n，。,;；()（）]{1,28}?)\s*(?:接手|续做|承接|处理)/,
];

function sha256(str) {
  return createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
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
  const base = lineOf(titleOrLine);
  if (!base) return '';
  if (lineAlias && typeof lineAlias.canonicalizeLine === 'function') {
    return lineAlias.canonicalizeLine(base);
  }
  return base;
}

function stamp(ms) {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isTrustedMachineSender(from) {
  const s = String(from || '').trim();
  if (!s) return false;
  return TRUSTED_MACHINE_FROM_RE.test(s);
}

function extractRoutingHeaderTarget(text) {
  const firstLine = String(text || '').split(/\r?\n/)[0] || '';
  const m = ROUTING_HEADER_TARGET_RE.exec(firstLine);
  if (!m) return '';
  return String(m[1] || '').trim();
}

/**
 * 核验信件归属：拦截错会话、非本线、路由头「发给 <别线>」的误投（含紧急误投）。
 */
function verifyTargetOwnership(m, ctx = {}) {
  if (!m || typeof m !== 'object') {
    return { ok: false, reason: 'invalid-message' };
  }
  const currentLine = canonicalLine(ctx.line || '');
  const currentSid = String(ctx.sessionId || '').trim();

  const msgSid = String(m.toSessionId || m.targetSid || '').trim();
  if (msgSid && currentSid && msgSid !== currentSid) {
    return { ok: false, reason: 'wrong-session', expectedSid: msgSid, currentSid };
  }

  const explicitTargetLine = canonicalLine(m.toLine || m.targetLine || m.toTitle || '');
  if (explicitTargetLine && currentLine && explicitTargetLine !== currentLine) {
    return { ok: false, reason: 'wrong-line', expectedLine: explicitTargetLine, currentLine };
  }

  const headerTarget = canonicalLine(extractRoutingHeaderTarget(m.text));
  if (headerTarget && currentLine && headerTarget !== currentLine) {
    return { ok: false, reason: 'misrouted-header-line', expectedLine: headerTarget, currentLine };
  }

  return { ok: true, line: currentLine || explicitTargetLine || headerTarget };
}

/**
 * 严格的急件授权判定：
 * - 先过 verifyTargetOwnership（非本线/错会话/误投急件一律拦截，不越权）；
 * - 拒绝普通 3 档知会正文伪造【急】或第二行起伪造【急】。
 */
function isAuthorizedUrgent(m, ctx = {}) {
  if (!m || typeof m !== 'object') return false;
  const own = verifyTargetOwnership(m, ctx);
  if (!own.ok) return false;
  if (m.deliveryLevel === 3 && !m.steer && !URGENT_TAG_RE.test(String(m.tag || ''))) {
    return false;
  }
  if (m.steer === true || m.deliveryLevel === 1 || URGENT_TAG_RE.test(String(m.tag || ''))) {
    return true;
  }
  const firstLine = String(m.text || '').split(/\r?\n/)[0] || '';
  if (URGENT_LINE1_HEAD_RE.test(firstLine) && String(m.tag || '') !== '知会') {
    return true;
  }
  return false;
}

function extractTaskKey(m) {
  if (!m) return '';
  for (const field of ['taskKey', 'taskId', 'runId', 'demandId', 'jobId']) {
    if (m[field] && String(m[field]).trim()) {
      return String(m[field]).trim().toLowerCase();
    }
  }
  const text = String(m.text || '');
  const scrubbed = text.replace(ENGINE_SPEC_RE, ' ');
  for (const re of TASK_KEY_PATTERNS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const gre = new RegExp(re.source, flags);
    let hit;
    while ((hit = gre.exec(scrubbed)) !== null) {
      if (hit[1]) {
        const cand = String(hit[1]).trim().toLowerCase();
        if (cand && !ENGINE_OR_MODEL_NAME_RE.test(cand)) {
          return cand;
        }
      }
      if (hit[0] === '') gre.lastIndex += 1;
    }
  }
  if (m.ask) return `ask-${String(m.ask).trim().toLowerCase()}`;
  return m.id ? `msg-${String(m.id).trim().toLowerCase()}` : '';
}

function extractTakeoverOwner(m, fallbackLine) {
  if (m && typeof m === 'object') {
    for (const field of ['takeoverOwner', 'handoffOwner', 'owner', 'assignee']) {
      if (m[field] && String(m[field]).trim()) return String(m[field]).trim();
    }
  }
  const text = String(m?.text || '');
  for (const re of TAKEOVER_OWNER_PATTERNS) {
    const hit = re.exec(text);
    if (hit && hit[1]) {
      const candidate = String(hit[1]).trim();
      if (candidate && !/^(?:无|未|否|待|不|verified)$/i.test(candidate)) {
        return candidate;
      }
    }
  }
  return canonicalLine(fallbackLine) || '当前主线';
}

function compactSummary(text, maxChars = 120) {
  const raw = String(text || '').trim().replace(/\s+/g, ' ');
  if (!raw) return '';
  const stripped = raw
    .replace(/^(?:【(?:知会|回执[^】]*|急[^】]*)】\s*)?(?:发给\s*[^:：\n]{1,30}[:：]\s*)?/, '')
    .trim() || raw;
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars)}…` : stripped;
}

/**
 * 判定单条消息是否为「可信机器失败/未完成/失联/确认待接手」回执，或「接手/成功闭环」证据。
 *
 * 严格防护：
 * - 非本线 / 错会话 / 误投路由头 ⇒ 拒绝分类，返回 blocked: true；
 * - 非可信机器发件人 ⇒ 绝不当作机器失败告警（防止正文伪造越权）；
 * - delivery.json verified / inbox=verified / board=verified 绝不当作接手凭证。
 */
function classifyMessage(m, ctx = {}) {
  const own = verifyTargetOwnership(m, ctx);
  if (!own.ok) {
    return {
      isFailure: false,
      isResolution: false,
      blocked: true,
      blockReason: own.reason,
      trustedMachine: false,
      taskKey: '',
    };
  }

  const trustedMachine = isTrustedMachineSender(m.from);
  const taskKey = extractTaskKey(m);
  const text = String(m.text || '');
  const metaOutcome = String(m.outcome || m.status || m.handoffState || '').trim().toLowerCase();
  const rawExit = m.exitCode ?? m.rc ?? m.app_exit_code;
  const metaExitCode = (rawExit !== undefined && rawExit !== null && String(rawExit).trim() !== '' && Number.isFinite(Number(rawExit)))
    ? Number(rawExit)
    : null;

  // 先剥离括号内的转派/上轮原因（如「(上一轮 partial 转派)」「(上一轮 partial 退出码 8 转派)」），
  // 防止新回执正文或括号引用旧轮 partial / 非零退出码时污染当前 ok 判定。
  const textWithoutTransferReason = text.replace(TRANSFER_REASON_PAREN_RE, '');
  const headlineFirstLine = textWithoutTransferReason.split(/\r?\n/)[0] || '';
  const hasExplicitOkOutcome = Boolean(metaOutcome && SUCCESS_OUTCOMES.has(metaOutcome) && !FAILURE_OUTCOMES.has(metaOutcome));
  const hasOkHeadline = HEADLINE_OK_RE.test(headlineFirstLine);
  const textExitSource = (metaExitCode === 0 || hasExplicitOkOutcome)
    ? ''
    : (hasOkHeadline ? headlineFirstLine : textWithoutTransferReason);
  const textExitMatch = textExitSource ? NONZERO_EXIT_RE.exec(textExitSource) : null;
  const exitCode = (metaExitCode !== null && metaExitCode !== 0)
    ? metaExitCode
    : (textExitMatch ? Number(textExitMatch[1]) : null);

  const deliveryVerifiedOnly = Boolean(
    m.deliveryVerifiedOnly ||
    (m.delivery && String(m.delivery.status || '').toLowerCase() === 'verified' && !m.takeoverVerified) ||
    DELIVERY_VERIFIED_ONLY_RE.test(text)
  );

  // 1. 显式接手有据 / 验收闭环（允许可信机器或同线显式 takeoverVerified 标记，绝不把 delivery.json=verified 当接手）
  const hasExplicitTakeover = Boolean(
    m.takeoverVerified === true ||
    m.resolvedAt ||
    m.acceptedAt ||
    (trustedMachine && TAKEOVER_VERIFIED_RE.test(text))
  );

  // 2. 失败/未完成/退出码非零/失联/确认待接手（严格要求可信机器发件人）
  // 主标题明确为「跑完 —— ok」或结构化 outcome=ok/exitCode=0 且无非零退出码时绝不误判失败
  const isExplicitOkHeadline = Boolean((hasOkHeadline || hasExplicitOkOutcome) && (exitCode === null || exitCode === 0));
  let failureKind = null;
  if (trustedMachine) {
    if (metaOutcome && FAILURE_OUTCOMES.has(metaOutcome)) {
      failureKind = metaOutcome;
    } else if (exitCode !== null && exitCode !== 0) {
      failureKind = exitCode === 8 ? 'partial' : exitCode === 7 ? 'lost' : 'failed';
    } else if (!isExplicitOkHeadline) {
      for (const pat of FAILURE_TEXT_PATTERNS) {
        if (pat.re.test(textWithoutTransferReason)) {
          failureKind = pat.kind;
          break;
        }
      }
    }
  }

  // 若同时有明确失败信号，绝不误判为成功闭环
  if (failureKind && !hasExplicitTakeover) {
    const statusLabel = exitCode !== null && exitCode !== 0
      ? `${failureKind}(exit=${exitCode})`
      : failureKind;
    const takeoverOwner = extractTakeoverOwner(m, own.line || ctx.line);
    const summary = compactSummary(text, 120);
    return {
      isFailure: true,
      isResolution: false,
      blocked: false,
      trustedMachine: true,
      taskKey,
      failureKind,
      exitCode,
      statusLabel,
      takeoverOwner,
      deliveryVerifiedOnly,
      summary,
      fingerprint: sha256(`${own.line || ''}|${taskKey}|${failureKind}|${exitCode ?? ''}`).slice(0, 16),
    };
  }

  // 3. 可信成功闭环或显式接手有据（可抑制陈旧失败）
  const isSuccessOutcome = Boolean(
    trustedMachine &&
    !failureKind &&
    (
      (metaOutcome && SUCCESS_OUTCOMES.has(metaOutcome)) ||
      (metaExitCode === 0 && !exitCode) ||
      (SUCCESS_TEXT_RE.test(text) && !exitCode) ||
      (ZERO_EXIT_RE.test(text) && !exitCode)
    )
  );

  if ((hasExplicitTakeover || isSuccessOutcome) && taskKey) {
    const evidence = m.takeoverEvidence
      || m.resolutionEvidence
      || (hasExplicitTakeover ? `takeover-verified:${m.id || taskKey}` : `trusted-success:${m.id || taskKey}`);
    return {
      isFailure: false,
      isResolution: true,
      blocked: false,
      trustedMachine,
      taskKey,
      resolutionEvidence: String(evidence),
      resolvedBy: String(m.from || 'system'),
    };
  }

  return {
    isFailure: false,
    isResolution: false,
    blocked: false,
    trustedMachine,
    taskKey,
  };
}

function isTrustedFailureNotice(m, ctx = {}) {
  return classifyMessage(m, ctx).isFailure;
}

function resolveInboxDir(opts = {}) {
  const env = opts.env || process.env;
  if (opts.inboxDir) return opts.inboxDir;
  if (opts.ledgerPath) return path.dirname(opts.ledgerPath);
  if (env.INBOX_DIR) return env.INBOX_DIR;
  return path.join(os.homedir(), '.status-board', 'inbox');
}

function resolveLedgerPath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.ledgerPath) return opts.ledgerPath;
  if (env.INBOX_FAIL_LEDGER_PATH) return env.INBOX_FAIL_LEDGER_PATH;
  return path.join(resolveInboxDir(opts), '.fail-notice-ledger.json');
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

function loadLedger(opts = {}) {
  const file = resolveLedgerPath(opts);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      throw new Error('fail-notice ledger corrupt');
    }
    return { version: 1, entries: parsed.entries };
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, entries: {} };
    try {
      if (fs.existsSync(file)) fs.renameSync(file, `${file}.${Date.now()}.bad`);
    } catch (_) {}
    return { version: 1, entries: {} };
  }
}

function saveLedger(ledger, opts = {}) {
  const file = resolveLedgerPath(opts);
  writeAtomic(file, JSON.stringify({ version: 1, entries: ledger.entries || {} }, null, 2) + '\n');
}

function ledgerKey(line, taskKey) {
  const l = canonicalLine(line);
  const k = String(taskKey || '').trim().toLowerCase();
  if (!l || !k) return '';
  return `${l}::${k}`;
}

/**
 * 将信箱中的消息同步进未决失败台账：
 * - 同线同 taskKey 重投自动去重（deliveryCount 累加，保持单条台账）；
 * - 收到更新的接手有据/成功回执后自动将旧失败标 resolved 并抑制；
 * - 忽略非本线/错会话/伪造正文消息。
 */
function syncBoxWithLedger({
  line,
  sessionId = '',
  box = [],
  now = Date.now(),
  env = process.env,
  inboxDir,
  ledgerPath,
  persist = true,
} = {}) {
  const canonLine = canonicalLine(line);
  const ledger = loadLedger({ env, inboxDir, ledgerPath });
  if (!canonLine) {
    return { unresolved: [], suppressedMsgIds: new Set(), failureMetaByMsgId: new Map(), ledger };
  }

  let dirty = false;
  const sorted = [...(Array.isArray(box) ? box : [])]
    .filter((m) => m && typeof m === 'object' && !m.withdrawnAt)
    .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));

  const failureMetaByMsgId = new Map();
  const suppressedMsgIds = new Set();

  for (const m of sorted) {
    const c = classifyMessage(m, { line: canonLine, sessionId });
    if (c.blocked || !c.taskKey) continue;
    const key = ledgerKey(canonLine, c.taskKey);
    if (!key) continue;
    const msgAt = Number(m.at || now);
    const isUnreadMsg = !m.readAt && !m.deliveredAt;

    if (c.isFailure) {
      failureMetaByMsgId.set(m.id, c);
      const existing = ledger.entries[key];
      if (existing && existing.state === 'resolved' && Number(existing.resolvedAt || 0) >= msgAt) {
        // 已被更新的接手/成功回执覆盖的陈旧失败 ⇒ 抑制
        if (m.id) suppressedMsgIds.add(m.id);
        continue;
      }
      // 严禁在首轮或日常同步时把上线前历史已读回执当成新未决告警重放：
      // 仅对「新未读」失败或「已在本会话正式跟踪的 live-unread 未决项」建账/续跟。
      if (!existing || existing.state === 'resolved' || existing.state === 'historical-baseline') {
        if (!isUnreadMsg) continue;
        ledger.entries[key] = {
          key,
          line: canonLine,
          origin: 'live-unread',
          trackedSessionId: String(sessionId || m.toSessionId || m.targetSid || ''),
          targetSessionId: String(m.toSessionId || m.targetSid || ''),
          taskKey: c.taskKey,
          state: 'unresolved',
          failureKind: c.failureKind,
          statusLabel: c.statusLabel,
          exitCode: c.exitCode,
          takeoverOwner: c.takeoverOwner,
          deliveryVerifiedOnly: c.deliveryVerifiedOnly,
          summary: c.summary,
          fingerprint: c.fingerprint,
          firstSeenAt: msgAt,
          lastFailureAt: msgAt,
          lastUpdatedAt: now,
          deliveryCount: 1,
          latestMsgId: m.id || '',
          sourceMsgIds: m.id ? [m.id] : [],
          remindedCount: 0,
          lastRemindedAt: 0,
        };
        dirty = true;
      } else {
        // 重投去重：仅当发现未见过的新未读 msgId 时递增 deliveryCount
        const seenIds = Array.isArray(existing.sourceMsgIds) ? existing.sourceMsgIds : [];
        const isNewDelivery = Boolean(isUnreadMsg && m.id && !seenIds.includes(m.id));
        if (isNewDelivery) {
          seenIds.push(m.id);
          existing.origin = 'live-unread';
          if (!existing.trackedSessionId && sessionId) existing.trackedSessionId = String(sessionId);
          existing.sourceMsgIds = seenIds;
          existing.deliveryCount = seenIds.length;
          existing.latestMsgId = m.id;
          existing.lastFailureAt = Math.max(Number(existing.lastFailureAt || 0), msgAt);
          existing.failureKind = c.failureKind;
          existing.statusLabel = c.statusLabel;
          existing.exitCode = c.exitCode;
          existing.takeoverOwner = c.takeoverOwner || existing.takeoverOwner;
          existing.deliveryVerifiedOnly = existing.deliveryVerifiedOnly || c.deliveryVerifiedOnly;
          existing.summary = c.summary || existing.summary;
          existing.lastUpdatedAt = now;
          dirty = true;
        }
      }
    } else if (c.isResolution) {
      const existing = ledger.entries[key];
      if (existing && existing.state === 'unresolved' && msgAt >= Number(existing.lastFailureAt || 0)) {
        existing.state = 'resolved';
        existing.resolvedAt = msgAt;
        existing.resolvedBy = c.resolvedBy;
        existing.resolutionEvidence = c.resolutionEvidence;
        existing.lastUpdatedAt = now;
        dirty = true;
      } else if (!existing && isUnreadMsg) {
        // 仅对新到达的成功/接手记录建 resolved 抑制项，避免扫全历史污染台账
        ledger.entries[key] = {
          key,
          line: canonLine,
          origin: 'live-unread',
          trackedSessionId: String(sessionId || m.toSessionId || m.targetSid || ''),
          targetSessionId: String(m.toSessionId || m.targetSid || ''),
          taskKey: c.taskKey,
          state: 'resolved',
          resolvedAt: msgAt,
          resolvedBy: c.resolvedBy,
          resolutionEvidence: c.resolutionEvidence,
          lastFailureAt: 0,
          lastUpdatedAt: now,
          sourceMsgIds: [],
          deliveryCount: 0,
        };
        dirty = true;
      }
    }
  }

  // 自动消除旧版全历史扫描留下的台账污染，并清理来源消息已全部撤回的未决项：
  // 1) 凡来源消息在 box 中均已撤回（withdrawnAt）的 unresolved 条目，立即转 resolved 不再泄漏；
  // 2) 凡缺少 origin='live-unread' 标记的遗留 unresolved 条目（如 11 月以来已读历史回执被误建账），
  //    若其关联消息在 box 中均无新未读，则降级为 historical-baseline（不删信、不改原件 readAt）。
  const withdrawnIdSet = new Set(
    (Array.isArray(box) ? box : [])
      .filter((m) => m && typeof m === 'object' && m.withdrawnAt && m.id)
      .map((m) => m.id)
  );
  const unreadIdSet = new Set(sorted.filter((m) => !m.readAt && !m.deliveredAt && m.id).map((m) => m.id));
  for (const entry of Object.values(ledger.entries)) {
    if (!entry || entry.state !== 'unresolved') continue;
    if (canonicalLine(entry.line) !== canonLine) continue;
    const srcIds = Array.isArray(entry.sourceMsgIds) ? entry.sourceMsgIds : [];
    const trackedIds = srcIds.length ? srcIds : (entry.latestMsgId ? [entry.latestMsgId] : []);
    if (trackedIds.length > 0 && trackedIds.every((id) => withdrawnIdSet.has(id))) {
      entry.state = 'resolved';
      entry.resolvedAt = now;
      entry.resolvedBy = 'withdrawn';
      entry.resolutionEvidence = 'source-message-withdrawn';
      entry.lastUpdatedAt = now;
      dirty = true;
      continue;
    }
    if (entry.origin === 'live-unread') continue;
    const hasLiveUnread = srcIds.some((id) => unreadIdSet.has(id)) || (entry.latestMsgId && unreadIdSet.has(entry.latestMsgId));
    if (!hasLiveUnread) {
      entry.state = 'historical-baseline';
      entry.demotedAt = now;
      entry.demoteReason = 'legacy-pre-rollout-history';
      entry.lastUpdatedAt = now;
      dirty = true;
    } else {
      entry.origin = 'live-unread';
      if (!entry.trackedSessionId && sessionId) entry.trackedSessionId = String(sessionId);
      entry.lastUpdatedAt = now;
      dirty = true;
    }
  }

  // 二次扫描：把所有对应已 resolved 台账且时间早于等于 resolvedAt 的失败消息加入 suppressedMsgIds
  for (const m of sorted) {
    if (!m.id || !failureMetaByMsgId.has(m.id)) continue;
    const c = failureMetaByMsgId.get(m.id);
    const entry = ledger.entries[ledgerKey(canonLine, c.taskKey)];
    if (entry && entry.state === 'resolved' && Number(entry.resolvedAt || 0) >= Number(m.at || 0)) {
      suppressedMsgIds.add(m.id);
    }
  }

  if (dirty && persist) {
    saveLedger(ledger, { env, inboxDir, ledgerPath });
  }

  const unresolved = Object.values(ledger.entries)
    .filter((e) => {
      if (!e || e.state !== 'unresolved' || e.origin !== 'live-unread') return false;
      if (canonicalLine(e.line) !== canonLine) return false;
      if (e.targetSessionId && sessionId && e.targetSessionId !== sessionId) return false;
      if (e.trackedSessionId && sessionId && e.trackedSessionId !== sessionId) return false;
      return true;
    })
    .sort((a, b) => Number(a.firstSeenAt || 0) - Number(b.firstSeenAt || 0));

  return { unresolved, suppressedMsgIds, failureMetaByMsgId, ledger };
}

/**
 * 纯只读历史失败对账：按父件（taskKey）汇总历史已读失败与后续解决记录，
 * 绝不写入实时台账、绝不删信、绝不批量标读。
 */
function auditHistoricalFailures({
  line,
  sessionId = '',
  box = [],
  now = Date.now(),
} = {}) {
  const canonLine = canonicalLine(line);
  const groups = new Map();
  const sorted = [...(Array.isArray(box) ? box : [])]
    .filter((m) => m && typeof m === 'object' && !m.withdrawnAt && (m.readAt || m.deliveredAt))
    .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));

  for (const m of sorted) {
    const c = classifyMessage(m, { line: canonLine, sessionId });
    if (c.blocked || !c.taskKey) continue;
    if (!c.isFailure && !c.isResolution) continue;
    const parentKey = c.taskKey;
    if (!groups.has(parentKey)) {
      groups.set(parentKey, {
        parentTaskKey: parentKey,
        line: canonLine,
        failureCount: 0,
        resolutionCount: 0,
        latestStatus: '',
        firstAt: Number(m.at || 0),
        lastAt: Number(m.at || 0),
        resolved: false,
        msgIds: [],
      });
    }
    const g = groups.get(parentKey);
    const at = Number(m.at || 0);
    if (at && (!g.firstAt || at < g.firstAt)) g.firstAt = at;
    if (at && at > g.lastAt) g.lastAt = at;
    if (m.id) g.msgIds.push(m.id);
    if (c.isFailure) {
      g.failureCount += 1;
      g.latestStatus = c.statusLabel;
      g.resolved = false;
    } else if (c.isResolution) {
      g.resolutionCount += 1;
      g.latestStatus = 'resolved';
      g.resolved = true;
    }
  }
  const parents = [...groups.values()].filter((g) => g.failureCount > 0);
  return {
    mode: 'read-only',
    line: canonLine,
    generatedAt: now,
    parentCount: parents.length,
    unresolvedHistoricalCount: parents.filter((p) => !p.resolved).length,
    resolvedHistoricalCount: parents.filter((p) => p.resolved).length,
    parents,
  };
}

/**
 * 显式登记「接手有据」，立即闭环并抑制该任务的陈旧失败提醒。
 */
function markTakenOver({
  line,
  taskKey,
  evidence,
  actor = 'main-session',
  now = Date.now(),
  env = process.env,
  inboxDir,
  ledgerPath,
} = {}) {
  const canonLine = canonicalLine(line);
  const key = ledgerKey(canonLine, taskKey);
  if (!key) return { ok: false, err: '缺少线名或任务键' };
  const ev = String(evidence || '').trim();
  if (!ev || DELIVERY_VERIFIED_ONLY_RE.test(ev)) {
    return { ok: false, err: '缺少确切接手凭证（delivery.json/inbox=verified 不算接手）' };
  }
  const ledger = loadLedger({ env, inboxDir, ledgerPath });
  const existing = ledger.entries[key];
  ledger.entries[key] = {
    ...(existing || {
      key,
      line: canonLine,
      taskKey: String(taskKey).trim().toLowerCase(),
      sourceMsgIds: [],
      deliveryCount: 0,
      lastFailureAt: 0,
    }),
    state: 'resolved',
    resolvedAt: now,
    resolvedBy: actor,
    resolutionEvidence: ev,
    lastUpdatedAt: now,
  };
  saveLedger(ledger, { env, inboxDir, ledgerPath });
  return { ok: true, key, entry: ledger.entries[key] };
}

function recordReminderShown({
  line,
  taskKeys = [],
  now = Date.now(),
  env = process.env,
  inboxDir,
  ledgerPath,
} = {}) {
  const canonLine = canonicalLine(line);
  if (!canonLine || !taskKeys.length) return;
  const ledger = loadLedger({ env, inboxDir, ledgerPath });
  let dirty = false;
  for (const tk of taskKeys) {
    const entry = ledger.entries[ledgerKey(canonLine, tk)];
    if (!entry || entry.state !== 'unresolved') continue;
    entry.remindedCount = Number(entry.remindedCount || 0) + 1;
    entry.lastRemindedAt = now;
    entry.lastRemindedLatestMsgId = entry.latestMsgId || '';
    entry.lastRemindedDeliveryCount = Number(entry.deliveryCount || 0);
    entry.lastUpdatedAt = now;
    dirty = true;
  }
  if (dirty) saveLedger(ledger, { env, inboxDir, ledgerPath });
}

function formatFailureAlertLine(entry) {
  const dedupSuffix = Number(entry.deliveryCount || 1) > 1 ? ` [重投去重×${entry.deliveryCount}]` : '';
  const reminderTag = Number(entry.remindedCount || 0) > 0 ? '[未决持续提醒]' : '[失败/未完成待接手]';
  const idPart = entry.latestMsgId ? ` (#${entry.latestMsgId})` : '';
  const deliveryNote = entry.deliveryVerifiedOnly ? ' [仅已送达/未接手]' : '';
  return `- ${reminderTag}${dedupSuffix}${deliveryNote} ${stamp(entry.lastFailureAt || entry.firstSeenAt)} 任务=${entry.taskKey} 状态=${entry.statusLabel} 接手=${entry.takeoverOwner}${idPart}:${entry.summary}`;
}

module.exports = {
  FAILURE_OUTCOMES,
  SUCCESS_OUTCOMES,
  canonicalLine,
  lineOf,
  isTrustedMachineSender,
  extractRoutingHeaderTarget,
  verifyTargetOwnership,
  isAuthorizedUrgent,
  extractTaskKey,
  extractTakeoverOwner,
  classifyMessage,
  isTrustedFailureNotice,
  resolveLedgerPath,
  loadLedger,
  saveLedger,
  syncBoxWithLedger,
  auditHistoricalFailures,
  markTakenOver,
  recordReminderShown,
  formatFailureAlertLine,
};
