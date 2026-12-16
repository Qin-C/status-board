#!/usr/bin/env node
/**
 * 否过只看叫醒入口的成功返回：实际读箱、会话进入和同号回执才是处理凭证。
 * 信箱 —— 不急的跨线消息不叫醒对方(负责人 10-20 拍,板卡 ask-4473e0a9「照建议改」)。
 * 原话:「沉睡的session被唤醒确实是一个很大的一个浪费……除非他真的有必要唤醒他」;
 *       急 = 「需要这个 Session 给你立刻的反馈」或「需要他立刻去做某件事情」;「考虑一下 token 效率」。
 * 11-10 负责人板上批(方案页 handoffs/2026-11-10-ask-deadline-plan.md,卡 ask-deadline):【要你做】必须写最晚什么时候要;
 *       现在 / 拿不准 ⇒ 仍直发;当天内 / 某一天 ⇒ 进信箱,到点还没读由看门(due)叫醒对方。
 * 规则正本 = rules/common/cross-session-messaging.md;本文件只是机制。
 *
 * 发:  node ~/.claude/scripts/inbox.js send --to "<对方标题或线名>" --tag 知会|回执|回执#a1b2 --text "结论 + 链接" [--fyi]
 *       【知会】里出现请你 / 要你 / 请核 / 讨论这类词会拒投(要对方做事 = 【要你做】);确实只是告知加 --fyi
 *       旧定时报告标签「定时对账」按【知会】校验和投递，成功后在 stderr 提醒发件方换标签。
 *      node ~/.claude/scripts/inbox.js send --to "<线名>" --tag 要你做#a1b2 --by today|MM-DD --text "要做什么 + 链接"
 *       12-16 负责人定规:要行动的直接唤醒/插进当前轮(1 档),普通知会/无人等回执只进信箱(3 档),不再默认排在忙会话末尾;旧 --level 2 按语义兼容(需行动/在等回执升 1 档直达,普通知会/普通回执静默 3 档)。
 *       today = 投递后 2 小时;MM-DD = 那天 09:00;默认 1 档直达(忙时直插当前轮,闲时立即叫醒;仅显式 --level 3 或自发自收才留箱待看门)。Codex 支持 --by now 直达 1 档;Claude 没 --by / --by now(未显式 --level 1) / 已过 ⇒ 拒收,改 SendMessage 直发
 *      node ~/.claude/scripts/inbox.js withdraw --to "<线名>" --id a1b2   作废一条对方还没读的【要你做】(中途变急、改直发时用)
 *      回执#编号(或正文第一行带【回执#编号】):落信箱后机器判收件线在不在等(板上有行写着 #编号 / 在等发件线 / 它 3 天内发过同号【要你做】),
 *       在等 ⇒ 1 档直达叫醒它一次(按派件去重:派件方+收件方+编号+派件 id 只叫一次;异号在等不再 10 分钟合并)。--wake 明知对方在等、强制叫一次;--no-wake 不叫。日志 ~/.status-board/inbox-receipt-wake.log
 *       自发自收的回执只进信箱、记跳过日志。自发自收的【要你做】到期未读照常叫醒。
 *      node ~/.claude/scripts/inbox.js receipt-dry --to "<收件线>" [--codes 9c41,d2e6]   只读回放:信箱里的真回执会不会叫醒、命中哪条(不送、不写)
 * 报警: node ~/.claude/scripts/inbox.js alert --to "<线名>" --key "<故障键>" --text "<详情>" [--recovered [--no-impact]] [--strict] [--dry-run] [--daily-fyi]
 *   --no-impact:只配 --recovered,探针自查类恢复、期间没影响 ⇒ 恢复知会写明「没有影响,不用处理」;不带 --recovered 时忽略。
 *       持续故障先投【知会】再叫醒,恢复只投【知会】。报警状态和每日叫醒次数记在信箱目录的 .alerts.json。
 * 看:  node ~/.claude/scripts/inbox.js list            各线未读数
 *      node ~/.claude/scripts/inbox.js read <线名> [--unread] [--peek] [--all] [--id <编号>] [--since <MM-DD|小时数h>]  默认未读+24h 最多20条(单条>2000字截断);--unread 仅本线可见有效未读(不受20条上限);--id 取全文;--all 整箱;--peek 不标已读
 *      node ~/.claude/scripts/inbox.js report [--since YYYY-MM-DD]   【要你做】试跑四个数(日志 ~/.status-board/inbox-deadline.log)
 * 对账: node ~/.claude/scripts/inbox.js reconcile-deadlines   单独核对到期未读、退信与会话凭证。\n * 看门: node ~/.claude/scripts/inbox.js due [--dry]   LaunchAgent com.status-board.inbox-deadline 每 10 分钟跑:到期未读的【要你做】⇒ 叫醒收件线
 *       (把它全部未读拼一条送进去);叫不醒 ⇒ 给发信线投【知会】并试着叫醒发信线。同一条只升级一次。叫醒走 board.py 的
 *       _wake_live_sessions / _wake_send(⛔ 别在这里另抄 socket 协议)。
 * 钩子(同一个文件,按 hook_event_name 分):
 *   UserPromptSubmit —— 这条线下次被叫醒(他说话 / 收到直发消息)时,把未读贴进去并标已读(【要你做】排最前);没有未读 ⇒ 零输出、零 token。
 *   Stop —— 自己发出的信挂满 24 小时没人读 ⇒ 提醒一次:改用 SendMessage 直发一条汇总(不让它沉底)。
 * 信箱按「线名」取键(标题去掉末尾版本号和括注):换棒后接班会话照样收到。存 ~/.status-board/inbox/<线名>.jsonl(不进 git)。
 * 否过什么、为什么(1117 回执叫醒):
 *   · 不做成所有回执都叫醒 —— 11-10 负责人定过不急的不叫醒(叫醒一次 = 对方整段上下文重读一轮),只叫「板上 / 发信记录里看得出在等」的。
 *   · 不靠回执方自觉判断「对方在不在等」—— 11-17 三条回执就是这么漏的:回执方照规矩走了信箱,发起方板上写着在等,却没人叫醒它。
 *   · 否过各看门脚本各写一份报警,心跳和事实巡检因此只投信、没叫醒。
 * 测试换路径:INBOX_DIR / INBOX_REGISTRY / INBOX_LOG / INBOX_SESS_DIR / INBOX_BOARD_DIR / INBOX_NOW(毫秒或 ISO)/ INBOX_WAKE_CMD(假叫醒命令)/
 *   INBOX_BOARDROWS_CMD(假板)/ INBOX_TRANSCRIPTS_DIR / INBOX_RECEIPT_STATE / INBOX_RECEIPT_LOG / INBOX_ALERT_STUB(假报警投递和叫醒)。
 */
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), net = require('net');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const lineRegistry = require('./line-registry');
const lineAlias = require('./line-alias');
const mailBoundary = require(process.env.INBOX_MAIL_BOUNDARY_MODULE || './mail-boundary');
const claudeColdWake = require(process.env.INBOX_CLAUDE_COLD_WAKE_MODULE || './claude-cold-wake');
const failNotice = require(process.env.INBOX_FAIL_NOTICE_MODULE || './fail-notice');
const wakeActionBridge = require(process.env.INBOX_WAKE_ACTION_BRIDGE_MODULE || './wake-action-bridge');
const {
  RECEIPT_TAG,
  RECEIPT_HEAD,
  extractHashCodes: hashIds,
  isReceiptTag,
  receiptIds,
  inboxReceiptIds,
  isValidPendingReceiptCode,
} = require('./receipt-parse');

const BOARD_HUMAN_REPLY_FROM = '状态板(机器:真人回复)';
const BOARD_REPLY_SUBMITTED_EVENT_RE = /(?:^|\/)(?:真人回复|修订|重新提交|已提交|急停\/打回(?:\((?:修订|重交)\))?)(?=$|\/)/;
const BOARD_REPLY_DRAFT_RE = /草稿|未提交|暂存|未交|\bdraft\b|\bunsent\b/i;

function parseBoardHumanReplyMeta({ from, explicitFrom, senderSid, tag, text } = {}) {
  if (senderSid) return { matched: false, reason: 'agent-session-sender' };
  if (from !== BOARD_HUMAN_REPLY_FROM || explicitFrom !== BOARD_HUMAN_REPLY_FROM) {
    return { matched: false, reason: 'sender-mismatch' };
  }
  if (tag !== '知会') return { matched: false, reason: 'tag-mismatch' };
  const firstLine = String(text || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
  if (!firstLine) return { matched: false, reason: 'empty-text' };
  const fields = {};
  for (const seg of firstLine.split(/[｜|]/)) {
    const trimmed = seg.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k && !(k in fields)) fields[k] = v;
  }
  if (fields.来源 !== BOARD_HUMAN_REPLY_FROM) return { matched: false, reason: 'body-source-mismatch' };
  if (!fields.板名 || !fields.事件 || !fields.卡号) return { matched: false, reason: 'missing-required-fields' };
  if (!/^\d+$/.test(fields.未处理数 || '') || Number(fields.未处理数) <= 0) {
    return { matched: false, reason: 'no-unhandled-replies' };
  }
  for (const flagKey of ['草稿', 'draft', 'unsent']) {
    if (/^(1|true|yes|是)$/i.test(fields[flagKey] || '')) return { matched: false, reason: 'draft-flag' };
  }
  if (BOARD_REPLY_DRAFT_RE.test(fields.事件) || BOARD_REPLY_DRAFT_RE.test(fields.卡号) ||
      BOARD_REPLY_DRAFT_RE.test(fields.状态 || '') || BOARD_REPLY_DRAFT_RE.test(fields.提交状态 || '')) {
    return { matched: false, reason: 'draft-marker' };
  }
  const evBase = fields.事件.replace(/\(合并\d+条\)$/, '').trim();
  if (!BOARD_REPLY_SUBMITTED_EVENT_RE.test(evBase)) return { matched: false, reason: 'event-not-submitted' };
  return {
    matched: true,
    boardName: fields.板名,
    event: fields.事件,
    cards: fields.卡号,
    unhandledCount: Number(fields.未处理数),
  };
}

function withBoxLock(line, fn) {
  return mailBoundary.withTargetLock(`box::${canonicalLine(line)}`, fn);
}

function updateBoxMessage(line, msgId, patch) {
  return withBoxLock(line, () => {
    const latest = readBox(line);
    const target = latest.find((x) => x.id === msgId);
    if (target) Object.assign(target, patch);
    writeBox(line, latest);
    return latest;
  });
}

function deleteCodexFallbackForSession(engine, sessionId, queuedSubmissionId) {
  if (engine !== 'codex' || !sessionId || !queuedSubmissionId) return { ok: false };
  try {
    const paths = lineRegistry.resolveCodexPaths();
    if (!paths.socketPath || !lineRegistry.isSocketPresent(paths.socketPath)) return { ok: false };
    return runCodexSteer({
      socketPath: paths.socketPath,
      remote: paths.remote,
      threadId: sessionId,
      op: 'queue-delete',
      queuedSubmissionId,
      timeoutMs: Math.min(WAKE_TIMEOUT_MS, 5000),
    });
  } catch (_) {
    return { ok: false };
  }
}

function buildCodexBoundaryOps(resolved, snap, line) {
  const paths = snap?.codexPaths || lineRegistry.resolveCodexPaths();
  const socketPath = resolved?.wake?.socketPath ?? paths.socketPath ?? '';
  const remote = resolved?.wake?.remote || paths.remote;
  const bin = process.env.INBOX_CODEX_CMD || resolved?.wake?.codexBin || paths.codexBin || findCodexBin();
  const sid = resolved?.sessionId || '';
  const qTimeout = Math.min(WAKE_TIMEOUT_MS, 5000);
  if (!sid) return null;
  const socketOk = lineRegistry.isSocketPresent(socketPath);
  const spawnEnv = paths.homeDir ? { ...process.env, CODEX_HOME: paths.homeDir } : process.env;
  return {
    list: () => (socketOk ? runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout }) : { ok: false, items: [] }),
    update: (queuedSubmissionId, text, moveToFront) => (socketOk
      ? runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-update', queuedSubmissionId, text, moveToFront: Boolean(moveToFront), timeoutMs: qTimeout })
      : { ok: false, err: 'daemon offline' }),
    delete: (queuedSubmissionId) => (socketOk
      ? runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-delete', queuedSubmissionId, timeoutMs: qTimeout })
      : { ok: false, err: 'daemon offline' }),
    enqueue: (text) => {
      const args = ['queue', '--thread', sid, '--message', text];
      if (remote && socketOk) args.push('--remote', remote);
      const p = cp.spawnSync(bin, args, { encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL', env: spawnEnv });
      if (p.status !== 0) return { ok: false, err: detail(p.stderr || p.stdout || p.error) };
      if (!socketOk) return { ok: true, queueItemId: null };
      const lr = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
      const own = lr.ok && Array.isArray(lr.items)
        ? [...lr.items].reverse().find((it) => isOwnCodexQueueItem(it, line, sid) || mailBoundary.isOwnFallbackQueueItem(it, line, 'codex', sid))
        : null;
      return { ok: true, queueItemId: own?.id || null };
    },
  };
}
const HOME = os.homedir();
const DIR = process.env.INBOX_DIR || path.join(HOME, '.status-board', 'inbox');
const REG = process.env.INBOX_REGISTRY || path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
const LOG = process.env.INBOX_LOG || path.join(HOME, '.status-board', 'inbox-deadline.log');
const SEND_LOG = process.env.INBOX_SEND_LOG || (process.env.INBOX_DIR ? path.join(DIR, '.send.log') : path.join(HOME, '.status-board', 'inbox-send.log'));
const SESS = process.env.INBOX_SESS_DIR || path.join(HOME, '.claude', 'sessions');
const BOARD_DIR = process.env.INBOX_BOARD_DIR || __dirname;
// 依据: 1 分钟固定等于 60000 毫秒(标准时间单位换算)
const MINUTE_MS = 60e3;
// 依据: 2026-12-14 OpenAI Prompt Caching 文档(https://developers.openai.com/api/docs/guides/prompt-caching) + 本机 gpt-6.3-astra 实测(29.8m 命中 95.2%, 34.7m 0%): GPT-6 系列 prompt_cache_options.ttl 默认保证 30 分钟(命中续期, ChatGPT 登录享 95% 额度折扣; 旧 prompt_cache_retention="24h" 不适用于 GPT-5.6+/gpt-6.3-astra)。可用 INBOX_CODEX_CACHE_TTL_MS 覆盖。
const DEFAULT_CODEX_CACHE_TTL_MS = 30 * MINUTE_MS;
// 依据: 2026-12-14 Claude Code Prompt Caching 文档(https://code.claude.com/docs/en/prompt-caching) + ~/.claude/settings.json(subagentPromptCacheTtl="1h") + 本机 60 个转录实测(ephemeral_1h 104401:0, 30–59m 命中 214/214=100%, 60.5m 起断崖失效): 订阅额度内提示缓存 1 小时(命中续期)。可用 INBOX_CLAUDE_CACHE_TTL_MS 覆盖。
const DEFAULT_CLAUDE_CACHE_TTL_MS = 60 * MINUTE_MS;
const ALERT_LINE = 'AI Harness';
const ALERT_DIR = path.join(DIR, '.integrity');
const ALERT_STATE = path.join(DIR, '.alerts.json');
// 依据: 持续故障的详情有变化时，普通报警仍至少间隔 24 小时。
const ALERT_UPDATE_MS = 24 * 3600e3;
// 依据: 2026-12-11 任务书定持续故障满 12 小时未恢复必叫醒一次，之后每 12 小时最多再叫一次。
const ALERT_ESCALATE_MS = 12 * 3600e3;
// 依据: 退出码约定,3 = --strict 下同键被合并没投成(与 1 出错、2 用法错区分)
const ALERT_MERGED_EXIT = 3;
const ALERT_MERGED_24H = '同键 24 小时内已投过,被合并';
const ALERT_MERGED_SAME_BODY = '这段故障已投过同一正文,被合并';
const ALERT_CAP_NOTE = '\n今日叫醒已满,未叫醒';
// 依据: 11-14 分发规则,每条线每天最多由机器叫醒三次。
const ALERT_DAILY_WAKES = 3;
// 依据:未定,12-03 大扫除登记待负责人定
const ALERT_TIMEOUT_MS = 20000;
// 依据: 等待另一轮投递和叫醒释放锁,并为本轮两个子命令留足时间。
const ALERT_LOCKED_TIMEOUT_MS = 4 * ALERT_TIMEOUT_MS;
// 依据:未定,12-03 大扫除登记待负责人定
const WAKE_TIMEOUT_MS = 15000;
// 依据: Codex 本机 app-server thread/queue/* RPC 通常 <50ms；设 2 秒超时避免老版本/不回包 mock 阻塞投递，可用 INBOX_CODEX_QUEUE_RPC_TIMEOUT_MS 覆盖。
const DEFAULT_CODEX_QUEUE_RPC_TIMEOUT_MS = 2000;
// 依据:未定,12-03 大扫除登记待负责人定
const BOARD_TIMEOUT_MS = 20000;
// 依据:未定,12-03 大扫除登记待负责人定
const ERROR_DETAIL_CAP = 200;
// 依据:未定,12-03 大扫除登记待负责人定
const REPLAY_CAP = 10;
// 依据:未定,12-03 大扫除登记待负责人定
const NEAR_TITLE_PREFIX = 4;
// 依据:未定,12-03 大扫除登记待负责人定
const NEAR_TITLE_CAP = 5;
// 依据:未定,12-03 大扫除登记待负责人定
const BOUNCE_PREVIEW_CAP = 200;
// 依据:未定,12-03 大扫除登记待负责人定
const SESSION_ID_PREVIEW = 8;
// 未验证: 2bd6ada定义3天未读提醒但未说明为何3天,无处理时延分布;11-03按信箱未读年龄与催办有效性复盘。
const STALE_MS = 24 * 3600e3;   // 负责人 11-04 板上拍(复盘 limits.md:挂过 3 天的 25 封里 18 封再没人读;24 小时后才读的只有 12/474)
// 未验证: 依据信箱 7 天 P90 读到间隔 69 分钟,试一周后调。
const TODAY_MS = 2 * 3600e3;
// 依据: 方案页「那天早上 9 点还没读,机器叫醒」。
const DAY_HOUR = 9;
// 依据: MM-DD 比今天早超过半年 ⇒ 当作明年(12 月写 01-05);半年内的过去日期 = 写错了,拒收。
const ROLL_MS = 183 * 86400e3;
// 依据:1500 字为展示预算,未展示的信保留未读并提示 read 全文。
const HOOK_CAP = 1500;
// 依据:300 字仅为预览长度,正文截断时不标已读。
const ITEM_CAP = 300;
// 依据: 2026-12-11 任务书定【知会】【回执】首句截断默认 90 字(可用 INBOX_FYI_MAX_CHARS 覆盖)，减少 UserPromptSubmit 注入体积
const DEFAULT_FYI_MAX_CHARS = 90;
// 依据: 2026-12-13 任务书定试点分支 pilotInbox()【知会】【回执】首行截断上限 80 字
const PILOT_FYI_MAX_CHARS = 80;
// 依据: 同一轮多条机器回执合并为一行时，总摘要上限 90 字(与单条默认上限对齐)、最多 3 条、单条取前 28 字
const MERGED_RECEIPT_CAP = 90;
const MERGED_ITEM_CAP = 28; // 依据: 合并行里单条取前 28 字,3 条约占满 MERGED_RECEIPT_CAP 90 字
const MERGED_MACHINE_MAX_ITEMS = 3; // 依据: 2026-12-13 任务书定机器回执合并行最多带 3 条首行
// 依据: 2026-12-13 任务书定 read 默认只打印未读 + 最近 24 小时内的信(含刚被钩子标已读的)
const READ_WINDOW_MS = 24 * 3600e3;
// 依据: 2026-12-13 任务书定 read 默认最多打印 20 条，避免整箱倒出撑爆上下文
const READ_MAX_ITEMS = 20;
// 依据: 2026-12-13 任务书定 read 默认单条正文超 2000 字截断并提示 --id 取全文
const READ_BODY_CAP = 2000;
// 依据: 2026-12-13 任务书定钩子「没贴全」提示最多列 3 个被截条目的 --id
const TRUNCATED_HINT_MAX_IDS = 3;
// 依据: 12-02 wakebudget 实测知会通常不到 2 秒，模拟慢读时涨到 18 秒。
const SEND_SLOW_MS = 2000;
const TAG_OK = /^(?:知会|要你做#[0-9a-f]{4})$/i;   // 回执 / 要你做带 4 位编号(peer-ask-receipt.js 按号配对)
const ASK_TAG = /^要你做#([0-9a-f]{4})$/i;
const URGENT_TAG = /^急(?:#[0-9a-f]{4})?$/i;
const URGENT_TEXT_HEAD = /^\s*【急(?:[^】\r\n]*)】/;
const DIRECT = '写不出最晚什么时候要 / 拿不准 / 现在就要 ⇒ 用 SendMessage 直发,第一行标【要你做#编号】。';

const now = () => { const v = process.env.INBOX_NOW; if (!v) return Date.now(); return /^\d+$/.test(v) ? Number(v) : new Date(v).getTime(); };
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
const canonicalLine = (titleOrLine) => lineAlias.canonicalizeLine(titleOrLine);
const fileOf = (line) => path.join(DIR, `${canonicalLine(line).replace(/[\/\\:]/g, '_')}.jsonl`);
const stamp = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const isAsk = (m) => !!m.ask;
const unreadOf = (box) => box.filter((m) => !m.readAt);
// 要你做排最前(期限早的在前),其余保持投递顺序
const ordered = (list) => [...list.filter(isAsk).sort((a, b) => a.by - b.by), ...list.filter((m) => !isAsk(m))];
// ⭐ 下游钩子按这一行匹配,格式别改(11-10 brief 第 2 条原样)
// 12-08 状态板线:机器发信人(名字里带「(机器」,如「状态板(机器:到点该追)」)不读回执 ⇒ 不追加「做完回执带 #编号」。
//   peer-ask-receipt.js 用同一个判法不计未回执。
const MACHINE_FROM = /[（(]机器/;
const isMachineFrom = (from) => MACHINE_FROM.test(String(from || ''));
const isUrgent = (m) => /^急/.test(String(m.tag || ''));
const isUrgentText = (text) => URGENT_TEXT_HEAD.test(String(text || ''));
const isUrgentMessage = (m, ctx = {}) => Boolean(m && failNotice.isAuthorizedUrgent(m.deliveryLevel === 1 ? { ...m, deliveryLevel: 2 } : m, ctx));
const shouldSteerMessage = (tag, text, steerFlag = false) => Boolean(steerFlag || URGENT_TAG.test(String(tag || '')) || isUrgentText(text));
const MACHINE_NOTICE_FROM = /机器|codex-run|gemini-app-run|持续故障看门/i;
const isMachineNotice = (m, ctx = {}) => !isAsk(m) && !isUrgent(m) && MACHINE_NOTICE_FROM.test(String(m.from || '')) && !failNotice.isTrustedFailureNotice(m, ctx);
function fyiMaxChars(fallback = DEFAULT_FYI_MAX_CHARS) {
  const raw = process.env.INBOX_FYI_MAX_CHARS;
  if (raw != null && /^\d+$/.test(String(raw).trim())) {
    const n = Number(String(raw).trim());
    if (n > 0) return n;
  }
  return fallback;
}
function firstSentence(text, maxChars) {
  const raw = String(text || '').trim();
  if (!raw) return { summary: '', truncated: false };
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstLine = lines[0] || '';
  // 依据: 线名长度通常不超过 30 字，去掉与行头标签/收件线重复的前缀(如「【知会】发给 XX:」)，把预算留给实际结论
  const stripped = firstLine.replace(/^(?:【(?:知会|回执[^】]*)】\s*)?(?:发给\s*[^:：\n]{1,30}[:：]\s*)?/, '').trim() || firstLine;
  const m = stripped.match(/^[\s\S]*?(?:[。！？；;]|[.!?](?=\s|$))/);
  const sent = (m ? m[0] : stripped).trim();
  const hadMore = lines.length > 1 || sent.length < stripped.length;
  if (sent.length > maxChars) return { summary: sent.slice(0, maxChars) + '…', truncated: true };
  return { summary: sent + (hadMore ? '…' : ''), truncated: hadMore };
}
const rowOf = (m, body) => isAsk(m)
  ? `- [要你做#${m.ask}] ${stamp(m.at)} 来自 ${m.from}(最晚 ${stamp(m.by)} 前要${isMachineFrom(m.from) ? '' : `;做完回执带 #${m.ask}`}):${body}`
  : `- [${m.tag}] ${stamp(m.at)} 来自 ${m.from}:${body}`;

const alertChanges = new Map();
const dryRun = process.argv[2] === 'receipt-dry' || (process.argv[2] === 'due' && process.argv.includes('--dry'));
const detail = (e) => String(e?.message || e).slice(0, ERROR_DETAIL_CAP);
const digest = (data) => createHash('sha256').update(data).digest('hex');
function incident(key, problem, { label = key, dailyFyi = false } = {}) {
  if (dryRun || process.env.INBOX_ALERT_CHILD || (!problem && alertChanges.get(key)?.problem)) return;
  alertChanges.set(key, { problem, label, dailyFyi });
}

function writeAtomic(file, content) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

function alertCommand(args, id) {
  const stub = process.env.INBOX_ALERT_STUB;
  return cp.spawnSync(process.execPath, [stub || __filename, ...args], {
    encoding: 'utf8',
    timeout: ALERT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: '',
      CLAUDE_SESSION_ID: '',
      CODEX_THREAD_ID: '',
      INBOX_ALERT_CHILD: id,
    },
  });
}

const alertPrefix = (line) => `【知会】发给 ${line}:`;
function deliverAlert(line, text, id) {
  const result = alertCommand(['send', '--to', line, '--tag', '知会', '--fyi',
    '--from', '持续故障看门(机器)', '--text', alertPrefix(line) + text], id);
  if (result.status === 0 && result.stdout?.split('\n').includes(`INBOX_ALERT_DELIVERED ${id}`)) {
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  throw new Error(`信箱报警未投递: ${line} (${detail(result.error || result.stderr || '无入箱凭证')})`);
}

function wakeForAlert(line, key, id) {
  const result = alertCommand(['wake', '--to', line, '--text',
    `【知会】发给 ${line}:${key} 持续故障，详情已投信箱。`], id);
  try {
    if (result.status === 0 && JSON.parse(result.stdout).status === 'sent') return;
  } catch { /* 没有可用的叫醒凭证。 */ }
  console.error(`信箱报警已入箱，未叫醒: ${key} (${detail(result.error || result.stderr || result.stdout)})`);
}

function loadAlerts() {
  try {
    const state = JSON.parse(fs.readFileSync(ALERT_STATE, 'utf8'));
    return { ...state, incidents: new Map(Object.entries(state.incidents)) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { incidents: new Map(), wakes: {} };
  }
}

function saveAlerts(state) {
  writeAtomic(ALERT_STATE, JSON.stringify({ ...state, incidents: Object.fromEntries(state.incidents) }));
}

function alertDay(t) {
  const day = new Date(t);
  return `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
}

const alertKey = (line, key) => JSON.stringify([line, key]);
function activeAlert(state, line, key) {
  const legacy = state.incidents.get(key);
  const current = state.incidents.get(alertKey(line, key)) || (legacy?.line === line ? legacy : undefined);
  return current?.resolved ? undefined : current;
}

function previousAlertBody(line, id) {
  // 用旧状态中记录的投递 ID 找原文。只读信箱，沿用已有的报警状态。
  try {
    for (const row of fs.readFileSync(fileOf(line), 'utf8').split('\n')) {
      if (!row.includes(id)) continue;
      const message = JSON.parse(row);
      if (message.id === id && message.from === '持续故障看门(机器)' && message.text?.startsWith(alertPrefix(line))) {
        const text = message.text.slice(alertPrefix(line).length);
        return digest(text.endsWith(ALERT_CAP_NOTE) ? text.slice(0, -ALERT_CAP_NOTE.length) : text);
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

// 同收件线、同故障键的一段故障内，同一正文只投一次；恢复清掉本段记录。
// 否过在 send 按正文去重：普通信箱投递没有故障起止，恢复后的同文告警也会被吞。
function skipSendAlert(incident, body, recovered, dailyFyi, t) {
  if (recovered) return incident ? undefined : '无进行中的故障';
  if (incident?.pending || incident?.reportedAt == null) return;
  if (dailyFyi && alertDay(incident.reportedAt) === alertDay(t)) return ALERT_MERGED_24H;
  if (t - incident.reportedAt < ALERT_UPDATE_MS &&
      (!dailyFyi || incident.bodies?.includes(body))) return ALERT_MERGED_24H;
  if (incident.bodies?.includes(body)) return ALERT_MERGED_SAME_BODY;
}

function wakeEscalationReason(incident, dailyFyi, t) {
  if (dailyFyi || !incident || incident.pending || incident.reportedAt == null) return null;
  const day = alertDay(t);
  if (incident.wakeCappedDay) {
    return incident.wakeCappedDay !== day ? 'next-day-retry' : null;
  }
  const baseAt = incident.lastWakeAt ?? incident.firstAt ?? incident.reportedAt;
  return t - baseAt >= ALERT_ESCALATE_MS ? 'escalate-12h' : null;
}

function skipAlert(incident, body, recovered, dailyFyi, t) {
  const sendSkip = skipSendAlert(incident, body, recovered, dailyFyi, t);
  if (recovered || !sendSkip) return sendSkip;
  if (wakeEscalationReason(incident, dailyFyi, t)) return undefined;
  return sendSkip;
}

function applyAlert(line, key, text, recovered, dry, dailyFyi, noImpact = false) {
  const state = loadAlerts();
  const scopedKey = alertKey(line, key);
  const incident = activeAlert(state, line, key);
  const t = now(), day = alertDay(t);
  const body = digest(text);
  const forgetLegacy = () => {
    if (state.incidents.get(key)?.line === line) state.incidents.delete(key);
  };
  if (!recovered && incident?.reportedAt != null && !incident.bodies) {
    const previousBody = previousAlertBody(line, incident.id);
    incident.bodies = previousBody ? [previousBody] : [];
    if (!dry) saveAlerts(state);
  }
  const sendSkip = skipSendAlert(incident, body, recovered, dailyFyi, t);
  const wakeReason = recovered ? null : wakeEscalationReason(incident, dailyFyi, t);
  if (sendSkip && !wakeReason) return sendSkip;
  if (recovered) {
    if (!dry) {
      // 12-08 状态板线:探针自查类恢复、期间没影响到人或别的线 ⇒ --no-impact,正文标「没有影响」,板那边据此不进小修卡。
      deliverAlert(line, `${noImpact ? '故障已恢复,期间没有影响,不用处理。' : '故障已恢复。'}\n${text}`, incident.id + '-recovered');
      forgetLegacy();
      state.incidents.delete(scopedKey);
      saveAlerts(state);
    }
    return '投恢复知会';
  }
  const wakes = new Map(Object.entries(state.day === day ? state.wakes : {}));
  // 依据: 当日叫醒次数缺省为 0
  const count = wakes.get(line) || 0;
  const capped = count >= ALERT_DAILY_WAKES;
  const capNote = ALERT_CAP_NOTE.trimStart();

  // 仅需持续故障满 12 小时升级叫醒或次日补叫（不重复投同正文知会）
  if (sendSkip && wakeReason) {
    if (dry) {
      if (capped) return `${capNote}（待次日补叫）`;
      return wakeReason === 'next-day-retry' ? '次日补叫醒' : '持续故障满 12 小时升级叫醒';
    }
    if (sendSkip === ALERT_MERGED_SAME_BODY) process.stderr.write(sendSkip + '\n');
    const firstAt = incident.firstAt ?? incident.reportedAt;
    forgetLegacy();
    if (capped) {
      state.incidents.set(scopedKey, { ...incident, line, firstAt, wakeCappedAt: t, wakeCappedDay: day });
      state.day = day;
      state.wakes = Object.fromEntries(wakes);
      saveAlerts(state);
      log('alert-wake-capped', {}, line, { key, count, limit: ALERT_DAILY_WAKES, day, reason: wakeReason });
      return `${capNote}（待次日补叫）`;
    }
    wakes.set(line, count + 1);
    const updated = { ...incident, line, firstAt, lastWakeAt: t };
    delete updated.wakeCappedAt;
    delete updated.wakeCappedDay;
    state.incidents.set(scopedKey, updated);
    state.day = day;
    state.wakes = Object.fromEntries(wakes);
    saveAlerts(state);
    wakeForAlert(line, key, incident.id);
    log('alert-wake-escalated', {}, line, { key, reason: wakeReason, elapsedHours: Math.round((t - firstAt) / 3600e3) });
    return wakeReason === 'next-day-retry' ? '次日补叫已尝试叫醒' : '持续故障满 12 小时已尝试叫醒';
  }

  const shouldWake = !dailyFyi && (!incident || incident.lastWakeAt == null || Boolean(wakeReason));
  if (dry && (!shouldWake || dailyFyi)) return '投知会';
  if (dry) return capped ? `投知会，${capNote}` : '投知会并叫醒';

  // 入箱凭证重用同一个 ID,以便进程中断后重试时不会重复入箱。
  const id = incident?.pending || randomUUID();
  const pendingText = incident?.pendingText ?? text;
  const firstAt = incident?.firstAt ?? incident?.reportedAt ?? t;
  forgetLegacy();
  state.incidents.set(scopedKey, { ...incident, line, id, firstAt, pending: id, pendingText });
  saveAlerts(state);
  deliverAlert(line, shouldWake && capped ? pendingText + ALERT_CAP_NOTE : pendingText, id);
  const nextIncident = {
    line, id, firstAt, reportedAt: t,
    ...(incident?.lastWakeAt != null ? { lastWakeAt: incident.lastWakeAt } : {}),
    bodies: [...(incident?.bodies || []), digest(pendingText)],
  };
  if (!shouldWake) {
    if (incident?.wakeCappedDay) {
      nextIncident.wakeCappedAt = incident.wakeCappedAt;
      nextIncident.wakeCappedDay = incident.wakeCappedDay;
    }
    state.incidents.set(scopedKey, nextIncident);
    saveAlerts(state);
    return '已投知会';
  }
  // 在叫醒前记账。即使进程中断或叫醒结果不明,同一次也不再叫。
  if (capped) {
    nextIncident.wakeCappedAt = t;
    nextIncident.wakeCappedDay = day;
  } else {
    wakes.set(line, count + 1);
    nextIncident.lastWakeAt = t;
  }
  state.incidents.set(scopedKey, nextIncident);
  state.day = day;
  state.wakes = Object.fromEntries(wakes);
  saveAlerts(state);
  if (capped) {
    log('alert-wake-capped', {}, line, { key, count, limit: ALERT_DAILY_WAKES, day, reason: incident ? (wakeReason || 'update') : 'initial' });
    return `已投知会，${capNote}`;
  }
  wakeForAlert(line, key, id);
  if (wakeReason) log('alert-wake-escalated', {}, line, { key, reason: wakeReason, elapsedHours: Math.round((t - firstAt) / 3600e3) });
  return '已投知会并尝试叫醒';
}

// flock 随进程退出自动释放。持锁进程 exec 到 Node,让读、去重、投递和记账串行。
const ALERT_LOCK_PY = `
import fcntl, os, sys
file, node, *args = sys.argv[1:]
fd = os.open(file, os.O_CREAT | os.O_RDWR, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
os.set_inheritable(fd, True)
os.environ['INBOX_ALERT_LOCK_FD'] = str(fd)
os.execv(node, [node, *args])
`;

function runAlert(args) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const result = cp.spawnSync('python3', ['-c', ALERT_LOCK_PY, ALERT_STATE + '.lock',
    process.execPath, __filename, 'alert', ...args], {
    encoding: 'utf8', timeout: ALERT_LOCKED_TIMEOUT_MS, killSignal: 'SIGKILL',
  });
  if (result.stderr) process.stderr.write(result.stderr);
  const merged = result.status === ALERT_MERGED_EXIT;
  if (result.status !== 0 && !merged) throw new Error(detail(result.error || result.stderr || `alert 退出码 ${result.status}`));
  return { message: result.stdout.trim(), merged };
}

function alert() {
  const args = process.argv.slice(3);
  let invalid = false;
  const options = new Map();
  while (args.length) {
    const flag = args.shift();
    if (['--recovered', '--dry-run', '--daily-fyi', '--no-impact', '--strict'].includes(flag)) options.set(flag, true);
    else if (['--to', '--key', '--text'].includes(flag) && args.length) options.set(flag, args.shift());
    else { invalid = true; break; }
  }
  const line = canonicalLine(options.get('--to')), key = options.get('--key')?.trim(), text = options.get('--text');
  if (!line || !key || !text?.trim() || invalid) {
    console.error('用法:inbox.js alert --to <线> --key <故障键> --text <详情> [--recovered [--no-impact]] [--strict] [--dry-run]');
    process.exitCode = 2;
    return;
  }
  const recovered = options.has('--recovered'), dry = options.has('--dry-run');
  const dailyFyi = options.has('--daily-fyi');
  if (dry || process.env.INBOX_ALERT_LOCK_FD) {
    const result = applyAlert(line, key, text, recovered, dry, dailyFyi, recovered && options.has('--no-impact'));
    console.log(dry ? `试跑: ${result}` : result);
    // 用内部退出码把持锁期间判出的合并传给外层，外层再按 --strict 决定退出码。
    if (!dry && (result === ALERT_MERGED_24H || result === ALERT_MERGED_SAME_BODY)) process.exitCode = ALERT_MERGED_EXIT;
  } else {
    // 原子快照已能判定的空操作可以直接返回,变更交给持锁进程再次核实。
    const incident = activeAlert(loadAlerts(), line, key);
    const skip = skipAlert(incident, digest(text), recovered, dailyFyi, now());
    const result = skip ? { message: skip, merged: !recovered } : runAlert(process.argv.slice(3));
    if (result.merged) {
      console.error(result.message);
      if (options.has('--strict')) process.exitCode = ALERT_MERGED_EXIT;
    } else {
      console.log(result.message);
    }
  }
}

// 写完箱后才投报警,避免报警子进程追加的信被当前进程的旧快照覆盖。
function flushAlerts() {
  if (!alertChanges.size) return;
  try {
    const state = loadAlerts();
    for (const [key, { problem, label, dailyFyi }] of alertChanges) {
      const faultKey = `inbox:${key}`;
      const previous = activeAlert(state, ALERT_LINE, faultKey);
      if (skipAlert(previous, digest(problem || ''), !problem, dailyFyi, now())) continue;
      try {
        runAlert(['--to', ALERT_LINE, '--key', faultKey, '--text', problem || `${label} 已恢复。`,
          ...(problem ? [] : ['--recovered']), ...(dailyFyi ? ['--daily-fyi'] : [])]);
      } catch (e) {
        console.error(`信箱报警未完成: ${faultKey} (${detail(e)})`);
      }
    }
  } catch (e) {
    console.error(`信箱报警状态读取失败: ${detail(e)}`);
  }
}
process.on('exit', flushAlerts);

class InboxReadError extends Error {}
class InboxWriteError extends Error {}

function boxProblem(line, e, { bytes, writing = false } = {}) {
  const file = fileOf(line);
  let message = `${file} ${detail(e)}`;
  if (bytes && !dryRun && !process.env.INBOX_ALERT_CHILD) {
    const backup = path.join(ALERT_DIR, `${digest(file)}-${digest(bytes)}.jsonl.bad`);
    try {
      fs.mkdirSync(ALERT_DIR, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(backup)) writeAtomic(backup, bytes);
      message += `，原文件含坏行备份在 ${backup}`;
    } catch (backupError) {
      message += `，备份失败: ${detail(backupError)}`;
    }
  }
  incident(`${writing ? 'box-write' : 'box'}:${line}`, `拒绝写回信箱: ${message}`, {
    label: `${line} 信箱${writing ? '写入' : '读写'}`,
  });
  return writing ? new InboxWriteError(message, { cause: e }) : new InboxReadError(message, { cause: e });
}

function boxFiles() {
  try {
    const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.jsonl'));
    incident('box-dir', null, { label: '信箱目录读取' });
    return files;
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    incident('box-dir', `无法读取信箱目录 ${DIR}: ${detail(e)}`, { label: '信箱目录读取' });
    throw new InboxReadError(detail(e), { cause: e });
  }
}

function registrySnap(opts = {}) {
  return lineRegistry.loadRegistry({ claudeDir: REG, claudeSessDir: SESS, includeLiveStatus: false, ...opts });
}
function sessions() {
  return registrySnap().allRaw;
}
// 切过账号的机器上同一会话有多份副本 ⇒ 取未归档 + 最新那份(rules/common/cross-session-messaging.md「怎么发」第 3 条 + history §10-24)
function myTitle(cli, registry = null) {
  if (!cli) return '';
  const list = Array.isArray(registry) ? registry : (registry?.allRaw || sessions());
  const mine = list.filter((s) => s.cli === cli || s.id === cli).sort((x, y) => (Number(x.archived) - Number(y.archived)) || (y.at - x.at));
  return mine[0]?.title || '';
}
// 线名 → 未归档 Claude 会话的 cliSessionId,最新的在前(同一线可能同时开着旧棒和新棒;叫醒时取第一条活着的)
function clisOf(line, registry = null) {
  const canon = canonicalLine(line);
  const list = Array.isArray(registry) ? registry : (registry?.allRaw || sessions());
  return [...new Set(list.filter((s) => (s.engine || 'claude') === 'claude' && !s.archived && s.cli && canonicalLine(s.title) === canon).sort((x, y) => y.at - x.at).map((s) => s.cli))];
}
function readBox(line) {
  let bytes;
  try { bytes = fs.readFileSync(fileOf(line)); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw boxProblem(line, e);
  }
  let items;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    items = raw.split('\n').flatMap((row, i) => {
      if (!row) return [];
      try {
        const m = JSON.parse(row);
        if (!m || Array.isArray(m) || typeof m !== 'object' || typeof m.text !== 'string') throw new Error('不是有效的信件对象');
        return [m];
      } catch (e) { throw new Error(`第 ${i + 1} 行损坏: ${detail(e)}`); }
    });
  } catch (e) { throw boxProblem(line, e, { bytes }); }
  if (!alertChanges.get(`box:${line}`)?.problem) {
    incident(`box:${line}`, null, { label: `${line} 信箱读写` });
  }
  return items;
}
function writeBox(line, items) {
  readBox(line);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    writeAtomic(fileOf(line), items.map((m) => JSON.stringify(m)).join('\n') + (items.length ? '\n' : ''));
    incident(`box-write:${line}`, null, { label: `${line} 信箱写入` });
  } catch (e) { throw boxProblem(line, e, { writing: true }); }
}
function cacheTtlMs(engine) {
  const isCodex = engine === 'codex';
  const raw = isCodex ? process.env.INBOX_CODEX_CACHE_TTL_MS : process.env.INBOX_CLAUDE_CACHE_TTL_MS;
  if (raw != null && /^\d+$/.test(String(raw).trim())) return Number(String(raw).trim());
  return isCodex ? DEFAULT_CODEX_CACHE_TTL_MS : DEFAULT_CLAUDE_CACHE_TTL_MS;
}
function isRealUnixSocket(socketPath) {
  if (!socketPath) return false;
  try { return fs.statSync(socketPath).isSocket(); } catch { return false; }
}
function hasCodexWriterLock(resolved, codexPaths) {
  const sid = resolved?.sessionId;
  if (!sid) return false;
  const paths = codexPaths || lineRegistry.resolveCodexPaths();
  const socketPath = resolved.wake?.socketPath ?? paths.socketPath ?? '';
  const codexHome = paths.codexHome || (socketPath ? path.dirname(path.dirname(socketPath)) : '');
  if (!codexHome) return false;
  const locksDir = path.join(codexHome, 'thread-writer-locks');
  return fs.existsSync(path.join(locksDir, sid)) || fs.existsSync(path.join(locksDir, `${sid}.lock`));
}
function sendAuditLog(rec) {
  try {
    fs.mkdirSync(path.dirname(SEND_LOG), { recursive: true });
    fs.appendFileSync(SEND_LOG, JSON.stringify({ ts: now(), at: stamp(now()), ...rec }) + '\n');
  } catch { /* 投递档位日志失败不阻断信件落盘 */ }
}
function log(event, m, to, extra) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, JSON.stringify({ ts: now(), event, id: m.ask, from: m.from, to, by: m.by, ...extra }) + '\n');
    incident('deadline-log', null, { label: '信箱到期日志写入' });
  } catch (e) {
    incident('deadline-log', `信箱到期日志写入失败: ${detail(e)}`, { label: '信箱到期日志写入' });
  }
}
// 标已读;【要你做】记 read 日志(读到时刻 − 期限,分钟;正数 = 晚了)
function markRead(line, list, t, via) {
  for (const m of list) {
    m.readAt = t;
    if (isAsk(m)) log('read', m, line, { readAt: t, lateMin: Math.round((t - m.by) / MINUTE_MS), via });
  }
}
function arg(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }

// 期限:today ⇒ +2 小时;MM-DD ⇒ 那天 09:00 本地;其余 / 已过 ⇒ 返回 { err }
function deadline(by, t) {
  if (!by) return { err: `⛔ 【要你做】进信箱必须带 --by today|MM-DD(最晚什么时候要)。${DIRECT}` };
  if (/^(now|现在|拿不准)$/i.test(by)) return { err: `⛔ --by ${by}:现在就要 / 拿不准的不进信箱。${DIRECT}` };
  if (/^today$/i.test(by)) return { by: t + TODAY_MS };
  const m = String(by).match(/^(\d{2})-(\d{2})$/);
  if (!m) return { err: `⛔ --by 只认 today 或 MM-DD(如 11-12),收到「${by}」。${DIRECT}` };
  const y = new Date(t).getFullYear(), mo = Number(m[1]) - 1, d = Number(m[2]);
  let at = new Date(y, mo, d, DAY_HOUR).getTime();
  if (new Date(at).getMonth() !== mo || new Date(at).getDate() !== d) return { err: `⛔ --by ${by} 不是一个真实日期。` };
  if (t - at > ROLL_MS) at = new Date(y + 1, mo, d, DAY_HOUR).getTime();
  if (at <= t) return { err: `⛔ --by ${by} 算出来是 ${stamp(at)},已经过了。${DIRECT}` };
  return { by: at };
}

const CODEX_RUN_RECEIPT_SENDER = 'codex-run(机器)';
const SAFE_RUN_DIR_SEG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CODEX_RUN_RECEIPT_LINE1_RE = /^发给 ([^:\r\n]+):([^:\r\n]{1,40}) 件跑完 —— [^\r\n]+? · (\/[^\s()（）\r\n]+?)(?: · ⚠[^\r\n()（）]*)?\s*\(结果 result\.md \/ summary\.json/;
const CODEX_RUN_RECEIPT_ACCEPT_RE = /验收:~\/\.claude\/scripts\/agent-run\.sh accept (\/[^\s()（）\r\n]+) /;

function resolveCodexRunReceiptOwner({ to, tag, text, from, explicitFrom, cli, senderSid, targetRes, snap, runsRoot } = {}) {
  if (!targetRes || targetRes.ok) return null;
  if (targetRes.errorCode !== 'AMBIGUOUS_TARGET' && targetRes.errorCode !== 'DUAL_ACTIVE_CONFLICT') return null;
  if (cli || senderSid) return null;
  if (explicitFrom !== CODEX_RUN_RECEIPT_SENDER || from !== CODEX_RUN_RECEIPT_SENDER) return null;
  if (!isReceiptTag(tag)) return null;

  const targetCanon = canonicalLine(targetRes.line || to);
  if (!targetCanon) return null;

  const firstLine = String(text || '').split(/\r?\n/)[0];
  const m = CODEX_RUN_RECEIPT_LINE1_RE.exec(firstLine);
  if (!m) return null;
  const headerLine = String(m[1] || '').trim();
  const runPath = String(m[3] || '').trim();
  if (!headerLine || !runPath || canonicalLine(headerLine) !== targetCanon) return null;

  const acceptMatch = CODEX_RUN_RECEIPT_ACCEPT_RE.exec(firstLine);
  if (acceptMatch && acceptMatch[1] !== runPath) return null;

  if (!path.isAbsolute(runPath) || runPath.includes('\0') || runPath.endsWith('/')) return null;
  if (runPath.split('/').some((seg) => seg === '.' || seg === '..')) return null;

  const baseRoot = runsRoot || path.join(HOME, '.status-board', 'codex-runs');
  let realRoot;
  try {
    const rootStat = fs.lstatSync(baseRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    realRoot = fs.realpathSync(baseRoot);
  } catch {
    return null;
  }

  const absRoot = path.resolve(baseRoot);
  let rel = '';
  if (runPath.startsWith(absRoot + '/')) rel = runPath.slice(absRoot.length + 1);
  else if (runPath.startsWith(realRoot + '/')) rel = runPath.slice(realRoot.length + 1);
  else return null;

  const parts = rel.split('/');
  const validShape = (parts.length === 1 && SAFE_RUN_DIR_SEG.test(parts[0]))
    || (parts.length === 3 && parts[1] === 'rounds' && SAFE_RUN_DIR_SEG.test(parts[0]) && SAFE_RUN_DIR_SEG.test(parts[2]));
  if (!validShape) return null;

  let cur = realRoot;
  try {
    for (const seg of parts) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    const metaPath = path.join(cur, 'meta.json');
    const mst = fs.lstatSync(metaPath);
    if (mst.isSymbolicLink() || !mst.isFile()) return null;
    const realMeta = fs.realpathSync(metaPath);
    if (!realMeta.startsWith(realRoot + path.sep)) return null;

    const lineFilePath = path.join(cur, 'line');
    try {
      const lst = fs.lstatSync(lineFilePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const lineFileText = fs.readFileSync(lineFilePath, 'utf8').trim();
      if (lineFileText && canonicalLine(lineFileText) !== targetCanon) return null;
    } catch (e) {
      if (e.code !== 'ENOENT') return null;
    }

    const meta = JSON.parse(fs.readFileSync(realMeta, 'utf8'));
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    const metaLine = typeof meta.line === 'string' ? meta.line.trim() : '';
    if (!metaLine || canonicalLine(metaLine) !== targetCanon) return null;

    const ownerEngine = typeof meta.owner_engine === 'string' ? meta.owner_engine.trim() : '';
    const ownerSession = typeof meta.owner_session === 'string' ? meta.owner_session.trim() : '';
    if ((ownerEngine !== 'claude' && ownerEngine !== 'codex') || !ownerSession) return null;

    const metaCodexTid = typeof meta.codex_thread_id === 'string' ? meta.codex_thread_id.trim() : '';
    const metaClaudeSid = typeof meta.session === 'string' ? meta.session.trim() : '';
    if (ownerEngine === 'codex') {
      if ((metaCodexTid && metaCodexTid !== ownerSession) || metaClaudeSid) return null;
    } else {
      if ((metaClaudeSid && metaClaudeSid !== ownerSession) || metaCodexTid) return null;
    }

    const hits = (snap?.allActive || []).filter((s) => (
      s
      && s.engine === ownerEngine
      && s.sessionId === ownerSession
      && canonicalLine(s.line || s.title) === targetCanon
    ));
    if (hits.length !== 1) return null;
    const chosen = hits[0];
    if (lineRegistry.hasExplicitTargetSpec(to) && lineRegistry.normalizeTitle(chosen.title) !== lineRegistry.normalizeTitle(to)) {
      return null;
    }

    const lineSummary = (snap?.lines || []).find((item) => canonicalLine(item.line) === targetCanon) || null;
    const candidates = lineSummary?.candidates || { [chosen.engine]: [chosen.sessionId] };
    const dualActive = Boolean(lineSummary?.dualActive);
    return {
      ok: true,
      matchedBy: 'codex-run-meta-owner',
      ambiguous: false,
      selfBlocked: false,
      target: {
        line: chosen.line || targetCanon,
        engine: chosen.engine,
        sessionId: chosen.sessionId,
        ...(chosen.desktopSessionId ? { desktopSessionId: chosen.desktopSessionId } : {}),
        title: chosen.title,
        status: chosen.status,
        lastActivityAt: chosen.lastActivityAt,
        lastActive: chosen.lastActive,
        wake: chosen.wake,
        scope: lineSummary?.scope || '',
        scopeStatus: lineSummary?.scopeStatus || 'unloaded',
        scopeSource: lineSummary?.scopeSource || 'none',
        scopeReason: lineSummary?.scopeReason || 'not-loaded',
        ...(lineSummary?.board !== undefined ? { board: lineSummary.board, boardStatus: lineSummary.boardStatus } : {}),
        routingHint: lineSummary?.routingHint || '',
        dualActive,
        ...(dualActive ? { conflict: false, handoffConfirmed: false, activeEngines: lineSummary?.activeEngines } : {}),
        candidates,
        matchedBy: 'codex-run-meta-owner',
      },
    };
  } catch {
    return null;
  }
}

function send() {
  const to = arg('--to'), requestedTag = arg('--tag'), text = arg('--text');
  const legacyReport = requestedTag === '定时对账';
  const tag = legacyReport ? '知会' : requestedTag;
  const alertId = process.env.INBOX_ALERT_CHILD;
  const steerFlag = process.argv.includes('--steer');
  const hasLevelFlag = process.argv.includes('--level') || process.argv.some((a) => a.startsWith('--level='));
  const rawLevel = process.argv.find((a) => a.startsWith('--level='))?.slice(8) ?? arg('--level');
  let requestedLevel = null;
  if (hasLevelFlag) {
    if (!/^[123]$/.test(String(rawLevel || '').trim())) {
      console.error('⛔ --level 只接受 1、2、3(1=直达/插进当前回合或立即叫醒, 2=旧入口兼容:需行动/在等回执直达1档、普通知会/普通回执静默3档, 3=只落信箱不叫醒)。');
      process.exit(2);
    }
    requestedLevel = Number(String(rawLevel).trim());
  }
  if (steerFlag) {
    if (requestedLevel != null && requestedLevel !== 1) {
      console.error(`⛔ --steer 等同 --level 1，不能与 --level ${requestedLevel} 同时传。`);
      process.exit(2);
    }
    requestedLevel = 1;
  }
  if (!to || !tag || !text) { console.error('用法:inbox.js send --to "<对方标题或线名>" --tag 知会|回执|要你做#a1b2 [--by today|MM-DD|now] [--level 1|2|3] [--steer] --text "结论 + 链接"'); process.exit(2); }
  if (/^要你做$/.test(tag)) { console.error('⛔ 【要你做】要带 4 位十六进制编号:--tag "要你做#a1b2"(回执按号配对)。'); process.exit(2); }
  const urgentTag = URGENT_TAG.test(tag);
  if (!TAG_OK.test(tag) && !RECEIPT_TAG.test(tag) && !urgentTag) {
    console.error(`⛔ 信箱只收【知会】【回执】【要你做#编号】(后者要带 --by)。【急】或你要对方立刻回 / 立刻动手的 ⇒ 直接 SendMessage。`);
    process.exit(2);
  }
  if (legacyReport && (process.argv.includes('--by') || inboxReceiptIds(tag, text).length)) {
    console.error('⛔ 旧标签【定时对账】只兼容纯知会。带期限的派活或带编号的回执请用对应标签。');
    process.exit(2);
  }
  const wakeFlag = process.argv.includes('--wake'), noWake = process.argv.includes('--no-wake');
  if (wakeFlag && noWake) { console.error('⛔ --wake 和 --no-wake 只能选一个。'); process.exit(2); }
  if ((wakeFlag || noWake) && !/^回执/.test(tag)) { console.error('⛔ --wake / --no-wake 只给【回执】用(【要你做】默认直接 1 档直达,【知会】默认静默 3 档不叫醒;急的直达或 SendMessage)。'); process.exit(2); }
  if (noWake && (requestedLevel === 1 || requestedLevel === 2)) {
    console.error('⛔ --no-wake(不叫醒=3档)不能与 --level 1/2 或 --steer 同时传。');
    process.exit(2);
  }
  if (wakeFlag && requestedLevel === 3) {
    console.error('⛔ --wake(强制叫醒)不能与 --level 3(只落信箱)同时传。');
    process.exit(2);
  }
  const t = now();
  const askId = (tag.match(ASK_TAG) || [])[1]?.toLowerCase();
  const byArg = arg('--by');
  const isByNow = Boolean(askId && byArg && /^(now|现在|拿不准)$/i.test(String(byArg).trim()));
  let by;
  if (askId) {
    if (isByNow) {
      by = t;
    } else {
      const r = deadline(byArg, t);
      if (r.err) { console.error(r.err); process.exit(2); }
      by = r.by;
    }
  }
  // 10-22 负责人拍(板 ask-cf7ad326):【知会】里在请对方做事 ⇒ 拒投,改【要你做】。【要你做】不受这条限制。
  //   历史 69 条【知会】里 7 条是这种(请核 / 要你手动再调 / 请你跑部署 / 找你讨论),对方不会为信箱醒,事就搁着。
  const ASK = /请你|请(?:帮|回|看|核|改|确认|分析|给)|帮我|你来|麻烦你|需要你|要你(?!的|做】)|讨论|给出|改法|怎么改|回执请|请回/;
  const hit = tag === '知会' && !process.argv.includes('--fyi') && text.match(ASK);
  if (hit) {
    console.error(`⛔ 这条【知会】里有「${hit[0]}」,像在请对方做事 ⇒ 改投 --tag "要你做#编号" --by today|MM-DD(默认 1 档直达),急的直达或 SendMessage。\n   确实只是告知、对方读到即可不用做任何事 ⇒ 加 --fyi 再投。`);
    process.exit(2);
  }
  const rawLine = lineOf(to);
  const scanStart = performance.now();
  const snap = registrySnap({ includeLiveStatus: true });
  const registry = snap.allRaw;
  const cli = process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || '', explicitFrom = arg('--from');
  const cliTitle = cli ? myTitle(cli, registry) : '';
  const senderSid = cliTitle ? cli : '';
  const from = cliTitle || explicitFrom || '(未知线)';
  const fromLine = canonicalLine(from);
  const allowSelf = Boolean(alertId || isMachineFrom(from) || lineRegistry.isMachineSender(from) || process.argv.includes('--allow-self'));
  let targetRes = to
    ? lineRegistry.resolveTarget(to, snap, { fromSessionId: senderSid, fromTitle: from, fromLine, allowSelf, strictDualActive: true })
    : { ok: false, target: null, errorCode: 'NOT_FOUND', near: [] };
  // A sessionless scheduled sender can carry the bare owner line. Do not
  // infer an owner from recency, an unknown CLI identity, or an explicit title.
  if (targetRes.errorCode === 'AMBIGUOUS_TARGET' && !cli && !senderSid &&
      explicitFrom && from === to && from === fromLine && askId) {
    const primary = lineRegistry.resolveTarget(to, snap, { strictDualActive: true });
    if (primary.ok && primary.matchedBy === 'dual-confirmed-primary' &&
        primary.target?.line === fromLine && primary.target.sessionId) {
      targetRes = primary;
    }
  }
  if (!targetRes.ok) {
    const ownerResolved = resolveCodexRunReceiptOwner({
      to, tag, text, from, explicitFrom, cli, senderSid, targetRes, snap,
    });
    if (ownerResolved?.ok && ownerResolved.target?.sessionId) {
      targetRes = ownerResolved;
    }
  }
  const resolved = targetRes.ok ? targetRes.target : null;
  const recipientScanMs = performance.now() - scanStart;
  if (!rawLine || !resolved) {
    if (targetRes.errorCode && targetRes.errorCode !== 'NOT_FOUND') {
      if (targetRes.errorCode === 'DUAL_ACTIVE_CONFLICT' || targetRes.errorCode === 'ALIAS_MIGRATION_CONFLICT') {
        const blockedId = alertId || `${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        sendAuditLog({
          id: blockedId,
          from,
          to: targetRes.line || rawLine,
          rawTo: to,
          tag,
          outcome: targetRes.errorCode === 'ALIAS_MIGRATION_CONFLICT'
            ? 'undelivered-alias-migration-conflict'
            : 'undelivered-dual-active-conflict',
          deliveryState: 'undelivered-pending-handoff',
          errorCode: targetRes.errorCode,
          handoffReason: targetRes.handoffReason || null,
          boardStatus: targetRes.boardStatus || null,
          candidates: targetRes.candidates || [],
          textPreview: String(text || '').slice(0, 120),
          why: targetRes.error,
        });
        console.error(targetRes.error);
        console.error(`未投递（未入箱、未叫醒；已记可追溯待交接未送达记录 id=${blockedId}）`);
        process.exit(2);
      }
      console.error(targetRes.error);
      process.exit(2);
    }
    const near = rawLine ? lineRegistry.nearLines(rawLine, snap) : [];
    console.error(`⛔ 没有叫「${rawLine}」的在用线(标题去掉末尾版本号和括注后比对)。${near.length ? '像的有:' + near.join(' / ') : ''}`);
    process.exit(2);
  }
  const line = canonicalLine(resolved.line || rawLine);
  if (urgentTag && resolved.engine !== 'codex' && requestedLevel !== 1) {
    console.error(`⛔ 信箱只收【知会】【回执】【要你做#编号】(后者要带 --by)。【急】或你要对方立刻回 / 立刻动手的 ⇒ 直接 SendMessage(跨引擎脚本直发加 --level 1)。`);
    process.exit(2);
  }
  if (isByNow && resolved.engine !== 'codex' && requestedLevel !== 1) {
    console.error(`⛔ --by ${byArg}:现在就要 / 拿不准的不进信箱(跨引擎脚本直发加 --level 1)。${DIRECT}`);
    process.exit(2);
  }
  if (resolved.dualActive && resolved.warning && !alertId) {
    console.error(`⚠ ${resolved.warning}`);
  }
  let box;
  let m;
  let writeStart = performance.now();
  let duplicateAlert = false;
  let duplicateAsk = false;
  const isTargeted = Boolean(
    resolved.dualActive
    || resolved.matchedBy === 'exact-title'
    || resolved.matchedBy === 'normalized-title'
    || resolved.matchedBy === 'codex-run-meta-owner'
  );
  withBoxLock(line, () => {
    box = readBox(line);
    if (alertId && box.some((x) => x.id === alertId)) {
      duplicateAlert = true;
      return;
    }
    if (askId && box.some((x) => x.ask === askId && !x.readAt)) {
      duplicateAsk = true;
      return;
    }
    m = { id: alertId || `${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: t, from, tag, text };
    if (askId) Object.assign(m, { ask: askId, by });
    if (steerFlag || requestedLevel === 1) m.steer = true;
    if (isTargeted && resolved.sessionId) {
      m.toSessionId = resolved.sessionId;
      m.toTitle = resolved.title;
      m.toEngine = resolved.engine;
      if (senderSid) m.fromSessionId = senderSid;
    }
    box.push(m);
    writeStart = performance.now();
    writeBox(line, box);
  });
  if (duplicateAlert) {
    console.log(`INBOX_ALERT_DELIVERED ${alertId}`);
    return;
  }
  if (duplicateAsk) { console.error(`⛔ 「${line}」信箱里已有一条没读的 #${askId},换个编号,或先 withdraw。`); process.exit(2); }
  if (legacyReport) {
    console.error('⚠ 旧标签【定时对账】已按【知会】投递，请将发送命令改为 --tag 知会。');
    log('legacy-tag', m, line, { tag: requestedTag, storedTag: tag });
  }
  if (alertId) console.log(`INBOX_ALERT_DELIVERED ${alertId}`);
  const written = performance.now();
  if (written - scanStart >= SEND_SLOW_MS) {
    // 第二遍注册表扫描已省掉，发件线只在内存里认。
    log('send-slow', m, line, { recipientScanMs, senderScanMs: 0, writeBoxMs: written - writeStart, totalMs: written - scanStart });
  }
  if (askId) log('sent', m, line);

  const isSelfTarget = Boolean(senderSid ? (resolved.sessionId === senderSid) : (fromLine === line));
  const codes = inboxReceiptIds(tag, text);
  const isReceipt = isReceiptTag(tag) || codes.length > 0;
  const hasReceiptCheck = Boolean(codes.length || (isReceiptTag(tag) && (wakeFlag || isSelfTarget)));
  const receiptMode = wakeFlag ? 'wake' : noWake ? 'nowake' : 'auto';
  let rcptPlan = null;
  if (hasReceiptCheck) {
    try {
      rcptPlan = planReceiptWake(line, m, codes, receiptMode, snap, { fromSessionId: senderSid, targetSessionId: resolved.sessionId });
    } catch (e) {
      rcptPlan = { kind: 'error', waiting: false, err: detail(e), latestAskAt: 0 };
    }
  }

  const sendOwnership = failNotice.verifyTargetOwnership(m, { line, sessionId: resolved.sessionId });
  const failCls = failNotice.classifyMessage(m, { line, sessionId: resolved.sessionId });
  if (failCls.isFailure || failCls.isResolution) {
    try {
      failNotice.syncBoxWithLedger({ line, sessionId: resolved.sessionId, box, now: t, inboxDir: DIR, persist: true });
    } catch (_) { /* fail-open */ }
  }
  const authorizedUrgentText = Boolean(sendOwnership.ok && isUrgentText(text));
  const boardHumanReply = parseBoardHumanReplyMeta({ from, explicitFrom, senderSid, tag, text });

  let defaultLevel, defaultWhy;
  if (isReceipt) {
    if (authorizedUrgentText) {
      defaultLevel = 1;
      defaultWhy = '【回执】正文带【急】默认 1 档';
    } else if (rcptPlan?.waiting) {
      defaultLevel = 1;
      defaultWhy = receiptMode === 'wake' ? '【回执】--wake 强制叫醒默认 1 档(直达)' : '【回执】对方在等默认 1 档(直达)';
    } else {
      defaultLevel = 3;
      defaultWhy = rcptPlan?.kind === 'already'
        ? '【回执】同派件已叫醒过默认 3 档'
        : rcptPlan?.kind === 'self-receipt'
          ? '【回执】自发自收默认 3 档'
          : rcptPlan?.kind === 'no-wake'
            ? '【回执】--no-wake 默认 3 档'
            : '【回执】对方没在等默认 3 档';
    }
  } else if ((urgentTag && sendOwnership.ok) || authorizedUrgentText) {
    defaultLevel = 1;
    defaultWhy = '【急】默认 1 档';
  } else if (askId) {
    if (isByNow) {
      defaultLevel = 1;
      defaultWhy = `【要你做】--by ${byArg}(现在就要)默认 1 档`;
    } else if (isSelfTarget && (requestedLevel == null || requestedLevel === 2)) {
      defaultLevel = 3;
      defaultWhy = '【要你做】自发自收留箱待到期看门默认 3 档';
    } else {
      defaultLevel = 1;
      defaultWhy = `【要你做】--by ${byArg}(当天/某天)默认 1 档(直达)`;
    }
  } else if (boardHumanReply.matched) {
    defaultLevel = 1;
    defaultWhy = '【状态板真人回复(已交答复)】默认 1 档(直达)';
  } else {
    defaultLevel = 3;
    defaultWhy = '【知会】默认 3 档';
  }
  if (failCls.isFailure && defaultLevel === 3 && !noWake) {
    defaultLevel = 1;
    defaultWhy = `【可信机器失败/待接手回执(${failCls.statusLabel})】默认 1 档(直达)`;
  }

  // 12-16 负责人定规：要么唤醒/直插当前轮（1档），要么静默进信箱（3档）。
  // 旧入口显式 --level 2 按消息语义兼容：需行动/在等回执/失败通知升为直达 1 档（不再延至轮末），普通知会/无人等回执保持静默 3 档（不唤醒）。
  const legacyLevel2Compat = requestedLevel === 2;
  let effectiveLevel = legacyLevel2Compat ? defaultLevel : (requestedLevel ?? defaultLevel);
  const degradedFromCache = false;
  const cacheWindow = cacheTtlMs(resolved.engine);
  const lastActiveAt = Math.max(Number(resolved.lastActivityAt || 0), Number(rcptPlan?.latestAskAt || 0));
  const elapsedIdle = lastActiveAt > 0 ? Math.max(0, t - lastActiveAt) : Infinity;
  const withinCache = elapsedIdle <= cacheWindow;
  const ttlMinutes = Math.round(cacheWindow / MINUTE_MS);
  let codexBusy = resolved.engine === 'codex' && (resolved.status === 'busy' || hasCodexWriterLock(resolved, snap.codexPaths));
  const claudeBusy = resolved.engine !== 'codex' && resolved.status === 'busy';

  const baseWhy = requestedLevel != null
    ? `${steerFlag ? '显式 --steer(=1 档)' : `显式 --level ${requestedLevel}`}，原${defaultWhy}`
    : defaultWhy;
  let tierWhy = legacyLevel2Compat
    ? (effectiveLevel === 1
      ? `${baseWhy}；显式 --level 2 已按直达 1 档兼容(不再默认延至轮末)`
      : `${baseWhy}；显式 --level 2 按知会/普通回执语义静默 3 档(不唤醒)`)
    : baseWhy;
  const recordSend = (outcome, extra = {}) => sendAuditLog({
    id: m.id,
    from,
    to: line,
    engine: resolved.engine,
    tag,
    defaultLevel,
    requestedLevel,
    level: effectiveLevel,
    boardHumanReply: boardHumanReply.matched,
    degradedFromCache,
    withinCache,
    busy: resolved.engine === 'codex' ? codexBusy : claudeBusy,
    cacheTtlMin: ttlMinutes,
    idleMin: Number.isFinite(elapsedIdle) ? Math.floor(elapsedIdle / MINUTE_MS) : null,
    outcome,
    why: tierWhy,
    ...extra,
  });

  // === 3 档: 只落信箱，绝不进 Codex 队列、绝不叫醒 ===
  if (effectiveLevel === 3) {
    m.deliveryLevel = 3;
    box = updateBoxMessage(line, m.id, { deliveryLevel: 3 });
    const unread = unreadOf(box);
    const stale = unread.filter((x) => t - x.at > STALE_MS).length;
    console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。它下次被叫醒时自动贴进去,不会为这条单独醒。`);
    console.log(`  档位: 3 档(${tierWhy})`);
    console.log('  投递结果: 入箱(inbox-only)');
    if (askId) console.log(`  最晚 ${stamp(by)} 前要;到点还没读 ⇒ 对方平时活跃才叫醒，idle 就只留信箱。中途变急 ⇒ inbox.js withdraw --to "${line}" --id ${askId},再直发。`);
    // 11-25 负责人:「你说你现在在等状态板回复……他根本就没在干活」—— 信箱里的活对方在到点前不会动。
    if (askId) console.log(`  ⚠ 到 ${stamp(by)} 之前「${line}」不会为这条动。他交代的事要等它的结果才能交差 ⇒ 这不是「当天内」,是「现在就要」:withdraw 后 SendMessage 直发。\n    回复和板上照实写「在 ${line} 的信箱,期限 ${stamp(by)},到点未读且对方平时活跃才叫醒」,⛔ 别写成「${line} 在做 / 等它回」。`);
    if (stale) console.log(`⚠ 它信箱里有 ${stale} 条挂满 24 小时没读 ⇒ 这条线可能停了;要它知道就 SendMessage 直发一条汇总。`);
    if (hasReceiptCheck) {
      const msg = finalizeTier3Receipt(line, m, codes, rcptPlan, { degradedFromCache, requestedLevel, elapsedIdle });
      console.log(`  回执:${msg}`);
    }
    recordSend('inbox-only', { deliveryStatus: 'inbox-only' });
    return;
  }

  // === 1 档 / 2 档 带编号回执 ===
  if (hasReceiptCheck) {
    let msg;
    if (rcptPlan?.kind === 'error') {
      rwLog({ code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to: line, result: 'error', err: rcptPlan.err });
      receiptProblem(line, `判断或叫醒失败: ${rcptPlan.err}`);
      msg = '判断在不在等或叫醒时出错,回执已进信箱。';
    } else if (effectiveLevel === 2 && resolved.engine === 'codex' && codexBusy && rcptPlan?.kind !== 'self-receipt') {
      try {
        const eligible = rcptPlan?.eligible?.length
          ? rcptPlan.eligible
          : (codes.length ? codes : [m.id]).map((code) => ({ code, wakeKey: receiptWakeKey(line, fromLine, code, null) }));
        const rcptMeta = eligible.map(({ code, wakeKey }) => ({ code, wakeKey, from: fromLine, msgId: m.id }));
        const codexOps = buildCodexBoundaryOps(resolved, snap, line);
        const enq = mailBoundary.enqueueTier2Busy({
          line,
          engine: 'codex',
          sessionId: resolved.sessionId,
          msg: m,
          readBox,
          writeBox,
          receiptEntries: rcptMeta,
          now: t,
          codexOps,
        });
        const patch = {
          deliveryState: 'enqueued',
          deliveryLevel: 2,
          wakeSid: resolved.sessionId,
          wakeEngine: 'codex',
          ...(enq.fallbackQueueItemId ? { codexQueueItemId: enq.fallbackQueueItemId } : {}),
        };
        Object.assign(m, patch);
        box = updateBoxMessage(line, m.id, patch);
        const st = rcptPlan?.st || rwLoad();
        const list = (st.pending[line] ||= []);
        const seenKeys = new Set(list.map((x) => x.wakeKey || receiptWakeKey(line, lineOf(x.from), x.code)));
        for (const it of eligible) {
          if (!seenKeys.has(it.wakeKey)) {
            list.push({ code: it.code, from: fromLine, msg: m.id, at: t, wakeKey: it.wakeKey });
            seenKeys.add(it.wakeKey);
          }
        }
        rwSave(st);
        rwLog({ code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to: line, msg: m.id, hits: rcptPlan?.hits || [], why: rcptPlan?.why || [], result: 'busy-boundary', sid: resolved.sessionId });
        msg = '对方在忙,已合并登记安全工具边界批次(与同会话二档信合批,保底单条轮末排队,不重复排多条)。';
      } catch (e) {
        rwLog({ code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to: line, result: 'error', err: detail(e) });
        receiptProblem(line, `判断或叫醒失败: ${detail(e)}`);
        msg = '判断在不在等或叫醒时出错,回执已进信箱。';
      }
    } else {
      let rcptWakeRes = {};
      try {
        const runRcptWake = () => executeReceiptWake(line, m, codes, receiptMode, snap, rcptPlan, {
          steer: effectiveLevel === 1,
          forceEligible: requestedLevel === 1,
          resolved,
          box,
          outResult: rcptWakeRes,
        });
        msg = (effectiveLevel === 1 && resolved.engine === 'codex')
          ? mailBoundary.withTargetLock(mailBoundary.targetKey(line, 'codex', resolved.sessionId), runRcptWake)
          : runRcptWake();
        if (effectiveLevel === 2 && resolved.engine !== 'codex' && (claudeBusy || /正在跑/.test(msg)) && rcptPlan?.kind !== 'self-receipt') {
          const eligible = rcptPlan?.eligible?.length
            ? rcptPlan.eligible
            : (codes.length ? codes : [m.id]).map((code) => ({ code, wakeKey: receiptWakeKey(line, fromLine, code, null) }));
          const rcptEntries = eligible.map(({ code, wakeKey }) => ({ code, wakeKey, from: fromLine, msgId: m.id }));
          mailBoundary.enqueueTier2Busy({
            line,
            engine: 'claude',
            sessionId: resolved.sessionId,
            msg: m,
            readBox,
            writeBox,
            receiptEntries: rcptEntries,
            now: t,
          });
          const patch = { deliveryState: 'enqueued', deliveryLevel: 2, wakeSid: resolved.sessionId, wakeEngine: 'claude' };
          Object.assign(m, patch);
          box = updateBoxMessage(line, m.id, patch);
        } else if (effectiveLevel === 1 && !/已通过 turn\/steer|已叫醒对方|⇒ 合并:/.test(msg) && rcptPlan?.kind !== 'self-receipt') {
          const r = rcptWakeRes.wake || {};
          const targetSid = r.sid || resolved.sessionId;
          const patch = {
            deliveryState: 'enqueued',
            deliveryLevel: 1,
            wakeSid: targetSid,
            wakeEngine: resolved.engine,
            ...(r.err ? { wakeErr: r.err } : {}),
            ...(r.queuedOnly ? { queuedOnly: true } : {}),
            ...(r.queueItemId ? { codexQueueItemId: r.queueItemId } : {}),
          };
          Object.assign(m, patch);
          box = updateBoxMessage(line, m.id, patch);
          mailBoundary.queueUrgentFallback({
            line,
            engine: resolved.engine,
            sessionId: targetSid,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackQueueItemId: r.queueItemId || null,
            fallbackFailed: resolved.engine === 'codex' && !r.queuedOnly && !r.queueItemId,
            fallbackErr: r.err || null,
          });
          if (resolved.engine === 'codex' && r.status && r.status !== 'sent') {
            log('codex-wake-failed', m, line, {
              sid: targetSid,
              level: 1,
              queuedOnly: !!r.queuedOnly,
              steerFailed: !!r.steerFailed,
              placedFirst: !!r.placedFirst,
              placedAfterHuman: !!r.placedAfterHuman,
              merged: !!r.merged,
              err: r.err || msg,
            });
            rcptWakeRes.codexSteerFailed = true;
          }
        }
      } catch (e) {
        rwLog({ code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to: line, result: 'error', err: detail(e) });
        receiptProblem(line, `判断或叫醒失败: ${detail(e)}`);
        msg = '判断在不在等或叫醒时出错,回执已进信箱。';
      }
      if (rcptWakeRes.codexSteerFailed) {
        const r = rcptWakeRes.wake || {};
        const unread = unreadOf(box);
        const stale = unread.filter((x) => t - x.at > STALE_MS).length;
        console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。`);
        console.log(`  档位: ${effectiveLevel} 档(${tierWhy})`);
        if (stale) console.log(`⚠ 它信箱里有 ${stale} 条挂满 24 小时没读 ⇒ 这条线可能停了;要它知道就 SendMessage 直发一条汇总。`);
        console.log(`  回执:${msg}`);
        console.error(`⛔ ${r.err || msg}`);
        recordSend('codex-wake-failed', {
          receiptMsg: msg,
          err: r.err || msg,
          queuedOnly: !!r.queuedOnly,
          steerFailed: !!r.steerFailed,
          placedFirst: !!r.placedFirst,
          placedAfterHuman: !!r.placedAfterHuman,
          merged: !!r.merged,
        });
        process.exitCode = 1;
        return;
      }
    }
    const unread = unreadOf(box);
    const stale = unread.filter((x) => t - x.at > STALE_MS).length;
    console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。`);
    console.log(`  档位: ${effectiveLevel} 档(${tierWhy})`);
    if (stale) console.log(`⚠ 它信箱里有 ${stale} 条挂满 24 小时没读 ⇒ 这条线可能停了;要它知道就 SendMessage 直发一条汇总。`);
    console.log(`  回执:${msg}`);
    recordSend('receipt-wake', { receiptMsg: msg });
    return;
  }

  // === Codex 1 档(忙 turn/steer / 闲立即 resume)与 2 档(忙只保底单条短指针+中途边界送达 / 闲在 30m 缓存内立即 resume) ===
  if (resolved.engine === 'codex') {
    if (effectiveLevel === 2 && codexBusy) {
      const codexOps = buildCodexBoundaryOps(resolved, snap, line);
      const enq = mailBoundary.enqueueTier2Busy({
        line,
        engine: 'codex',
        sessionId: resolved.sessionId,
        msg: m,
        readBox,
        writeBox,
        deliveryLevel: 2,
        now: t,
        codexOps,
      });
      const patch = {
        wakeAt: t,
        wakeSid: resolved.sessionId,
        wakeEngine: 'codex',
        deliveryLevel: 2,
        deliveryState: 'enqueued',
        ...(enq.fallbackQueueItemId ? { codexQueueItemId: enq.fallbackQueueItemId } : {}),
        ...(enq.fallbackErr ? { wakeErr: enq.fallbackErr } : {}),
      };
      Object.assign(m, patch);
      box = updateBoxMessage(line, m.id, patch);
      const unread = unreadOf(box);
      const merged = enq.fallbackAction === 'updated-single-fallback' || enq.fallbackAction === 'kept-single-fallback' || enq.fallbackAction === 'kept-ambiguous-legacy-bundle';
      const pointerOnly = enq.fallbackAction === 'kept-single-fallback' || enq.fallbackAction === 'kept-ambiguous-legacy-bundle';
      log('woken', m, line, {
        sid: resolved.sessionId,
        engine: 'codex',
        level: 2,
        steered: false,
        shortPointer: true,
        ...(merged ? { merged: true, mergedCount: enq.pendingCount || unread.length, mergedPointerOnly: pointerOnly } : {}),
        ...(enq.fallbackQueueItemId ? { queueItemId: enq.fallbackQueueItemId } : {}),
        ...(m.by ? { lateMin: Math.round((t - m.by) / MINUTE_MS) } : {}),
      });
      tierWhy = pointerOnly
        ? `${tierWhy}；对方在忙且已有待发条目，已复用单条短指针不重复排队(正文留信箱)`
        : merged
          ? `${tierWhy}；对方在忙，已更新单条短指针(待读 ${enq.pendingCount || unread.length} 封，正文留信箱不累计)`
          : `${tierWhy}；对方在忙，已排入单条短指针保底并登记安全工具边界送达`;
      console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，已为 Codex 线程 ${resolved.sessionId} ${merged ? '更新' : '排入'}单条短指针保底(待读 ${enq.pendingCount || unread.length} 封，正文留信箱)。`);
      console.log(`  档位: 2 档(${tierWhy})`);
      recordSend(merged ? 'codex-queued-merged' : 'codex-queued-turn-end', {
        sid: resolved.sessionId,
        merged,
        mergedCount: enq.pendingCount || unread.length,
        queueItemId: enq.fallbackQueueItemId || null,
        shortPointer: true,
      });
      return;
    }

    const steer = effectiveLevel === 1;
    const codexMsg = `【信箱投递】发给 ${line}:\n${rowOf(m, m.text)}`;
    const codexTargetKey = mailBoundary.targetKey(line, 'codex', resolved.sessionId);
    const runCodexDelivery = () => wakeCodex(resolved, codexMsg, false, snap.codexPaths, {
      steer,
      tier: effectiveLevel,
      line,
      msg: m,
      box,
    });
    const wr = (codexBusy || effectiveLevel === 1) ? mailBoundary.withTargetLock(codexTargetKey, runCodexDelivery) : runCodexDelivery();
    if (steer && wr.status === 'sent' && !wr.steered &&
        (wr.queuedForTurnEnd || wr.queuedOnly || wr.merged || codexBusy)) {
      Object.assign(wr, { status: 'error', queuedOnly: true, steerFailed: true,
        err: '仅入队，尚未送达，等待最近工具边界' });
    }
    if (wr.status === 'sent') {
      const deferredBusyTurnEnd = effectiveLevel === 2 && (codexBusy || wr.queuedForTurnEnd);
      const patch = {
        wakeAt: t,
        wakeSid: wr.sid,
        wakeEngine: 'codex',
        deliveryLevel: effectiveLevel,
        ...(wr.queueItemId ? { codexQueueItemId: wr.queueItemId } : {}),
        ...(wr.steered ? { wakeSteered: true, ...(wr.turnId ? { wakeTurnId: wr.turnId } : {}) } : {}),
      };
      if (deferredBusyTurnEnd) {
        patch.deliveryState = 'enqueued';
      } else if (!wr.mergedPointerOnly) {
        patch.readAt = t;
        patch.deliveryState = 'delivered';
      }
      Object.assign(m, patch);
      box = updateBoxMessage(line, m.id, patch);
      if (deferredBusyTurnEnd) {
        try {
          mailBoundary.enqueueTier2Busy({
            line,
            engine: 'codex',
            sessionId: wr.sid || resolved.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackQueueItemId: wr.queueItemId || null,
          });
        } catch (_) { /* fail-open: 保底轮末队列已就位 */ }
      }
      log('woken', m, line, {
        sid: wr.sid,
        engine: 'codex',
        level: effectiveLevel,
        steered: !!wr.steered,
        ...(wr.merged ? { merged: true, mergedCount: wr.mergedCount || null, mergedPointerOnly: !!wr.mergedPointerOnly } : {}),
        ...(wr.queueItemId ? { queueItemId: wr.queueItemId } : {}),
        ...(wr.turnId ? { turnId: wr.turnId } : {}),
        ...(m.by ? { lateMin: Math.round((t - m.by) / MINUTE_MS) } : {}),
      });
      const unread = unreadOf(box);
      const detailWhy = wr.steered
        ? `${tierWhy}；对方在忙，turn/steer 插进当前回合`
        : wr.mergedPointerOnly
          ? `${tierWhy}；对方在忙且已有待发条目，已复用该条不重复排队(正文留信箱)`
          : wr.merged
            ? `${tierWhy}；对方在忙，已合并进同一待发条目(共 ${wr.mergedCount || 2} 封，按急缓排序)`
            : (codexBusy || wr.queuedForTurnEnd)
              ? `${tierWhy}；对方在忙，排到当前回合结束接着跑`
              : `${tierWhy}；对方空闲${effectiveLevel === 2 ? '且在缓存期内' : ''}，立即叫醒`;
      tierWhy = detailWhy;
      if (wr.steered) {
        console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，并已通过 turn/steer 引导插进 Codex 线程 ${wr.sid} 当前回合 ${wr.turnId || ''}。`);
      } else if (wr.mergedPointerOnly) {
        console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)，Codex 线程 ${wr.sid} 已有待发条目，已合并指路不重复排队(正文留信箱)。`);
      } else if (wr.merged) {
        console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，已合并进 Codex 线程 ${wr.sid} 同一待发条目(共 ${wr.mergedCount || 2} 封，按急缓排序)。`);
      } else {
        console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，并已通过 codex queue 叫醒 Codex 线程 ${wr.sid}。`);
      }
      console.log(`  档位: ${effectiveLevel} 档(${tierWhy})`);
      const outcome = wr.steered
        ? 'codex-steered'
        : wr.merged
          ? 'codex-queued-merged'
          : (codexBusy || wr.queuedForTurnEnd ? 'codex-queued-turn-end' : 'codex-woken');
      const deliveryStatus = (outcome === 'codex-steered' || outcome === 'codex-woken') ? 'delivered' : 'boundary-pending';
      console.log(deliveryStatus === 'delivered'
        ? `  投递结果: 已直达(delivered; via=${outcome})`
        : `  投递结果: 边界待送(boundary-pending; via=${outcome})`);
      recordSend(outcome, {
        deliveryStatus,
        sid: wr.sid,
        turnId: wr.turnId || null,
        merged: !!wr.merged,
        mergedCount: wr.mergedCount || null,
        queueItemId: wr.queueItemId || null,
      });
    } else {
      const patch = {
        wakeErr: wr.err,
        deliveryLevel: effectiveLevel,
        deliveryState: 'enqueued',
        wakeEngine: 'codex',
        wakeSid: wr.sid || resolved.sessionId,
        ...(wr.queuedOnly ? { queuedOnly: true } : {}),
        ...(wr.queueItemId ? { codexQueueItemId: wr.queueItemId } : {}),
      };
      Object.assign(m, patch);
      box = updateBoxMessage(line, m.id, patch);
      if (effectiveLevel === 1) {
        try {
          mailBoundary.queueUrgentFallback({
            line,
            engine: 'codex',
            sessionId: wr.sid || resolved.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackQueueItemId: wr.queueItemId || null,
            fallbackFailed: !wr.queuedOnly && !wr.queueItemId,
            fallbackErr: wr.err || null,
          });
        } catch (_) { /* fail-open */ }
      }
      log('codex-wake-failed', m, line, {
        sid: wr.sid,
        level: effectiveLevel,
        queuedOnly: !!wr.queuedOnly,
        steerFailed: !!wr.steerFailed,
        placedFirst: !!wr.placedFirst,
        placedAfterHuman: !!wr.placedAfterHuman,
        merged: !!wr.merged,
        err: wr.err,
      });
      const unread = unreadOf(box);
      const deliveryStatus = wr.queuedOnly ? 'boundary-pending' : 'undelivered';
      console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。`);
      console.log(`  档位: ${effectiveLevel} 档(${tierWhy})`);
      console.log(wr.queuedOnly
        ? '  投递结果: 边界待送(boundary-pending; via=codex-wake-failed)'
        : '  投递结果: 未送达(undelivered; via=codex-wake-failed)');
      console.error(`⛔ ${wr.err}`);
      recordSend('codex-wake-failed', {
        deliveryStatus,
        err: wr.err,
        queuedOnly: !!wr.queuedOnly,
        steerFailed: !!wr.steerFailed,
        placedFirst: !!wr.placedFirst,
        placedAfterHuman: !!wr.placedAfterHuman,
        merged: !!wr.merged,
      });
      process.exitCode = 1;
    }
    return;
  }

  // === Claude 1 档(UDS 直发插进当前回合/立即叫醒) ===
  if (effectiveLevel === 1) {
    const claudeMsg = `【信箱直发】发给 ${line}:\n${rowOf(m, m.text)}`;
    const wr = wake(line, claudeMsg, false, snap, { steer: true, resolved });
    if (wr.status === 'sent') {
      const patch = {
        readAt: t,
        wakeAt: t,
        wakeSid: wr.sid,
        wakeEngine: 'claude',
        deliveryLevel: 1,
        deliveryState: 'delivered',
        ...(wr.steered || claudeBusy ? { wakeSteered: true } : {}),
      };
      Object.assign(m, patch);
      box = updateBoxMessage(line, m.id, patch);
      log('woken', m, line, {
        sid: wr.sid,
        engine: 'claude',
        level: 1,
        steered: Boolean(wr.steered || claudeBusy),
        ...(m.by ? { lateMin: Math.round((t - m.by) / MINUTE_MS) } : {}),
      });
      const unread = unreadOf(box);
      tierWhy = (wr.steered || claudeBusy)
        ? `${tierWhy}；对方在忙，UDS 直发插进当前回合`
        : `${tierWhy}；对方空闲，UDS 直发立即叫醒`;
      console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，并已通过 UDS 直发${(wr.steered || claudeBusy) ? '插进' : '叫醒'} Claude 会话 ${wr.sid}${(wr.steered || claudeBusy) ? ' 当前回合' : ''}。`);
      const outcome = (wr.steered || claudeBusy) ? 'claude-steered' : 'claude-woken';
      console.log(`  档位: 1 档(${tierWhy})`);
      console.log(`  投递结果: 已直达(delivered; via=${outcome})`);
      recordSend(outcome, { deliveryStatus: 'delivered', sid: wr.sid });
    } else {
      const isCold = wr.status === 'dead';
      const coldRes = isCold
        ? claudeColdWake.deliverClaudeMessage({
            target: {
              engine: 'claude',
              line,
              title: resolved.title,
              desktopSessionId: resolved.desktopSessionId || null,
              cliSessionId: resolved.sessionId,
              isArchived: false,
              lastActivityAt: resolved.lastActivityAt || 0,
            },
            level: 1,
            message: m,
            now: t,
            stateFile: path.join(DIR, '.claude-cold-wake.json'),
            probeUds: () => ({ status: 'dead' }),
            coldWakeTransport: null, // 当前本机无受支持的直接冷唤醒入口，不建第二写者
          })
        : null;
      const patch = {
        deliveryState: isCold ? (coldRes?.deliveryState || 'undelivered-cold-session') : 'enqueued',
        deliveryLevel: 1,
        wakeSid: resolved.sessionId,
        ...(resolved.desktopSessionId ? { wakeDesktopSid: resolved.desktopSessionId } : {}),
        wakeEngine: 'claude',
        wakeErr: coldRes?.err || wr.err || wr.status,
      };
      Object.assign(m, patch);
      box = updateBoxMessage(line, m.id, patch);
      if (!isCold) {
        try {
          mailBoundary.queueUrgentFallback({
            line,
            engine: 'claude',
            sessionId: resolved.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
          });
        } catch (_) { /* fail-open */ }
        const unread = unreadOf(box);
        console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)，1 档直发未送达(${wr.status}${wr.err ? ':' + wr.err : ''})，已留信箱并登记最近安全工具边界优先送达。`);
        console.log(`  档位: 1 档(${tierWhy})`);
        console.log('  投递结果: 边界待送(boundary-pending; via=claude-wake-undelivered)');
        if (boardHumanReply.matched) {
          console.error(`⛔ 状态板真人回复 1 档直发未送达(${wr.status}${wr.err ? ':' + wr.err : ''})，已登记边界待送，绝不冒称已送达`);
          process.exitCode = 1;
        }
        recordSend('claude-wake-undelivered', { deliveryStatus: 'boundary-pending', status: wr.status, err: wr.err || null, boundaryPriority: true });
      } else {
        const unread = unreadOf(box);
        const coldOutcome = coldRes?.outcome || 'claude-cold-wake-unavailable';
        console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。`);
        console.log(`  档位: 1 档(${tierWhy})`);
        console.log(`  投递结果: 未送达(undelivered; via=${coldOutcome})`);
        console.error(`⛔ ${coldRes?.err || `1 档直发未送达(${wr.status}${wr.err ? ':' + wr.err : ''})`}`);
        recordSend(coldOutcome, {
          deliveryStatus: 'undelivered',
          status: wr.status,
          err: coldRes?.err || wr.err || null,
          desktopSessionId: resolved.desktopSessionId || null,
          boundaryPriority: false,
        });
        process.exitCode = 1; // 休眠 dead 绝不假绿
      }
    }
    return;
  }

  // === Claude 2 档: 忙时不打断留信箱；空闲且在 1h 缓存期内先探活再叫醒 ===
  if (!claudeBusy) {
    const pr = wake(line, '', true, snap, { resolved });
    if (pr.status === 'alive') {
      const wr = wake(line, `【信箱投递】发给 ${line}:\n${rowOf(m, m.text)}`, false, snap, { resolved });
      if (wr.status === 'sent') {
        const patch = { readAt: t, wakeAt: t, wakeSid: wr.sid, wakeEngine: 'claude', deliveryLevel: 2, deliveryState: 'delivered' };
        Object.assign(m, patch);
        box = updateBoxMessage(line, m.id, patch);
        log('woken', m, line, {
          sid: wr.sid,
          engine: 'claude',
          level: 2,
          steered: false,
          ...(m.by ? { lateMin: Math.round((t - m.by) / MINUTE_MS) } : {}),
        });
        const unread = unreadOf(box);
        tierWhy = `${tierWhy}；对方空闲且在 1h 缓存期内，立即叫醒`;
        console.log(`✓ 已投进「${line}」的信箱(剩余未读 ${unread.length} 条)，对方空闲且在缓存期内，已立即叫醒 Claude 会话 ${wr.sid}。`);
        console.log(`  档位: 2 档(${tierWhy})`);
        recordSend('claude-warm-woken', { sid: wr.sid });
        return;
      }
    }
    tierWhy = pr.status === 'busy'
      ? `${tierWhy}；Claude 忙时外部 UDS 无轮末排队通道，不打断当前回合，留信箱`
      : `${tierWhy}；收件会话未在线(${pr.status})，留信箱`;
  } else {
    tierWhy = `${tierWhy}；Claude 忙时外部 UDS 无轮末排队通道，不打断当前回合，留信箱并登记安全工具边界合批送达`;
  }
  if (claudeBusy || /无轮末排队通道/.test(tierWhy)) {
    const patch = { deliveryState: 'enqueued', deliveryLevel: 2, wakeSid: resolved.sessionId, wakeEngine: 'claude' };
    Object.assign(m, patch);
    box = updateBoxMessage(line, m.id, patch);
    try {
      mailBoundary.enqueueTier2Busy({
        line,
        engine: 'claude',
        sessionId: resolved.sessionId,
        msg: m,
        readBox,
        writeBox,
        now: t,
      });
    } catch (_) { /* fail-open */ }
  }
  const unread = unreadOf(box);
  const stale = unread.filter((x) => t - x.at > STALE_MS).length;
  console.log(`✓ 已投进「${line}」的信箱(未读 ${unread.length} 条)。它下次被叫醒时自动贴进去,不会为这条单独醒。`);
  console.log(`  档位: 2 档(${tierWhy})`);
  if (askId) console.log(`  最晚 ${stamp(by)} 前要;到点还没读 ⇒ 对方平时活跃才叫醒，idle 就只留信箱。中途变急 ⇒ inbox.js withdraw --to "${line}" --id ${askId},再直发。`);
  if (askId) console.log(`  ⚠ 到 ${stamp(by)} 之前「${line}」不会为这条动。他交代的事要等它的结果才能交差 ⇒ 这不是「当天内」,是「现在就要」:withdraw 后 SendMessage 直发。\n    回复和板上照实写「在 ${line} 的信箱,期限 ${stamp(by)},到点未读且对方平时活跃才叫醒」,⛔ 别写成「${line} 在做 / 等它回」。`);
  if (stale) console.log(`⚠ 它信箱里有 ${stale} 条挂满 24 小时没读 ⇒ 这条线可能停了;要它知道就 SendMessage 直发一条汇总。`);
  recordSend('claude-inbox-queued');
}

function withdraw() {
  const to = arg('--to'), id = String(arg('--id') || '').toLowerCase();
  if (!to || !/^[0-9a-f]{4}$/.test(id)) { console.error('用法:inbox.js withdraw --to "<线名>" --id a1b2'); process.exit(2); }
  const line = canonicalLine(to);
  const t = now();
  const outcome = withBoxLock(line, () => {
    const box = readBox(line);
    const hits = box.filter((m) => m.ask === id);
    const open = hits.find((m) => !m.readAt);
    if (!open) {
      const last = hits[hits.length - 1];
      if (!last) return { kind: 'missing' };
      if (last.withdrawnAt) return { kind: 'already', at: last.withdrawnAt };
      return { kind: 'read', at: last.readAt };
    }
    open.withdrawnAt = t; open.readAt = t;          // 作废 = 不再贴、不再叫醒(所有「未读」判断都只看 readAt)
    writeBox(line, box);
    return { kind: 'ok', open };
  });
  if (outcome.kind === 'missing') { console.error(`⛔ 「${line}」信箱里没有 #${id}。`); process.exit(2); }
  if (outcome.kind === 'already') { console.log(`#${id} 早已作废(${stamp(outcome.at)})。`); return; }
  if (outcome.kind === 'read') { console.error(`⛔ 对方已读到 #${id}(${stamp(outcome.at)}),作废不了 ⇒ 要改要停,SendMessage 直发告诉它。`); process.exit(2); }
  log('withdrawn', outcome.open, line);
  console.log(`✓ 已作废「${line}」信箱里的 #${id}(对方没读到)。`);
}

function list() {
  const files = boxFiles();
  if (!files.length) return console.log('信箱全空。');
  for (const f of files) {
    const items = readBox(f.replace(/\.jsonl$/, ''));
    const unread = unreadOf(items);
    console.log(`${f.replace(/\.jsonl$/, '')}:未读 ${unread.length} / 共 ${items.length}${unread.length ? ',最早 ' + stamp(unread[0].at) : ''}`);
  }
}

const quoteLineArg = (line) => (/\s/.test(line) ? JSON.stringify(line) : line);

function parseSince(spec, baseMs) {
  const s = String(spec || '').trim();
  const hm = /^(\d+(?:\.\d+)?)h$/i.exec(s);
  if (hm) {
    const hours = Number(hm[1]);
    return hours > 0 && Number.isFinite(hours) ? baseMs - hours * 3600e3 : NaN;
  }
  const md = /^(\d{2})-(\d{2})$/.exec(s);
  if (md) {
    const mon = Number(md[1]), day = Number(md[2]);
    const ref = new Date(baseMs);
    let dt = new Date(ref.getFullYear(), mon - 1, day, 0, 0, 0, 0);
    if (dt.getMonth() !== mon - 1 || dt.getDate() !== day) return NaN;
    if (dt.getTime() - baseMs > ROLL_MS) {
      dt = new Date(ref.getFullYear() - 1, mon - 1, day, 0, 0, 0, 0);
      if (dt.getMonth() !== mon - 1 || dt.getDate() !== day) return NaN;
    }
    return dt.getTime();
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (ymd) {
    const yr = Number(ymd[1]), mon = Number(ymd[2]), day = Number(ymd[3]);
    const dt = new Date(yr, mon - 1, day, 0, 0, 0, 0);
    if (dt.getFullYear() !== yr || dt.getMonth() !== mon - 1 || dt.getDate() !== day) return NaN;
    return dt.getTime();
  }
  return NaN;
}

function matchReadId(box, rawIds) {
  const matched = new Set();
  for (const raw of rawIds) {
    const q = String(raw || '').trim();
    if (!q) continue;
    const exact = box.filter((m) => m.id === q);
    if (exact.length) {
      for (const m of exact) matched.add(m);
      continue;
    }
    const codeMatch = /^#?([0-9a-f]{4})$/i.exec(q);
    if (codeMatch) {
      const code = codeMatch[1].toLowerCase();
      const primary = box.filter((m) =>
        String(m.ask || '').toLowerCase() === code ||
        String(m.id || '').toLowerCase() === code ||
        hashIds(String(m.tag || '')).includes(code) ||
        inboxReceiptIds(m.tag, String(m.text || '')).includes(code));
      const hits = primary.length ? primary : box.filter((m) => hashIds(String(m.text || '')).includes(code));
      for (const m of hits) matched.add(m);
    }
  }
  return box.filter((m) => matched.has(m));
}

function read(line, argv = process.argv.slice(3)) {
  let positional = '', all = false, peek = false, unreadOnly = false, sinceSpec;
  const ids = [];
  const usage = () => { console.error('用法:inbox.js read <线名> [--unread] [--peek] [--all] [--id <消息id或#4位编号>] [--since <MM-DD|小时数h>]'); process.exit(2); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') all = true;
    else if (a === '--peek') peek = true;
    else if (a === '--unread') unreadOnly = true;
    else if (a === '--id') {
      if (i + 1 >= argv.length) usage();
      for (const part of String(argv[++i]).split(',')) if (part.trim()) ids.push(part.trim());
    } else if (a.startsWith('--id=')) {
      for (const part of a.slice(5).split(',')) if (part.trim()) ids.push(part.trim());
    } else if (a === '--since') {
      if (i + 1 >= argv.length) usage();
      sinceSpec = argv[++i];
    } else if (a.startsWith('--since=')) {
      sinceSpec = a.slice(8);
    } else if (a.startsWith('--')) {
      usage();
    } else if (!positional) {
      positional = a;
    }
  }
  if (unreadOnly && (all || ids.length || sinceSpec !== undefined)) {
    console.error('⛔ --unread 不能与 --all / --id / --since 同时使用（仅支持单独使用或搭配 --peek）。');
    process.exit(2);
  }
  const rawLineArg = positional || line || '';
  const canonical = canonicalLine(rawLineArg);
  const box = readBox(canonical);
  const t = now();
  const lineArg = quoteLineArg(canonical);
  const readerSid = String(process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || '').trim();
  const hasTargetedBox = box.some((m) => m && (m.toSessionId || m.toTitle));
  let readSnap = null;
  let reader = { sessionId: readerSid, title: '' };
  if (hasTargetedBox) {
    readSnap = registrySnap({ includeLiveStatus: false });
    if (rawLineArg && lineRegistry.hasExplicitTargetSpec(rawLineArg)) {
      const tRes = lineRegistry.resolveTarget(rawLineArg, readSnap, { allowSelf: true });
      if (tRes.ok && tRes.target) {
        reader = { sessionId: tRes.target.sessionId, title: tRes.target.title };
      } else {
        reader = { sessionId: '', title: rawLineArg };
      }
    } else if (readerSid) {
      reader = { sessionId: readerSid, title: myTitle(readerSid, readSnap.allRaw) };
    }
  }
  const canReadMsg = (m) => !hasTargetedBox || lineRegistry.isMessageForSession(m, reader, readSnap);
  const visibleBox = ((unreadOnly || !peek) && hasTargetedBox) ? box.filter(canReadMsg) : box;
  let shown, fullBody, hidden;
  if (ids.length) {
    shown = matchReadId(peek ? box : visibleBox, ids);
    if (!shown.length) {
      console.error(`未找到匹配 --id ${ids.join(',')} 的信件。`);
      process.exitCode = 1;
      return;
    }
    fullBody = true;
    hidden = 0;
  } else if (all) {
    shown = peek ? box : visibleBox;
    fullBody = true;
    hidden = 0;
  } else if (sinceSpec !== undefined) {
    const cutoff = parseSince(sinceSpec, t);
    if (Number.isNaN(cutoff)) {
      console.error(`无法解析 --since: ${sinceSpec}（支持 MM-DD、YYYY-MM-DD 或 小时数h 如 24h）`);
      process.exit(2);
    }
    shown = visibleBox.filter((m) => m.at >= cutoff);
    fullBody = false;
    hidden = visibleBox.length - shown.length;
  } else if (unreadOnly) {
    shown = visibleBox.filter((m) => m && !m.readAt && !m.withdrawnAt);
    fullBody = false;
    hidden = 0;
  } else {
    const recent = visibleBox.filter((m) => !m.readAt || (t - m.at <= READ_WINDOW_MS) || (m.readAt && t - m.readAt <= READ_WINDOW_MS));
    shown = recent.length > READ_MAX_ITEMS ? recent.slice(-READ_MAX_ITEMS) : recent;
    fullBody = false;
    hidden = visibleBox.length - shown.length;
  }
  for (const m of shown) {
    const rawText = String(m.text || '');
    let body = rawText;
    if (!fullBody && rawText.length > READ_BODY_CAP) {
      const fullFlag = m.id ? `--id ${m.id}` : '--all';
      body = `${rawText.slice(0, READ_BODY_CAP)}…\n(正文超 ${READ_BODY_CAP} 字已截断,全文:node ~/.claude/scripts/inbox.js read ${lineArg} ${fullFlag})`;
    }
    console.log(`[${m.tag}] ${stamp(m.at)} 来自 ${m.from}${m.toTitle ? ` → ${m.toTitle}` : ''}${m.id ? ` (#${m.id})` : ''}${m.ask ? `(最晚 ${stamp(m.by)})` : ''}${m.withdrawnAt ? '(已作废)' : m.readAt ? '' : '(未读)'}\n${body}\n`);
  }
  if (unreadOnly && !shown.length) {
    console.log(visibleBox.length
      ? `无未读（另有 ${visibleBox.length} 条历史:read ${lineArg} --since 24h / --all / --id <编号>）`
      : '无未读。');
  }
  if (hidden > 0) console.log(`另有 ${hidden} 条更早的:read ${lineArg} --all 或 --id <编号>`);
  try {
    const openTodos = mailBoundary.listOpenTodosForLine({
      line: canonical,
      sessionId: reader.sessionId || readerSid,
      box,
      now: t,
    });
    if (openTodos.open.length > 0) {
      const todoText = mailBoundary.formatOpenTodosSummary(openTodos.open, canonical);
      if (todoText) console.log(`\n${todoText}`);
    }
  } catch (_) { /* fail-open */ }
  // --peek:发信方替对方看原文,不算对方读了(11-07 查出:挂满 24 小时的提醒让发信方跑 read,会把对方的信悄悄标已读)
  if (!peek) {
    const unread = unreadOf(shown).filter((m) => !m.withdrawnAt && canReadMsg(m)), observed = observeWake(box, t);
    if (unread.length || observed) {
      const unreadIds = new Set(unread.map((m) => m && m.id).filter(Boolean));
      const unreadLegacy = unread.filter((m) => m && !m.id);
      let markedCount = 0;
      withBoxLock(canonical, () => {
        const latest = readBox(canonical);
        const toMark = latest.filter((m) => m && !m.readAt && !m.withdrawnAt && (
          (m.id && unreadIds.has(m.id)) ||
          (!m.id && unreadLegacy.some((u) => u.at === m.at && u.from === m.from && u.text === m.text))
        ));
        if (toMark.length) {
          markRead(canonical, toMark, t, 'read');
          markedCount = toMark.length;
        }
        const obs = observeWake(latest, t);
        if (toMark.length || obs) writeBox(canonical, latest);
      });
      if (markedCount || unread.length) {
        try {
          mailBoundary.acknowledgeLineDelivered({
            line: canonical,
            readBox,
            deleteFallbackQueueItemForSession: deleteCodexFallbackForSession,
            queueOpsForSession: (eng, sid) => (eng === 'codex' ? mailBoundary.createCodexQueueOps(sid) : null),
            now: t,
          });
        } catch (_) { /* fail-open */ }
      }
    }
  }
}

// 叫醒一条线:交给 board.py 现成的 _wake_live_sessions / _wake_send(python 小入口;测试用 INBOX_WAKE_CMD 换成假命令)。
//   回 { status: sent|alive|busy|dead|error, sid?, err? };probe = 只看活没活着,不送。
const WAKE_PY = [
  'import sys, json',
  'd = json.load(sys.stdin); sys.path.insert(0, d["boardDir"]); import board as B',
  'live = B._wake_live_sessions(d["sessDir"]); r = {"status": "dead"}',
  'for c in d["candidates"]:',
  '    if c not in live: continue',
  '    sock, tok, st = live[c]',
  '    if st == "busy" and not d.get("steer"): r = {"status": "busy", "sid": c}',
  '    elif d.get("probe"): r = {"status": "alive", "sid": c}',
  '    else:',
  '        e = B._wake_send(sock, tok, d["text"]); r = {"status": "error" if e else "sent", "sid": c, "err": e, **({"steered": True} if st == "busy" and not e else {})}',
  '    break',
  'print(json.dumps(r))',
].join('\n');
function findCodexBin() {
  if (process.env.INBOX_CODEX_CMD) return process.env.INBOX_CODEX_CMD;
  const candidates = [
    path.join(HOME, '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* 继续找 */ }
  }
  return 'codex';
}
function encodeWsClientFrame(payloadBuf, opcode = 0x1) {
  const mask = randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function codexQueueRpcTimeoutMs() {
  const raw = Number(process.env.INBOX_CODEX_QUEUE_RPC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CODEX_QUEUE_RPC_TIMEOUT_MS;
}

function codexQueueItemText(item) {
  const inputs = Array.isArray(item?.input) ? item.input : [];
  return inputs
    .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
    .map((x) => x.text)
    .join('\n')
    .trim();
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOwnCodexQueueItem(item, line, sessionId = '') {
  const txt = codexQueueItemText(item);
  const names = lineAlias.equivalentLineNames(line);
  if (!txt || !names.length) return false;
  const sid = String(sessionId || '').trim();
  if (sid) {
    const markerRe = /\[target:([a-z0-9_-]+):([^\]]+)\]/ig;
    let mm;
    while ((mm = markerRe.exec(txt)) !== null) {
      if (String(mm[1] || '').toLowerCase() !== 'codex' || String(mm[2] || '').trim() !== sid) {
        return false;
      }
    }
  }
  return names.some((nm) => new RegExp(`^【(?:信箱投递|信箱指路|信箱待读|信箱到点|回执到了)】发给 ${escapeRegExp(nm)}(?:[:：]|\\s*\\[target:|\\(共\\s*\\d+\\s*封)`).test(txt))
    || mailBoundary.isOwnFallbackQueueItem(item, line, 'codex', sid);
}

function codexQueueUrgencyRank(entry) {
  const tag = String(entry?.tag || '');
  const lineText = String(entry?.textLine || '');
  if (
    entry?.level === 1 ||
    entry?.steer === true ||
    URGENT_TAG.test(tag) ||
    isUrgentText(lineText) ||
    /^-\s*\[急\]/.test(lineText)
  ) {
    return 0;
  }
  if (ASK_TAG.test(tag) || /^-\s*\[要你做#[0-9a-f]{4}\]/i.test(lineText)) {
    return 1;
  }
  if (isReceiptTag(tag) || /^-\s*\[回执/.test(lineText)) {
    return 2;
  }
  return 3;
}

function compareCodexQueueEntries(a, b) {
  const ra = codexQueueUrgencyRank(a);
  const rb = codexQueueUrgencyRank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) {
    const ba = Number.isFinite(a?.by) ? a.by : Infinity;
    const bb = Number.isFinite(b?.by) ? b.by : Infinity;
    if (ba !== bb) return ba - bb;
  }
  const aa = Number.isFinite(a?.at) ? a.at : 0;
  const ab = Number.isFinite(b?.at) ? b.at : 0;
  return aa - ab;
}

function parseCodexQueueEntries(text, line) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const headerRe = new RegExp(`^【(?:信箱投递|信箱指路)】发给 ${escapeRegExp(line)}[^\\n]*\\n?`);
  const body = raw.replace(headerRe, '').trim();
  if (!body) return [];
  const lines = body.split('\n');
  const blocks = [];
  for (const ln of lines) {
    if (/^-\s*\[/.test(ln)) {
      blocks.push(ln);
    } else if (blocks.length) {
      blocks[blocks.length - 1] += `\n${ln}`;
    } else {
      blocks.push(ln);
    }
  }
  return blocks.map((block, idx) => {
    const m = /^-\s*\[([^\]]+)\]/.exec(block);
    return {
      textLine: block,
      tag: m ? m[1] : '',
      at: idx,
    };
  });
}

function codexEntryIdentityKey(entry) {
  if (!entry) return '';
  if (entry.id) return `id:${entry.id}`;
  const tag = String(entry.tag || '').trim();
  const askM = ASK_TAG.exec(tag);
  if (askM) return `ask:${askM[1].toLowerCase()}`;
  const lineText = String(entry.textLine || '').trim();
  const askLineM = /^-\s*\[要你做#([0-9a-f]{4})\]/i.exec(lineText);
  if (askLineM) return `ask:${askLineM[1].toLowerCase()}`;
  if (isReceiptTag(tag) || /^-\s*\[回执/.test(lineText)) {
    const codes = hashIds(tag || lineText).sort();
    const stampM = /\b(\d{2}-\d{2}\s+\d{2}:\d{2})\b/.exec(lineText);
    if (codes.length) return `rcpt:${codes.join(',')}:${stampM ? stampM[1] : ''}`;
  }
  const headM = /^-\s*\[([^\]]+)\]\s+(\d{2}-\d{2}\s+\d{2}:\d{2})\s+来自\s+([^:(（\n]+)/.exec(lineText);
  if (headM) return `msg:${headM[1].trim()}:${headM[2].trim()}:${canonicalLine(headM[3].trim())}`;
  return `txt:${lineText}`;
}

function buildCodexShortPointer({ line, sessionId, targetTitle = '', targetEngine = 'codex', targetPlatform = '', box, newMsg, newLevel, now: nowOverride, snap = null }) {
  const t = Number.isFinite(nowOverride) ? nowOverride : now();
  const canonLine = canonicalLine(line);
  const safeBox = Array.isArray(box) ? box : [];
  const unreadMap = new Map();
  const matchesTarget = (m) => {
    if (!mailBoundary.isMessageForTarget(m, {
      line: canonLine,
      engine: targetEngine || 'codex',
      sessionId: sessionId || '',
      title: targetTitle || '',
    })) return false;
    if (m.toPlatform && targetPlatform && String(m.toPlatform).toLowerCase() !== String(targetPlatform).toLowerCase()) return false;
    if (!m.toSessionId && m.toTitle && targetTitle && snap) {
      return lineRegistry.isMessageForSession(m, { sessionId: sessionId || '', title: targetTitle }, snap);
    }
    return true;
  };
  for (const m of safeBox) {
    if (!m || !m.id || m.readAt || m.withdrawnAt) continue;
    if (!matchesTarget(m)) continue;
    if (m.deliveryLevel === 3) continue;
    unreadMap.set(m.id, m);
  }
  if (newMsg && !newMsg.readAt && !newMsg.withdrawnAt && matchesTarget(newMsg)) {
    const copy = { ...newMsg, deliveryLevel: newLevel || newMsg.deliveryLevel || 2, steer: Boolean(newMsg.steer) };
    unreadMap.set(copy.id || '__new__', copy);
  }
  const unreadMsgs = [...unreadMap.values()];
  const summary = mailBoundary.summarizeMessagePriority(unreadMsgs, t);
  const todos = sessionId
    ? mailBoundary.listOpenTodos({ line: canonLine, engine: 'codex', sessionId, box: safeBox, sync: false, now: t })
    : { open: [] };
  const text = mailBoundary.buildFallbackWakeText({
    line: canonLine,
    engine: 'codex',
    sessionId: sessionId || 'unknown',
    unreadCount: Math.max(1, summary.total),
    pendingCount: Math.max(1, summary.total),
    urgentCount: summary.urgent,
    starvingCount: summary.starving,
    askCount: summary.ask,
    receiptCodes: summary.receiptCodes,
    openTodoCount: todos.open.length,
  });
  return {
    text,
    count: Math.max(1, summary.total),
    hasUrgent: summary.urgent > 0 || Boolean(newMsg && isUrgentMessage(newMsg)),
    summary,
    openTodoCount: todos.open.length,
  };
}

function mergeCodexQueueBundle({ existingItem, line, newMsg, newLevel, newTextFallback, box }) {
  const existingId = existingItem?.id || null;
  const existingText = codexQueueItemText(existingItem);
  const entries = [];
  const seenText = new Set();
  const seenIds = new Set();
  const seenIdentity = new Set();
  const pushEntry = (e) => {
    if (!e || !e.textLine) return;
    if (e.id && seenIds.has(e.id)) return;
    const identity = codexEntryIdentityKey(e);
    if (identity && seenIdentity.has(identity)) return;
    if (seenText.has(e.textLine)) return;
    if (e.id) seenIds.add(e.id);
    if (identity) seenIdentity.add(identity);
    seenText.add(e.textLine);
    entries.push(e);
  };
  if (existingId && Array.isArray(box)) {
    for (const item of box) {
      if (!item || item.codexQueueItemId !== existingId) continue;
      if (item.readAt || item.withdrawnAt) continue; // 已读/已作废的历史信件绝不再拖回队列
      if (newMsg && item.id === newMsg.id) continue;
      pushEntry({
        id: item.id,
        tag: item.tag,
        level: item.deliveryLevel,
        steer: Boolean(item.steer),
        by: item.by,
        at: item.at,
        textLine: rowOf(item, item.text),
      });
    }
  }
  // 仅当旧条目不是短指针时才解析其未读子项，并跳过 box 中已确认已读的条目
  if (!/^【(?:信箱待读|信箱指路)】/.test(existingText)) {
    const readAskCodes = new Set(
      (Array.isArray(box) ? box : [])
        .filter((x) => x && (x.readAt || x.withdrawnAt) && x.ask)
        .map((x) => String(x.ask).toLowerCase())
    );
    for (const parsed of parseCodexQueueEntries(existingText, line)) {
      const askM = ASK_TAG.exec(String(parsed.tag || ''));
      if (askM && readAskCodes.has(askM[1].toLowerCase())) continue;
      pushEntry(parsed);
    }
  }
  if (newMsg) {
    pushEntry({
      id: newMsg.id,
      tag: newMsg.tag,
      level: newLevel,
      steer: Boolean(newMsg.steer),
      by: newMsg.by,
      at: newMsg.at,
      textLine: rowOf(newMsg, newMsg.text),
    });
  } else if (newTextFallback) {
    for (const parsed of parseCodexQueueEntries(newTextFallback, line)) {
      pushEntry(parsed);
    }
  }
  entries.sort(compareCodexQueueEntries);
  const hasUrgent = entries.some((e) => codexQueueUrgencyRank(e) === 0);
  const text = entries.length <= 1
    ? `【信箱投递】发给 ${line}:\n${entries[0]?.textLine || ''}`
    : `【信箱投递】发给 ${line}(共 ${entries.length} 封，按急缓排序):\n${entries.map((e) => e.textLine).join('\n')}`;
  return { text, count: entries.length, hasUrgent, entries };
}

function hasCodexSqliteQueuedItems(codexHome, sid) {
  if (!codexHome || !sid) return false;
  const dbPath = path.join(codexHome, 'queue_1.sqlite');
  if (!fs.existsSync(dbPath)) return false;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT 1 AS ok FROM queued_items WHERE thread_id = ? LIMIT 1').get(sid);
      return Boolean(row && row.ok);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function codexSteerRpc({
  socketPath,
  remote,
  threadId,
  text,
  probeOnly = false,
  op = 'steer',
  queuedSubmissionId = null,
  moveToFront = false,
  matchText = '',
  timeoutMs = WAKE_TIMEOUT_MS,
}) {
  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, state: 'error', err: `${op} 超时(${timeoutMs}ms)` }), timeoutMs);
    let connectOpts, hostHeader = 'localhost', reqPath = '/';
    if (socketPath) {
      connectOpts = { path: socketPath };
    } else if (remote && /^ws:\/\//i.test(remote)) {
      try {
        const u = new URL(remote);
        connectOpts = { host: u.hostname, port: Number(u.port || 80) };
        hostHeader = u.host;
        reqPath = `${u.pathname || '/'}${u.search || ''}`;
      } catch (e) {
        return finish({ ok: false, state: 'error', err: `无法解析 remote: ${detail(e)}` });
      }
    } else {
      return finish({ ok: false, state: 'error', err: '缺少 Codex daemon socket 路径' });
    }
    const wsKey = randomBytes(16).toString('base64');
    let upgraded = false;
    let rawBuf = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];
    const pending = new Map();
    let nextId = 1;
    const sendJson = (obj) => sock.write(encodeWsClientFrame(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1));
    const rpcCall = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      sendJson({ jsonrpc: '2.0', id, method, params });
    });
    const onMessage = (str) => {
      let msg;
      try { msg = JSON.parse(str); } catch { return; }
      if (msg.id != null && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    };
    const drainFrames = () => {
      while (rawBuf.length >= 2) {
        const fin = (rawBuf[0] & 0x80) !== 0;
        const opcode = rawBuf[0] & 0x0f;
        const masked = (rawBuf[1] & 0x80) !== 0;
        let len = rawBuf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rawBuf.length < 4) return;
          len = rawBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rawBuf.length < 10) return;
          len = Number(rawBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (rawBuf.length < offset + maskLen + len) return;
        let payload = rawBuf.subarray(offset + maskLen, offset + maskLen + len);
        if (masked) {
          const mask = rawBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(len);
          for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        rawBuf = rawBuf.subarray(offset + maskLen + len);
        if (opcode === 0x8) {
          return finish({ ok: false, state: 'error', err: 'Codex daemon 关闭了 WebSocket 连接' });
        }
        if (opcode === 0x9) {
          try { sock.write(encodeWsClientFrame(payload, 0xa)); } catch {}
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) { onMessage(payload.toString('utf8')); }
          else { fragOpcode = opcode; fragChunks = [payload]; }
        } else if (opcode === 0x0 && fragOpcode) {
          fragChunks.push(payload);
          if (fin) {
            const joined = Buffer.concat(fragChunks);
            fragOpcode = 0; fragChunks = [];
            onMessage(joined.toString('utf8'));
          }
        }
      }
    };
    sock = net.createConnection(connectOpts, () => {
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n`
        + `Host: ${hostHeader}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${wsKey}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    sock.on('error', (e) => finish({ ok: false, state: 'error', err: detail(e) }));
    sock.on('close', () => {
      if (!done) finish({ ok: false, state: 'error', err: 'Codex daemon 连接提前断开' });
    });
    sock.on('data', async (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!upgraded) {
        const sep = rawBuf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const head = rawBuf.subarray(0, sep).toString('utf8');
        rawBuf = rawBuf.subarray(sep + 4);
        if (!/^HTTP\/1\.1 101\b/i.test(head)) {
          return finish({ ok: false, state: 'error', err: `WebSocket 握手失败: ${head.split('\r\n')[0]}` });
        }
        upgraded = true;
        drainFrames();
        try {
          await rpcCall('initialize', {
            clientInfo: { name: 'inbox-js', version: '1.0.0' },
            capabilities: { experimentalApi: true },
          });
          sendJson({ jsonrpc: '2.0', method: 'initialized' });
          if (op === 'queue-list') {
            const listRes = await rpcCall('thread/queue/list', { threadId });
            const items = Array.isArray(listRes?.data) ? listRes.data : [];
            return finish({ ok: true, state: 'listed', items });
          }
          if (op === 'queue-delete') {
            const delRes = await rpcCall('thread/queue/delete', { threadId, queuedSubmissionId });
            return finish({ ok: true, state: 'deleted', deleted: Boolean(delRes?.deleted) });
          }
          if (op === 'queue-update') {
            await rpcCall('thread/queue/update', {
              threadId,
              queuedSubmissionId,
              input: [{ type: 'text', text }],
            });
            let reordered = false;
            let placedFirst = false;
            let placedAfterHuman = false;
            if (moveToFront) {
              try {
                const listRes = await rpcCall('thread/queue/list', { threadId });
                const items = Array.isArray(listRes?.data) ? listRes.data : [];
                const plan = mailBoundary.reorderPreservingHuman(items, queuedSubmissionId);
                placedFirst = Boolean(plan.placedFirst);
                placedAfterHuman = Boolean(plan.placedAfterHuman);
                if (plan.changed) {
                  await rpcCall('thread/queue/reorder', {
                    threadId,
                    queuedSubmissionIds: plan.ids,
                  });
                  reordered = true;
                }
              } catch { /* reorder 失败不掩盖已完成的 update */ }
            }
            return finish({ ok: true, state: 'updated', queueItemId: queuedSubmissionId, reordered, placedFirst, placedAfterHuman });
          }
          if (op === 'queue-reorder-front') {
            const listRes = await rpcCall('thread/queue/list', { threadId });
            const items = Array.isArray(listRes?.data) ? listRes.data : [];
            const ids = items.map((x) => x?.id).filter(Boolean);
            let targetId = queuedSubmissionId;
            if (!targetId && matchText) {
              const matched = [...items].reverse().find((it) => codexQueueItemText(it) === String(matchText).trim());
              targetId = matched?.id || null;
            }
            if (!targetId && items.length) targetId = items[items.length - 1]?.id || null;
            if (!targetId || !ids.includes(targetId)) {
              return finish({ ok: false, state: 'not-found', itemsCount: ids.length });
            }
            const plan = mailBoundary.reorderPreservingHuman(items, targetId);
            if (!plan.changed) {
              return finish({
                ok: true,
                state: plan.placedFirst ? 'already-front' : 'preserved-human',
                queueItemId: targetId,
                front: Boolean(plan.placedFirst),
                placedFirst: Boolean(plan.placedFirst),
                placedAfterHuman: Boolean(plan.placedAfterHuman),
                itemsCount: ids.length,
              });
            }
            await rpcCall('thread/queue/reorder', {
              threadId,
              queuedSubmissionIds: plan.ids,
            });
            return finish({
              ok: true,
              state: 'reordered',
              queueItemId: targetId,
              front: Boolean(plan.placedFirst),
              placedFirst: Boolean(plan.placedFirst),
              placedAfterHuman: Boolean(plan.placedAfterHuman),
              itemsCount: ids.length,
            });
          }
          const readRes = await rpcCall('thread/read', { threadId, includeTurns: true });
          const thread = readRes?.thread;
          const turns = Array.isArray(thread?.turns) ? thread.turns : [];
          const activeTurn = [...turns].reverse().find((x) => x && x.status === 'inProgress' && x.id);
          if (probeOnly) {
            const st = thread?.status?.type || 'idle';
            return finish({ ok: true, state: (activeTurn || st === 'active') ? 'busy' : 'idle', turnId: activeTurn?.id || null });
          }
          if (!activeTurn) {
            const st = thread?.status?.type || 'idle';
            if (st === 'active') {
              return finish({ ok: false, state: 'error', err: '线程状态 active 但未找到 inProgress turnId' });
            }
            return finish({ ok: false, state: 'idle', status: st });
          }
          const steerRes = await rpcCall('turn/steer', {
            threadId,
            expectedTurnId: activeTurn.id,
            input: [{ type: 'text', text }],
          });
          return finish({ ok: true, state: 'steered', turnId: steerRes?.turnId || activeTurn.id });
        } catch (e) {
          return finish({ ok: false, state: 'error', err: detail(e) });
        }
      } else {
        drainFrames();
      }
    });
  });
}

function runCodexSteer({
  socketPath,
  remote,
  threadId,
  text,
  probeOnly = false,
  op = 'steer',
  queuedSubmissionId = null,
  moveToFront = false,
  matchText = '',
  timeoutMs = WAKE_TIMEOUT_MS,
}) {
  const input = JSON.stringify({
    socketPath,
    remote,
    threadId,
    text: text || '',
    probeOnly,
    op,
    queuedSubmissionId,
    moveToFront,
    matchText,
    timeoutMs,
  });
  const p = cp.spawnSync(process.execPath, [__filename, '_codex-steer'], {
    input, encoding: 'utf8', timeout: timeoutMs + 2000, killSignal: 'SIGKILL',
  });
  try {
    const line = String(p.stdout || '').trim().split('\n').pop();
    if (line) return JSON.parse(line);
  } catch { /* 下面统一报失败 */ }
  return { ok: false, state: 'error', err: detail(p.stderr || p.error || `steer 子进程退出码 ${p.status}`) };
}

function wakeCodex(resolved, text, probe, codexPaths = null, opts = {}) {
  const sid = resolved?.sessionId;
  if (!sid) return { status: 'dead', err: '缺少 Codex 线程 ID' };
  const paths = codexPaths || lineRegistry.resolveCodexPaths();
  const remote = resolved.wake?.remote || paths.remote;
  const socketPath = resolved.wake?.socketPath ?? paths.socketPath ?? '';
  const codexHome = paths.codexHome || (socketPath ? path.dirname(path.dirname(socketPath)) : '');
  const locksDir = codexHome ? path.join(codexHome, 'thread-writer-locks') : '';
  const busy = Boolean(opts.busy) || resolved.status === 'busy' || Boolean(locksDir && (fs.existsSync(path.join(locksDir, sid)) || fs.existsSync(path.join(locksDir, `${sid}.lock`))));
  const socketOk = lineRegistry.isSocketPresent(socketPath);
  if (probe) {
    if (busy) return { status: 'busy', sid };
    return socketOk ? { status: 'alive', sid } : { status: 'dead', err: `Codex daemon 不在(${socketPath || remote})` };
  }
  const bin = findCodexBin();
  const spawnEnv = { ...process.env, ...(codexHome ? { CODEX_HOME: codexHome } : {}) };
  const steer = Boolean(opts.steer);
  const line = opts.line || '';
  const box = Array.isArray(opts.box) ? opts.box : null;
  const newMsg = opts.msg || null;
  const qTimeout = codexQueueRpcTimeoutMs();
  const hasTrackedQueue = Boolean(
    hasCodexSqliteQueuedItems(codexHome, sid) ||
    (box && box.some((x) => x && x.wakeSid === sid && x.codexQueueItemId))
  );

  // 1 档(急): 永远先走 turn/steer 插队；失败(含桌面版 active writer 占着线程)回落排队时必须放到队首并明说原因
  if (steer) {
    let steerErr = '';
    let activeWriter = false;
    if (socketOk) {
      const sr = runCodexSteer({ socketPath, remote, threadId: sid, text });
      if (sr.ok && sr.state === 'steered') {
        return { status: 'sent', sid, engine: 'codex', steered: true, turnId: sr.turnId };
      }
      if (sr.state === 'idle' && busy) {
        // 本地有 writer-lock 但本机 daemon thread/read 看到 notLoaded/idle ⇒ 线程被 Codex 桌面版私有 app-server 独占
        activeWriter = true;
        steerErr = '对方被桌面版占着(active writer)';
      } else if (sr.state !== 'idle') {
        steerErr = sr.err || '未知错误';
        if (/already has an active writer/i.test(steerErr)) activeWriter = true;
      }
    } else {
      steerErr = `daemon socket 不存在(${socketPath || remote || '未配置'})`;
    }
    if (steerErr) {
      let existingItems = null;
      let ownItem = null;
      if (socketOk && (busy || hasTrackedQueue || line)) {
        const lr = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
        if (lr.ok && Array.isArray(lr.items)) {
          existingItems = lr.items;
          if (line) ownItem = existingItems.find((it) => isOwnCodexQueueItem(it, line, sid)) || null;
        }
      }
      // 队列里已有本程序排入的待发条目 ⇒ 更新为单条短指针(含实际未读数与急件优先级)，正文不再累计
      if (ownItem && socketOk) {
        const ptr = line
          ? buildCodexShortPointer({ line, sessionId: sid, targetTitle: resolved?.title, targetEngine: resolved?.engine, targetPlatform: resolved?.platform, box, newMsg, newLevel: 1 })
          : mergeCodexQueueBundle({ existingItem: ownItem, line, newMsg, newLevel: 1, newTextFallback: text, box });
        const ur = runCodexSteer({
          socketPath,
          remote,
          threadId: sid,
          op: 'queue-update',
          queuedSubmissionId: ownItem.id,
          text: ptr.text,
          moveToFront: true,
          timeoutMs: qTimeout,
        });
        if (ur.ok) {
          const placedFirst = Boolean(ur.placedFirst);
          const placedAfterHuman = Boolean(ur.placedAfterHuman);
          return {
            status: 'error',
            sid,
            engine: 'codex',
            steered: false,
            queuedOnly: true,
            steerFailed: true,
            placedFirst,
            placedAfterHuman,
            merged: true,
            mergedCount: ptr.count,
            queueItemId: ownItem.id,
            err: activeWriter
              ? (placedFirst
                ? '对方被桌面版占着,插不进当前回合,已排第一,它这轮做完先看这条（已更新单条短指针并置顶，并登记最近安全工具边界优先送达）'
                : '对方被桌面版占着,插不进当前回合,已保留人工排队首位(排在人工之后并登记最近工具边界优先送达，已更新单条短指针置顶)')
              : (placedFirst
                ? `插队失败,已排第一(${steerErr})；已更新单条短指针并置顶，只排队了,对方这一轮做完才看到（并登记最近安全工具边界优先送达）`
                : `插队失败(${steerErr})；已保留人工排队首位(排在人工之后并登记最近工具边界优先送达，已更新单条短指针置顶)`),
          };
        }
        const hasHumanBefore = Array.isArray(existingItems) && existingItems.some((it) => it && it.id !== ownItem.id && !mailBoundary.isMachineManagedQueueItem(it));
        return {
          status: 'error',
          sid,
          engine: 'codex',
          steered: false,
          queuedOnly: true,
          steerFailed: true,
          placedFirst: !hasHumanBefore,
          placedAfterHuman: hasHumanBefore,
          merged: true,
          mergedPointerOnly: true,
          mergedCount: ptr.count,
          queueItemId: ownItem.id,
          err: activeWriter
            ? '对方被桌面版占着,插不进当前回合,已复用已有单条短指针不重复排队(正文留信箱,并登记最近安全工具边界优先送达)'
            : `插队失败(${steerErr})；已复用已有单条短指针不重复排队(正文留信箱,并登记最近安全工具边界优先送达)`,
        };
      }
      const fallbackQueueText = line
        ? buildCodexShortPointer({ line, sessionId: sid, targetTitle: resolved?.title, targetEngine: resolved?.engine, targetPlatform: resolved?.platform, box, newMsg, newLevel: 1 }).text
        : text;
      const fb = cp.spawnSync(bin, ['queue', '--thread', sid, '--message', fallbackQueueText], {
        encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL', env: spawnEnv,
      });
      if (fb.status === 0) {
        let placedFirst = true;
        let placedAfterHuman = false;
        let queueItemId = null;
        if (socketOk && Array.isArray(existingItems)) {
          if (existingItems.length > 0) {
            const rr = runCodexSteer({
              socketPath,
              remote,
              threadId: sid,
              op: 'queue-reorder-front',
              matchText: fallbackQueueText,
              timeoutMs: qTimeout,
            });
            placedFirst = Boolean(rr.ok && rr.front);
            placedAfterHuman = Boolean(rr.ok && rr.placedAfterHuman);
            queueItemId = rr.queueItemId || null;
          } else {
            const lrAfter = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
            if (lrAfter.ok && Array.isArray(lrAfter.items) && lrAfter.items.length) {
              queueItemId = lrAfter.items[lrAfter.items.length - 1]?.id || null;
            }
          }
        }
        return {
          status: 'error',
          sid,
          engine: 'codex',
          steered: false,
          queuedOnly: true,
          steerFailed: true,
          placedFirst,
          placedAfterHuman,
          ...(queueItemId ? { queueItemId } : {}),
          err: activeWriter
            ? (placedFirst
              ? '对方被桌面版占着,插不进当前回合,已排第一,它这轮做完先看这条（并登记最近安全工具边界优先送达）'
              : placedAfterHuman
                ? '对方被桌面版占着,插不进当前回合,已保留人工排队首位(排在人工之后并登记最近工具边界优先送达)'
                : `对方被桌面版占着,插不进当前回合,且未能移至队首,只排队了(${steerErr})`)
            : (placedFirst
              ? `插队失败,已排第一(${steerErr})；只排队了,对方这一轮做完才看到（并登记最近安全工具边界优先送达）`
              : placedAfterHuman
                ? `插队失败(${steerErr})；已保留人工排队首位(排在人工之后并登记最近工具边界优先送达)`
                : `插队失败(${steerErr})；未能移至队首，只排队了,对方这一轮做完才看到`),
        };
      }
      return {
        status: 'error',
        sid,
        engine: 'codex',
        steered: false,
        queuedOnly: false,
        steerFailed: true,
        err: `引导失败(${steerErr})，退回排队也失败(${detail(fb.stderr || fb.error || fb.stdout).replace(/\s+/g, ' ').trim()})`,
      };
    }
  }

  // 2 档(非 steer): 对方忙或已有待发队列时，保底只更新为单条短指针，正文不再累计
  const shouldCheckMerge = Boolean(!steer && line && socketOk && (busy || hasTrackedQueue));
  if (shouldCheckMerge) {
    const lr = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
    if (lr.ok && Array.isArray(lr.items)) {
      const ownItem = lr.items.find((it) => isOwnCodexQueueItem(it, line, sid));
      if (ownItem) {
        const ptr = buildCodexShortPointer({
          line,
          sessionId: sid,
          targetTitle: resolved?.title,
          targetEngine: resolved?.engine,
          targetPlatform: resolved?.platform,
          box,
          newMsg,
          newLevel: opts.tier || 2,
        });
        const ur = runCodexSteer({
          socketPath,
          remote,
          threadId: sid,
          op: 'queue-update',
          queuedSubmissionId: ownItem.id,
          text: ptr.text,
          moveToFront: ptr.hasUrgent,
          timeoutMs: qTimeout,
        });
        if (ur.ok) {
          return {
            status: 'sent',
            sid,
            engine: 'codex',
            queuedForTurnEnd: true,
            merged: true,
            mergedCount: ptr.count,
            queueItemId: ownItem.id,
          };
        }
        // daemon 不支持改已排条目时：不再新排第二条，复用已有条目指路、正文留信箱
        return {
          status: 'sent',
          sid,
          engine: 'codex',
          queuedForTurnEnd: true,
          merged: true,
          mergedPointerOnly: true,
          mergedCount: ptr.count,
          queueItemId: ownItem.id,
        };
      }
    }
  }

  let remoteReason = '';
  if (socketOk && remote) {
    const p = cp.spawnSync(bin, ['queue', '--thread', sid, '--message', text, '--resume', '--remote', remote], {
      encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL', env: spawnEnv,
    });
    const out = `${p.stdout || ''}\n${p.stderr || ''}`;
    // 探测空闲后桌面也可能抢先接管。CLI 退出 0 只表示接受入队。
    const writerBusy = /already has an active writer/i.test(out);
    const resumeFailed = /could not resume thread/i.test(out) || writerBusy;
    const queuedOk = p.status === 0 && (!resumeFailed || (!steer && writerBusy));
    if (queuedOk) {
      let queueItemId = null;
      if (!steer && busy && socketOk && line) {
        const lrAfter = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
        if (lrAfter.ok && Array.isArray(lrAfter.items)) {
          const ownAfter = [...lrAfter.items].reverse().find((it) => isOwnCodexQueueItem(it, line, sid));
          queueItemId = ownAfter?.id || null;
        }
      }
      return {
        status: 'sent',
        sid,
        engine: 'codex',
        ...(busy || /already has an active writer/i.test(out) ? { queuedForTurnEnd: true } : {}),
        ...(queueItemId ? { queueItemId } : {}),
      };
    }
    if (p.status === 0 && resumeFailed) {
      const resumeErr = detail(p.stderr || p.stdout).replace(/\s+/g, ' ').trim();
      if (steer) {
        const isActiveWriter = /already has an active writer/i.test(out);
        let placedFirst = false;
        let placedAfterHuman = false;
        let queueItemId = null;
        let merged = false;
        let mergedCount = null;
        if (socketOk) {
          const lr = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
          if (lr.ok && Array.isArray(lr.items)) {
            const items = lr.items;
            const newItem = [...items].reverse().find((it) => codexQueueItemText(it) === String(text).trim())
              || items[items.length - 1]
              || null;
            const ownItem = line
              ? items.find((it) => it && it.id !== newItem?.id && isOwnCodexQueueItem(it, line, sid))
              : null;
            if (ownItem && newItem) {
              const ptr = line
                ? buildCodexShortPointer({ line, sessionId: sid, targetTitle: resolved?.title, targetEngine: resolved?.engine, targetPlatform: resolved?.platform, box, newMsg, newLevel: 1 })
                : mergeCodexQueueBundle({ existingItem: ownItem, line, newMsg, newLevel: 1, newTextFallback: text, box });
              const ur = runCodexSteer({
                socketPath,
                remote,
                threadId: sid,
                op: 'queue-update',
                queuedSubmissionId: ownItem.id,
                text: ptr.text,
                moveToFront: true,
                timeoutMs: qTimeout,
              });
              if (ur.ok) {
                const dr = runCodexSteer({
                  socketPath,
                  remote,
                  threadId: sid,
                  op: 'queue-delete',
                  queuedSubmissionId: newItem.id,
                  timeoutMs: qTimeout,
                });
                if (dr.ok && dr.deleted) {
                  merged = true;
                  mergedCount = ptr.count;
                  queueItemId = ownItem.id;
                  placedFirst = Boolean(ur.placedFirst);
                  placedAfterHuman = Boolean(ur.placedAfterHuman);
                }
              }
            } else if (newItem && line) {
              const ptr = buildCodexShortPointer({ line, sessionId: sid, targetTitle: resolved?.title, targetEngine: resolved?.engine, targetPlatform: resolved?.platform, box, newMsg, newLevel: 1 });
              const ur = runCodexSteer({
                socketPath,
                remote,
                threadId: sid,
                op: 'queue-update',
                queuedSubmissionId: newItem.id,
                text: ptr.text,
                moveToFront: true,
                timeoutMs: qTimeout,
              });
              if (ur.ok) {
                placedFirst = Boolean(ur.placedFirst);
                placedAfterHuman = Boolean(ur.placedAfterHuman);
                queueItemId = newItem.id;
              }
            }
            if (!merged && !placedFirst && !placedAfterHuman) {
              const rr = runCodexSteer({
                socketPath,
                remote,
                threadId: sid,
                op: 'queue-reorder-front',
                queuedSubmissionId: newItem?.id || null,
                matchText: text,
                timeoutMs: qTimeout,
              });
              if (rr.ok) {
                placedFirst = Boolean(rr.front);
                placedAfterHuman = Boolean(rr.placedAfterHuman);
                queueItemId = rr.queueItemId || newItem?.id || null;
              } else if (items.length <= 1) {
                placedFirst = true;
                queueItemId = newItem?.id || null;
              }
            }
          }
        }
        return {
          status: 'error',
          sid,
          engine: 'codex',
          steered: false,
          queuedOnly: true,
          steerFailed: true,
          placedFirst,
          placedAfterHuman,
          ...(merged ? { merged: true, mergedCount } : {}),
          ...(queueItemId ? { queueItemId } : {}),
          err: isActiveWriter
            ? (placedFirst
              ? `对方被桌面版占着,插不进当前回合,已排第一,它这轮做完先看这条${merged ? '（已合并进队首待发条目且置顶，并登记最近安全工具边界优先送达）' : '（并登记最近安全工具边界优先送达）'}`
              : placedAfterHuman
                ? `对方被桌面版占着,插不进当前回合,已保留人工排队首位(排在人工之后并登记最近工具边界优先送达${merged ? '，已合并置顶' : ''})`
                : `对方被桌面版占着,插不进当前回合,且未能移至队首,只排队了(${resumeErr})`)
            : (placedFirst
              ? `插队失败,已排第一(Codex daemon 未响应 resume:${resumeErr})；只排队了,对方这一轮做完才看到（并登记最近安全工具边界优先送达）`
              : placedAfterHuman
                ? `插队失败(Codex daemon 未响应 resume:${resumeErr})；已保留人工排队首位(排在人工之后并登记最近工具边界优先送达)`
                : `插队失败(Codex daemon 未响应 resume:${resumeErr})；未能移至队首，只排队了,对方这一轮做完才看到`),
        };
      }
      return {
        status: 'error',
        sid,
        engine: 'codex',
        queuedOnly: true,
        err: `Codex daemon 未响应 resume，已退回只排队(${resumeErr})`,
      };
    }
    remoteReason = detail(p.stderr || p.error || p.stdout || `退出码 ${p.status}`).replace(/\s+/g, ' ').trim();
  } else {
    remoteReason = `daemon socket 不存在(${socketPath || remote || '未配置'})`;
  }
  const fb = cp.spawnSync(bin, ['queue', '--thread', sid, '--message', text], {
    encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL', env: spawnEnv,
  });
  if (fb.status === 0) {
    let queueItemId = null;
    if (socketOk && line) {
      const lrAfter = runCodexSteer({ socketPath, remote, threadId: sid, op: 'queue-list', timeoutMs: qTimeout });
      if (lrAfter.ok && Array.isArray(lrAfter.items)) {
        const ownAfter = [...lrAfter.items].reverse().find((it) => isOwnCodexQueueItem(it, line, sid));
        queueItemId = ownAfter?.id || null;
      }
    }
    return {
      status: busy ? 'sent' : 'error',
      sid,
      engine: 'codex',
      ...(busy ? { queuedForTurnEnd: true } : { queuedOnly: true, err: `Codex daemon 不在(${remoteReason})，已退回只排队` }),
      ...(queueItemId ? { queueItemId } : {}),
    };
  }
  return {
    status: 'error',
    sid,
    engine: 'codex',
    queuedOnly: false,
    err: `Codex daemon 不在(${remoteReason})，退回排队也失败(${detail(fb.stderr || fb.error || fb.stdout).replace(/\s+/g, ' ').trim()})`,
  };
}
function wake(line, text, probe, registry, opts = {}) {
  const steer = Boolean(opts.steer || isUrgentText(text));
  const snap = (registry && !Array.isArray(registry) && Array.isArray(registry.lines)) ? registry : registrySnap();
  const resolved = opts.resolved || lineRegistry.resolveLine(line, snap);
  if (resolved?.engine === 'codex' && (!process.env.INBOX_WAKE_CMD || process.env.INBOX_CODEX_CMD)) {
    return wakeCodex(resolved, text, !!probe, snap.codexPaths, { ...opts, steer });
  }
  const pinClaudeTarget = Boolean(
    opts.resolved && resolved?.engine === 'claude' && resolved.sessionId
    && (opts.pinTarget || resolved.dualActive || resolved.matchedBy === 'exact-title' || resolved.matchedBy === 'normalized-title')
  );
  const candidates = pinClaudeTarget
    ? [resolved.sessionId]
    : clisOf(line, registry);
  const input = JSON.stringify({
    line,
    candidates,
    sessDir: SESS,
    boardDir: BOARD_DIR,
    text,
    probe: !!probe,
    ...(steer ? { steer: true } : {}),
  });
  const p = process.env.INBOX_WAKE_CMD
    ? cp.spawnSync(process.env.INBOX_WAKE_CMD, { shell: true, input, encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL' })
    : cp.spawnSync('python3', ['-c', WAKE_PY], { input, encoding: 'utf8', timeout: WAKE_TIMEOUT_MS, killSignal: 'SIGKILL' });
  try {
    if (p.status !== 0) throw p.error || new Error(p.stderr || '叫醒入口异常退出');
    const result = JSON.parse(String(p.stdout || '').trim().split('\n').pop());
    if (!['sent', 'alive', 'busy', 'dead', 'error'].includes(result?.status) ||
        (['sent', 'alive', 'busy'].includes(result.status) && !result.sid)) throw new Error('叫醒入口凭证不完整');
    return result;
  } catch (e) { return { status: 'error', err: detail(p.stderr || e) }; }
}
function wakeText(line, unread) {
  const asks = unread.filter(isAsk).length;
  return [`【信箱到点】发给 ${line}:有 ${unread.length} 条到期未读,其中要你做 ${asks} 条`, ...ordered(unread).map((m) => rowOf(m, m.text))].join('\n');
}

// ⭐ 1117 回执到了叫醒在等它的发起方(负责人 11-17:「我自己给你派的这个活,我现在都不知道你到底做成什么样了」)。
//   AI Harness 给状态板 / 客户项目甲-总控 派了 #9c41 #d2e6 #f19c,板上写着在等;三条回执 12:51 / 13:57 / 14:19 进了信箱,
//   没有东西叫醒它,负责人 14:2x 自己来问才看到。根因:叫不叫醒全靠回执方猜「对方在不在等」,机器不知道发起方板上有行正等着。
//   ⇒ 带编号的回执落信箱后,机器按三条判据看收件线在不在等(任一成立):
//     a. 收件线板上没做完的行,现状 / 在等里写着这个 #编号(或「回执 编号」);
//     b. 收件线板上没做完的行,在等里写着发件线线名(去掉版本号);
//     c. 收件线自己发过同号【要你做】,且不超过 3 天(信箱记录 / 它的会话转录里 SendMessage 头三行带【要你做#编号】)。
//   在等 ⇒ 1 档直达叫醒一次(叫醒语只指路,原文由信箱钩子在它醒来那一轮贴出,不另标已读);同一次派件只叫一次(按派件方+收件方+编号+派件 id 去重);
//   两档直达规则下不再对异号在等回执做 10 分钟合并;对方正在跑或未直达 ⇒ 登记安全边界保底并留给看门立即补发。都读不到 ⇒ 只进信箱、记日志。
//   板只读:board.py 的 _board_claim / _wake_pick_sid / _yours_zone_rows(⛔ 不改 board.py)。
// 依据: brief 11-17「发出不超过 3 天」—— 派活到回执超过 3 天的,多半已换棒或另有跟进,不再算在等。
const ASK_WINDOW_MS = 3 * 86400e3;
const RW_STATE = process.env.INBOX_RECEIPT_STATE || path.join(HOME, '.status-board', 'inbox-receipt-wake.json');
const RW_LOG = process.env.INBOX_RECEIPT_LOG || path.join(HOME, '.status-board', 'inbox-receipt-wake.log');
const TRANSCRIPTS = process.env.INBOX_TRANSCRIPTS_DIR || path.join(HOME, '.claude', 'projects');
function rwLoad() {
  let raw;
  try {
    try { raw = fs.readFileSync(RW_STATE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const d = raw === undefined ? {} : JSON.parse(raw);
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('不是有效的回执状态对象');
    for (const key of ['woken', 'last', 'pending']) {
      if (d[key] && (typeof d[key] !== 'object' || Array.isArray(d[key]))) throw new Error(`回执状态 ${key} 损坏`);
    }
    if (Object.values(d.pending || {}).some((items) => !Array.isArray(items))) throw new Error('合并回执待办损坏');
    incident('receipt-state', null, { label: '合并回执状态读取' });
    return { woken: d.woken || {}, last: d.last || {}, pending: d.pending || {} };
  } catch (e) {
    incident('receipt-state', `合并回执状态读取失败: ${detail(e)}`, { label: '合并回执状态读取' });
    throw e;
  }
}
function rwSave(st) {
  try {
    fs.mkdirSync(path.dirname(RW_STATE), { recursive: true });
    writeAtomic(RW_STATE, JSON.stringify(st));
    incident('receipt-state-write', null, { label: '合并回执状态写入' });
  } catch (e) {
    incident('receipt-state-write', `合并回执状态写入失败: ${detail(e)}`, { label: '合并回执状态写入' });
    throw e;
  }
}
function rwLog(rec) {
  try {
    fs.mkdirSync(path.dirname(RW_LOG), { recursive: true });
    fs.appendFileSync(RW_LOG, JSON.stringify({ ts: now(), at: stamp(now()), ...rec }) + '\n');
    incident('receipt-log', null, { label: '回执日志写入' });
  } catch (e) { incident('receipt-log', `回执日志写入失败: ${detail(e)}`, { label: '回执日志写入' }); }
}
// 收件线板上没做完的行(只读):[{board, ack, title, wait_for, why}];读不到 ⇒ null。测试用 INBOX_BOARDROWS_CMD 换成假命令。
const BOARDROWS_PY = String.raw`
import sys, json, os, glob, re
d = json.load(sys.stdin); sys.path.insert(0, d["boardDir"]); import board as B
want_set = {x for x in (d.get("aliases") or [d["line"]]) if x}; out = {"boards": [], "rows": []}
def line_of(title):
    line = str(title or "").strip()
    pairs = {"(": ")", "（": "）"}
    while line:
        version = re.search(r"v[0-9]+(?:\.[0-9]+)*$", line, flags=re.I)
        if version:
            line = line[:version.start()].rstrip()
            continue
        if line[-1] not in pairs.values():
            break
        closers = []
        for i in range(len(line) - 1, -1, -1):
            ch = line[i]
            if ch in pairs.values():
                closers.append(ch)
            elif ch in pairs:
                if pairs[ch] != closers[-1]:
                    break
                closers.pop()
                if not closers:
                    line = line[:i].rstrip()
                    break
        if closers:
            break
    return line
S = B._registry_sessions(); ctx = None; titles = {}
for f in sorted(glob.glob(os.path.join(B.BP.web_root(), "*.html"))):
    fn = os.path.basename(f)
    if fn.startswith("_"): continue
    try: src = B._read_board_path(f)
    except OSError: continue
    if "data-ack" not in src: continue
    owners = {line_of(p) for p in str(B._board_claim(f, src, sessions=S) or "").split("、") if p.strip()}
    if not owners:
        if ctx is None:
            ctx = B._wake_ctx(d.get("sessDir")); titles = B._wake_live_titles(ctx[0], ctx[1])
        sid = B._wake_pick_sid(fn, ctx[2], ctx[3], ctx[1])
        if sid: owners = {line_of(titles.get(sid))}
    if not (want_set & owners): continue
    out["boards"].append(fn)
    for r in (B._yours_zone_rows(src) or {}).get("facts") or []:
        if r.get("open"): out["rows"].append({"board": fn, "ack": r.get("ack"), "title": r.get("title"), "wait_for": r.get("wait_for") or "", "why": r.get("why") or ""})
print(json.dumps(out, ensure_ascii=False))
`;
function boardRows(line) {
  const canon = canonicalLine(line);
  const input = JSON.stringify({ line: canon, aliases: lineAlias.equivalentLineNames(canon), boardDir: BOARD_DIR, sessDir: SESS });
  const p = process.env.INBOX_BOARDROWS_CMD
    ? cp.spawnSync(process.env.INBOX_BOARDROWS_CMD, { shell: true, input, encoding: 'utf8', timeout: BOARD_TIMEOUT_MS })
    : cp.spawnSync('python3', ['-c', BOARDROWS_PY], { input, encoding: 'utf8', timeout: BOARD_TIMEOUT_MS });
  try {
    const d = JSON.parse(String(p.stdout || '').trim().split('\n').pop());
    if (p.status !== 0 || !Array.isArray(d?.rows) || !Array.isArray(d.boards)) throw new Error('板查询结果不完整');
    return { boards: d.boards, rows: d.rows };
  } catch { return { err: detail(p.stderr || p.error || '板读不到').trim() }; }
}
function lineActivity(line) {
  const { boards, err } = boardRows(line);
  if (err) return { err };
  let lastSpoke = null, problem;
  for (const board of boards) {
    const p = cp.spawnSync('python3', [path.join(BOARD_DIR, 'board.py'), 'line-active', board], {
      encoding: 'utf8', timeout: BOARD_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    const result = /^(active|idle) (\S+)$/.exec(p.stdout?.trim() || '');
    if (p.status === 0 && result?.[1] === 'active') return { active: true };
    if (p.status !== 1 || result?.[1] !== 'idle') {
      problem = detail(p.error || p.stderr || `line-active 退出码 ${p.status}`);
      continue;
    }
    const stamp = result[2];
    if (stamp !== '-' && (!lastSpoke || Date.parse(stamp) > Date.parse(lastSpoke))) lastSpoke = stamp;
  }
  return problem ? { err: problem } : { active: false, lastSpoke, boards };
}
const codeIn = (s, code) => new RegExp(`(?:#|回执\\s*)${code}(?![0-9a-z])`, 'i').test(String(s || ''));
// c 的来源二:收件线会话转录里 SendMessage 发出的【要你做#编号】(直发的不进信箱,只有转录里有)
function askInTranscripts(line, code, at, registry = null, fromLine = '') {
  const cut = at - ASK_WINDOW_MS;
  const canonLine = canonicalLine(line);
  const fromNames = fromLine && fromLine !== '(未知线)' ? lineAlias.equivalentLineNames(fromLine) : [];
  const list = Array.isArray(registry) ? registry : (registry?.allRaw || sessions());
  const clis = [...new Set(list.filter((s) => s.cli && canonicalLine(s.title) === canonLine && (s.at || 0) >= cut).map((s) => s.cli))];
  if (!clis.length) return null;
  let dirs = []; try { dirs = fs.readdirSync(TRANSCRIPTS); } catch { return null; }
  const needle = `要你做#${code}`;
  const askHeadRe = new RegExp(`【要你做#${code}】`, 'i');
  let best = null;
  for (const cli of clis) {
    for (const dd of dirs) {
      const f = path.join(TRANSCRIPTS, dd, `${cli}.jsonl`);
      let st; try { st = fs.statSync(f); } catch { continue; }
      if (st.mtimeMs < cut) continue;
      let raw; try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      if (!raw.toLowerCase().includes(needle)) continue;
      for (const l of raw.split('\n')) {
        if (!l.toLowerCase().includes(needle)) continue;
        let d; try { d = JSON.parse(l); } catch { continue; }
        const ts = Date.parse(d.timestamp || '');
        if (d.type !== 'assistant' || !(ts >= cut && ts <= at)) continue;
        for (const x of (d.message && Array.isArray(d.message.content) ? d.message.content : [])) {
          if (x.type !== 'tool_use' || !/^(?:SendMessage|.*send_message)$/.test(String(x.name || ''))) continue;
          const msg = String((x.input && (x.input.message || x.input.text || x.input.content)) || '');
          const head = msg.split('\n').map((y) => y.trim()).filter(Boolean).slice(0, 3);
          if (!head.some((y) => askHeadRe.test(y))) continue;
          const targetMatched = Boolean(fromNames.length && fromNames.some((n) => msg.includes(n) || String(x.input?.to || '').includes(n)));
          const cand = { via: 'transcript', at: ts, cli, askId: x.id || d.uuid || `ts:${ts}`, _score: targetMatched ? 1 : 0 };
          if (!best || cand._score > best._score || (cand._score === best._score && cand.at >= best.at)) best = cand;
        }
      }
    }
  }
  if (!best) return null;
  const { _score, ...res } = best;
  return res;
}
// c 的来源一:信箱里收件线发出的同号【要你做】(优先按发回执方线精确匹配最新一条)
function askInInbox(line, code, at, fromLine = '') {
  const canonLine = canonicalLine(line);
  const canonFrom = fromLine && fromLine !== '(未知线)' ? canonicalLine(fromLine) : '';
  const targets = canonFrom ? [canonFrom] : boxFiles().map((f) => f.replace(/\.jsonl$/, ''));
  let best = null;
  for (const to of targets) {
    let items;
    try { items = readBox(to); } catch { continue; }
    for (const m of items) {
      if (m.ask === code && canonicalLine(m.from) === canonLine && m.at <= at && at - m.at <= ASK_WINDOW_MS) {
        if (!best || m.at >= best.at) best = { via: 'inbox', at: m.at, to, askId: m.id || `at:${m.at}` };
      }
    }
  }
  return best;
}
function receiptAsk(to, fromLine, code, at, registry = null) {
  return askInInbox(to, code, at, fromLine) || askInTranscripts(to, code, at, registry, fromLine);
}
// 按「这次派件」构造回执叫醒去重键:派件方线(to) + 收件方线(fromLine) + 编号 + 派件信件 id(若有)
function receiptWakeKey(to, fromLine, code, ask = null) {
  const base = `${to}|${fromLine || '(未知线)'}#${code}`;
  const askId = typeof ask === 'string' ? ask : ask?.askId;
  return askId ? `${base}@${askId}` : base;
}
// 三条判据;rows = boardRows() 的结果(可预先给,回放时同一条线只读一次板)
function receiptJudge(to, fromLine, code, at, rows, registry, askOverride) {
  const r = rows || boardRows(to);
  incident(`receipt-board:${to}`, r.err ? `${to} 回执判定读板失败: ${r.err}` : null, { label: `${to} 回执判定读板` });
  const hits = [], why = [];
  if (!r.err) {
    const a = r.rows.find((x) => codeIn(x.wait_for, code) || codeIn(x.why, code));
    if (a) { hits.push('a'); why.push(`a:${a.board} ${a.ack} 写着 #${code}`); }
    const fromNames = fromLine && fromLine !== '(未知线)' ? lineAlias.equivalentLineNames(fromLine) : [];
    const b = fromNames.length && r.rows.find((x) => fromNames.some((n) => String(x.wait_for || '').includes(n)));
    if (b) { hits.push('b'); why.push(`b:${b.board} ${b.ack} 在等「${fromLine}」`); }
  }
  const c = askOverride !== undefined ? askOverride : receiptAsk(to, fromLine, code, at, registry);
  if (c) { hits.push('c'); why.push(`c:${c.via === 'inbox' ? '信箱' : '转录'}里有它 ${stamp(c.at)} 发出的【要你做#${code}】`); }
  return { hits, why, boardErr: r.err || null, boards: r.boards || [], ask: c };
}
function receiptWakeText(line, items) {
  const codes = [...new Set(items.map((x) => '#' + x.code))].join(' '), froms = [...new Set(items.map((x) => x.from))].join('、');
  return `【回执到了】发给 ${line}:你等的回执 ${codes} 到了,来自 ${froms}。去读信箱(本轮信箱钩子会贴出原文;没贴全 node ~/.claude/scripts/inbox.js read "${line}"),把结果报给负责人、更新板上在等它的那一行。`;
}
function receiptProblem(to, reason) {
  incident(`receipt-wake:${to}`, reason ? `${to} 回执叫醒: ${reason}` : null, { label: `${to} 回执叫醒` });
}
// 落信箱之后调;mode = auto|wake|nowake。叫醒失败与入箱结果分别记录。
function planReceiptWake(to, m, codes, mode, registry, opts = {}) {
  const canonTo = canonicalLine(to);
  const fromLine = canonicalLine(m.from);
  const isSelf = opts.targetSessionId && opts.fromSessionId
    ? (opts.targetSessionId === opts.fromSessionId)
    : (fromLine === canonTo);
  if (isSelf) return { kind: 'self-receipt', waiting: false, latestAskAt: 0 };
  if (mode === 'nowake') return { kind: 'no-wake', waiting: false, latestAskAt: 0 };
  const st = rwLoad();
  const entries = (codes.length ? codes : [m.id]).map((code) => {
    const ask = codes.length ? receiptAsk(to, fromLine, code, m.at, registry) : null;
    return { code, ask, wakeKey: receiptWakeKey(to, fromLine, code, ask) };
  });
  const remaining = entries.filter((e) => !st.woken[e.wakeKey]);
  if (!remaining.length) return { kind: 'already', waiting: false, st, entries, remaining, latestAskAt: 0 };
  if (mode === 'wake') {
    const latestAskAt = Math.max(0, ...remaining.map((e) => Number(e.ask?.at || 0)));
    return { kind: 'waiting', waiting: true, st, entries, remaining, eligible: remaining, why: [], hits: ['--wake'], latestAskAt };
  }
  const rows = boardRows(to);
  const judged = remaining.map((e) => ({ ...e, ...receiptJudge(to, fromLine, e.code, m.at, rows, registry, e.ask) }));
  const waiting = judged.filter((j) => j.hits.length);
  if (!waiting.length) return { kind: 'not-waiting', waiting: false, st, entries, remaining, rows, latestAskAt: 0 };
  const why = [...new Set(waiting.flatMap((j) => j.why))];
  const hits = [...new Set(waiting.flatMap((j) => j.hits))];
  const latestAskAt = Math.max(0, ...waiting.map((j) => Number(j.ask?.at || 0)));
  return { kind: 'waiting', waiting: true, st, entries, remaining, eligible: waiting, why, hits, rows, latestAskAt };
}

function finalizeTier3Receipt(to, m, codes, plan, { degradedFromCache = false, requestedLevel = null, elapsedIdle = Infinity } = {}) {
  const fromLine = canonicalLine(m.from);
  const base = { code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to, msg: m.id };
  if (!plan || plan.kind === 'error') {
    const errMsg = plan?.err || '回执状态未知';
    rwLog({ ...base, result: 'error', err: errMsg });
    receiptProblem(to, `判断或叫醒失败: ${errMsg}`);
    return '判断在不在等或叫醒时出错,回执已进信箱。';
  }
  if (plan.kind === 'self-receipt') {
    rwLog({ ...base, result: 'self-receipt' });
    return '自发自收,只进了信箱。';
  }
  if (plan.kind === 'no-wake') {
    rwLog({ ...base, result: 'no-wake' });
    return '--no-wake:没叫醒,只进了信箱。';
  }
  if (plan.kind === 'already') {
    rwLog({ ...base, result: 'already' });
    return `#${codes.join(' #')} 已因回执叫醒过对方一次,这次只进了信箱。`;
  }
  if (degradedFromCache) {
    rwLog({
      ...base,
      hits: plan.hits || [],
      why: plan.why || [],
      result: 'cache-expired-tier3',
      idleMin: Number.isFinite(elapsedIdle) ? Math.floor(elapsedIdle / MINUTE_MS) : null,
    });
    return '对方在等,但空闲超过缓存时长,退 3 档:只进了信箱,不冷启动叫醒。';
  }
  if (requestedLevel === 3 && plan.waiting) {
    rwLog({ ...base, hits: plan.hits || [], why: plan.why || [], result: 'level-3' });
    return '--level 3:只进了信箱,不叫醒。';
  }
  const rem = plan.remaining || [];
  rwLog({ ...base, hits: [], result: 'not-waiting', boardErr: plan.rows?.err || undefined });
  return `对方没在等(板上没有行在等 #${rem.map((e) => e.code).join(' #')} / 「${fromLine}」,也查不到它发过这些编号${plan.rows?.err ? ';板这一次没读到' : ''}),只进了信箱。`;
}

function executeReceiptWake(to, m, codes, mode, registry, plan, opts = {}) {
  const t = now(), fromLine = canonicalLine(m.from);
  const steer = Boolean(opts.steer || isUrgentMessage(m));
  const base = { code: codes[0] || null, ...(codes.length > 1 ? { codes } : {}), from: fromLine, to, msg: m.id };
  if (plan?.kind === 'self-receipt') { rwLog({ ...base, result: 'self-receipt' }); return '自发自收,只进了信箱。'; }
  const st = plan?.st || rwLoad();
  let eligible = plan?.eligible;
  let why = plan?.why || [];
  let hits = plan?.hits || [];
  if (!eligible?.length) {
    if (!opts.forceEligible) return finalizeTier3Receipt(to, m, codes, plan);
    eligible = (plan?.remaining?.length ? plan.remaining : (codes.length ? codes : [m.id]).map((code) => ({
      code,
      wakeKey: receiptWakeKey(to, fromLine, code, null),
    })));
    hits = [steer ? '--level=1' : '--level=2'];
    why = [];
  }
  const items = eligible.map(({ code, wakeKey }) => ({
    code,
    from: fromLine,
    msg: m.id,
    at: t,
    wakeKey,
    ...(steer ? { steer: true } : {}),
    ...(m.toSessionId ? { toSessionId: m.toSessionId } : {}),
    ...(m.toTitle ? { toTitle: m.toTitle } : {}),
    ...(m.toEngine ? { toEngine: m.toEngine } : {}),
    ...(m.toPlatform ? { toPlatform: m.toPlatform } : {}),
  }));
  const snooze = () => {
    const list = (st.pending[to] ||= []);
    const seenKeys = new Set(list.map((x) => x.wakeKey || receiptWakeKey(to, lineOf(x.from), x.code)));
    for (const it of items) {
      if (!seenKeys.has(it.wakeKey)) { list.push(it); seenKeys.add(it.wakeKey); }
    }
    rwSave(st);
  };
  const r = wake(to, receiptWakeText(to, items), false, registry, {
    steer,
    ...(opts.resolved ? { resolved: opts.resolved } : {}),
    ...(opts.box ? { line: to, msg: m, box: opts.box } : {}),
  });
  if (opts.outResult && typeof opts.outResult === 'object') opts.outResult.wake = r;
  if (r.status === 'sent') {
    for (const { wakeKey } of eligible) st.woken[wakeKey] = t;
    st.last[to] = t; rwSave(st);
    rwLog({ ...base, hits, why, result: 'woken', sid: r.sid, ...(r.steered ? { steered: true, turnId: r.turnId } : {}) });
    receiptProblem(to, null);
    const label = mode === 'wake' ? '--wake' : (why.join(';') || hits.join(';'));
    return r.steered
      ? `已通过 turn/steer 引导插进对方当前回合(${label})。`
      : `已叫醒对方(${label})。`;
  }
  if (r.status === 'busy') {
    snooze();
    rwLog({ ...base, hits, why, result: 'busy-pending', sid: r.sid });
    return `对方在等,但它正在跑 ⇒ 已登记边界保底并交给看门,待空闲或下一安全边界立即送达。`;
  }
  if (r.queuedOnly) {
    rwLog({ ...base, hits, why, result: 'queued-only', sid: r.sid, err: r.err || undefined });
    return r.err || '对方在忙,插不进当前回合,已排入唯一保底队列并登记最近安全工具边界优先送达。';
  }
  rwLog({ ...base, hits, why, result: r.status === 'dead' ? 'dead' : 'error', err: r.err || undefined });
  receiptProblem(to, `#${eligible.map((e) => e.code).join(' #')} ${r.status} ${r.err || ''}`);
  return `对方在等,但没开着 / 叫不醒(${r.status}${r.err ? ':' + r.err : ''}),只进了信箱,它下次醒来贴。`;
}

function receiptWake(to, m, codes, mode, registry, opts = {}) {
  const plan = planReceiptWake(to, m, codes, mode, registry);
  if (!plan.waiting) return finalizeTier3Receipt(to, m, codes, plan);
  return executeReceiptWake(to, m, codes, mode, registry, plan, opts);
}
function messageTargetBucket(m) {
  const sessionId = String(m?.toSessionId || '').trim();
  const title = String(m?.toTitle || '').trim();
  const version = lineRegistry.extractVersion(title) || '';
  const engine = String(m?.toEngine || '').trim().toLowerCase();
  const platform = String(m?.toPlatform || '').trim().toLowerCase();
  const targeted = Boolean(sessionId || title || engine || platform);
  const key = sessionId
    ? `sid:${sessionId}`
    : targeted
      ? `spec:${lineRegistry.normalizeTitle(title)}|v:${version}|e:${engine}|p:${platform}`
      : 'untargeted';
  return { key, sessionId, title, version, engine, platform, targeted };
}

function resolveBucketTarget(line, bucket, snap) {
  const allActive = Array.isArray(snap?.allActive) ? snap.allActive : [];
  const canon = canonicalLine(line);
  if (bucket.sessionId) {
    const matched = allActive.find((s) =>
      s &&
      s.sessionId === bucket.sessionId &&
      (!bucket.engine || String(s.engine || '').toLowerCase() === bucket.engine) &&
      (!bucket.platform || !s.platform || String(s.platform || '').toLowerCase() === bucket.platform)
    );
    if (matched) return { resolved: matched, reason: null, delegateToWakeCmd: false };
    return { resolved: null, reason: 'target-session-inactive', delegateToWakeCmd: false };
  }
  if (bucket.targeted) {
    const candidates = allActive.filter((s) => {
      if (!s || canonicalLine(s.line || s.title) !== canon) return false;
      if (bucket.engine && String(s.engine || '').toLowerCase() !== bucket.engine) return false;
      if (bucket.platform && s.platform && String(s.platform || '').toLowerCase() !== bucket.platform) return false;
      if (bucket.version && lineRegistry.extractVersion(s.title) !== bucket.version) return false;
      if (bucket.title && !bucket.version && lineRegistry.normalizeTitle(s.title) !== lineRegistry.normalizeTitle(bucket.title)) return false;
      return true;
    });
    if (candidates.length === 1) return { resolved: candidates[0], reason: null, delegateToWakeCmd: false };
    if (candidates.length > 1 && bucket.title) {
      const exact = candidates.filter((s) => lineRegistry.normalizeTitle(s.title) === lineRegistry.normalizeTitle(bucket.title));
      if (exact.length === 1) return { resolved: exact[0], reason: null, delegateToWakeCmd: false };
    }
    return { resolved: null, reason: candidates.length > 1 ? 'ambiguous-target' : 'target-not-found', delegateToWakeCmd: false };
  }
  const tRes = lineRegistry.resolveTarget(line, snap, { strictDualActive: true, allowSelf: true });
  if (tRes.ok && tRes.target) return { resolved: tRes.target, reason: null, delegateToWakeCmd: false };
  if (!tRes.ok && tRes.errorCode === 'DUAL_ACTIVE_CONFLICT') {
    return { resolved: null, reason: 'dual-active-conflict', delegateToWakeCmd: false };
  }
  if (process.env.INBOX_WAKE_CMD) {
    return { resolved: null, reason: null, delegateToWakeCmd: true };
  }
  return { resolved: null, reason: tRes.errorCode || 'target-not-found', delegateToWakeCmd: false };
}

function isCodexSessionBusy(resolved, snap) {
  if (!resolved || resolved.engine !== 'codex') return false;
  if (resolved.status === 'busy' || hasCodexWriterLock(resolved, snap?.codexPaths)) return true;
  const socketPath = resolved?.wake?.socketPath ?? snap?.codexPaths?.socketPath ?? '';
  const remote = resolved?.wake?.remote || snap?.codexPaths?.remote;
  if (socketPath && lineRegistry.isSocketPresent(socketPath)) {
    const probeRes = runCodexSteer({ socketPath, remote, threadId: resolved.sessionId, probeOnly: true });
    if (probeRes.state === 'busy') return true;
  }
  return false;
}

function messageBelongsToBucket(m, bucket, resolved, snap, isPrimaryTarget) {
  if (!m || m.withdrawnAt) return false;
  const targetSid = resolved?.sessionId || bucket.sessionId || '';
  const targetTitle = resolved?.title || bucket.title || '';
  const targetEngine = resolved?.engine || bucket.engine || '';
  const targetPlatform = resolved?.platform || bucket.platform || '';
  if (m.toSessionId) {
    return Boolean(targetSid && m.toSessionId === targetSid);
  }
  if (m.toEngine && targetEngine && String(m.toEngine).toLowerCase() !== String(targetEngine).toLowerCase()) {
    return false;
  }
  if (m.toPlatform && targetPlatform && String(m.toPlatform).toLowerCase() !== String(targetPlatform).toLowerCase()) {
    return false;
  }
  if (m.toTitle) {
    const mVer = lineRegistry.extractVersion(m.toTitle);
    const tVer = lineRegistry.extractVersion(targetTitle) || bucket.version;
    if (mVer && tVer && mVer !== tVer) return false;
    if (targetTitle && !lineRegistry.isMessageForSession(m, { sessionId: targetSid, title: targetTitle }, snap)) {
      return false;
    }
    if (!targetTitle && bucket.title && lineRegistry.normalizeTitle(m.toTitle) !== lineRegistry.normalizeTitle(bucket.title)) {
      return false;
    }
    return true;
  }
  if (bucket.targeted && !isPrimaryTarget) {
    return false;
  }
  return true;
}

// 看门每轮:正在跑或历史遗留待补发的回执,只要还没读即立即可试 ⇒ 一次叫醒(不再 10 分钟节流)
function receiptDue(dry, snap = null) {
  const st = rwLoad(), t = now();
  let dirty = false;
  let activeSnap = snap;
  const getSnap = () => (activeSnap ||= registrySnap({ includeLiveStatus: true }));
  for (const to of Object.keys(st.pending)) {
    let box;
    try { box = readBox(to); } catch (e) { noteDueFailure(e); continue; }
    const unreadById = new Map(unreadOf(box).filter((m) => !m.withdrawnAt).map((m) => [m.id, m]));
    const seenKeys = new Set();
    const left = (st.pending[to] || []).filter((x) => {
      const wakeKey = x.wakeKey || receiptWakeKey(to, lineOf(x.from), x.code);
      const msg = unreadById.get(x.msg);
      if (!msg || st.woken[wakeKey]) return false;
      if (!isValidPendingReceiptCode(msg, x.code)) return false;
      if (canonicalLine(x.from) === canonicalLine(to)) {
        if (!dry) rwLog({ code: x.code, from: to, to, msg: x.msg, result: 'self-receipt' });
        return false;
      }
      if (seenKeys.has(wakeKey)) return false;
      seenKeys.add(wakeKey);
      return true;
    });
    if (left.length !== (st.pending[to] || []).length) { dirty = true; }
    if (!left.length) { delete st.pending[to]; dirty = true; continue; }

    const buckets = new Map();
    for (const x of left) {
      const msg = unreadById.get(x.msg);
      const b = messageTargetBucket(msg || x);
      if (!buckets.has(b.key)) buckets.set(b.key, { bucket: b, items: [] });
      buckets.get(b.key).items.push(x);
    }

    const remainingPending = [];
    for (const { bucket, items: bucketItems } of buckets.values()) {
      const lastKey = bucket.targeted ? `${to}::${bucket.key}` : to;
      const codes = [...new Set(bucketItems.map((x) => '#' + x.code))].join(' ');
      if (dry) {
        console.log(`[dry] ${to} → 会因待补发回执 ${codes} 叫醒一次`);
        remainingPending.push(...bucketItems);
        continue;
      }
      const currentSnap = getSnap();
      const targetRes = resolveBucketTarget(to, bucket, currentSnap);
      const resolved = targetRes.resolved;
      const steer = true;
      let r;
      if (!resolved && !targetRes.delegateToWakeCmd) {
        r = { status: 'dead', err: targetRes.reason || 'target-not-found' };
      } else {
        const firstMsg = unreadById.get(bucketItems[0].msg) || null;
        const codexBusy = resolved?.engine === 'codex' && isCodexSessionBusy(resolved, currentSnap);
        const wakePayloadText = receiptWakeText(to, bucketItems);
        r = wake(to, wakePayloadText, false, currentSnap, {
          ...(resolved ? { resolved, pinTarget: Boolean(bucket.targeted) } : {}),
          steer,
          busy: codexBusy,
          tier: 1,
          line: to,
          msg: firstMsg,
          box,
        });
      }
      if (r.status === 'busy') {
        console.log(`${to} → 回执 ${codes} 先不叫:正在跑`);
        remainingPending.push(...bucketItems);
        continue;
      }
      if ((r.status === 'sent' || r.queuedOnly) && (r.queuedForTurnEnd || r.queuedOnly || r.mergedPointerOnly)) {
        const sid = r.sid || resolved?.sessionId || '';
        for (const x of bucketItems) {
          const msg = unreadById.get(x.msg);
          if (msg && sid) {
            try {
              mailBoundary.queueUrgentFallback({
                line: to,
                engine: 'codex',
                sessionId: sid,
                msg,
                readBox,
                writeBox,
                now: t,
                fallbackQueueItemId: r.queueItemId || null,
              });
            } catch (_) {}
          }
          rwLog({ code: x.code, from: x.from, to, msg: x.msg, result: 'queued-only', sid });
        }
        dirty = true;
        receiptProblem(to, null);
        console.log(`… ${to} → 回执 ${codes} 对方忙/桌面独占未直达，已排保底并登记边界待达`);
        continue;
      }
      if (r.status === 'sent') {
        for (const x of bucketItems) {
          const wakeKey = x.wakeKey || receiptWakeKey(to, lineOf(x.from), x.code);
          st.woken[wakeKey] = t;
          rwLog({ code: x.code, from: x.from, to, msg: x.msg, result: 'woken-merged', sid: r.sid });
        }
        st.last[lastKey] = t;
        if (lastKey !== to) st.last[to] = t;
        dirty = true;
        receiptProblem(to, null);
        console.log(`✓ ${to} → 因回执 ${codes} 叫醒了 ${String(r.sid).slice(0, SESSION_ID_PREVIEW)}`);
        continue;
      }
      for (const x of bucketItems) rwLog({ code: x.code, from: x.from, to, msg: x.msg, result: 'merged-undeliverable', why: r.status });
      receiptProblem(to, `${codes} 合并后仍叫不醒: ${r.status} ${r.err || ''}`);
      if (r.status === 'error') {
        remainingPending.push(...bucketItems);
        continue;
      }
      dirty = true;
      console.log(`✗ ${to} → 回执 ${codes} 叫不醒(${r.status}),留在信箱`);
    }
    if (!dry) {
      if (remainingPending.length) {
        if (remainingPending.length !== (st.pending[to] || []).length) dirty = true;
        st.pending[to] = remainingPending;
      } else {
        delete st.pending[to];
        dirty = true;
      }
    }
  }
  if (dirty && !dry) rwSave(st);
}
// 回放(只读):拿收件线信箱里的真回执跑判断,模拟按派件去重(两档直达,不再 10 分钟合并);⛔ 不叫醒、不写状态、不写日志。
function receiptReplay() {
  const to = canonicalLine(arg('--to') || ''), want = String(arg('--codes') || '').toLowerCase().split(/[,\s]+/).filter(Boolean);
  if (!to) { console.error('用法:inbox.js receipt-dry --to <收件线> [--codes 9c41,d2e6]'); process.exit(2); }
  const box = readBox(to).flatMap((m) => inboxReceiptIds(m.tag, m.text).map((code) => ({ m, code })));
  const pick = want.length ? want.map((c) => box.filter((x) => x.code === c).pop()).filter(Boolean) : box.slice(-REPLAY_CAP);
  pick.sort((x, y) => x.m.at - y.m.at);
  const rows = boardRows(to);
  console.log(`[dry] ${to}:板 ${rows.err ? '读不到(' + rows.err + ')' : (rows.boards.join('、') || '没认出') + `,没做完的行 ${rows.rows.length} 条(板是现在的样子,不是回执到达那一刻)`}`);
  const sim = { last: 0, lastMsg: null, woken: new Set() };
  for (const { m, code } of pick) {
    const fromLine = canonicalLine(m.from);
    if (fromLine === to) {
      console.log(`  #${code} ${stamp(m.at)} 来自 ${fromLine}:自发自收,只进信箱`);
      continue;
    }
    const j = receiptJudge(to, fromLine, code, m.at, rows);
    const wakeKey = receiptWakeKey(to, fromLine, code, j.ask);
    let verdict;
    if (sim.woken.has(wakeKey)) verdict = '同号已叫过,不再叫';
    else if (!j.hits.length) verdict = '不叫醒,只进信箱';
    else if (sim.lastMsg === m) { verdict = '随同一封回执一起叫醒'; sim.woken.add(wakeKey); }
    else { verdict = '叫醒'; sim.last = m.at; sim.lastMsg = m; sim.woken.add(wakeKey); }
    console.log(`  #${code} ${stamp(m.at)} 来自 ${fromLine}:命中 ${j.hits.join('+') || '无'} ⇒ ${verdict}${j.why.length ? '\n     ' + j.why.join('\n     ') : ''}`);
  }
  const p = wake(to, '', true);
  console.log(`  (现在 ${to} ${p.status === 'alive' ? '开着,可叫醒' : p.status === 'busy' ? '正在跑' : '没开着 / ' + p.status};只探活,没送任何东西)`);
}

// ⭐ 1115 大扫除 D3a:机器发信人(名字里带「(机器」,判法见 MACHINE_FROM)的退信 → 括号前那条线(「状态板(机器:到点该追)」→「状态板」)的信箱,一天每条收件线一条
const dayOf = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
function bounceToOwner(m, line, t, box) {
  const owner = canonicalLine(String(m.from || '').replace(/\s*[（(].*$/, '')) || '状态板';
  const key = `${line}|${dayOf(t)}`;
  const applyBounce = (sb) => {
    let b = sb.find((x) => x.bounce === key && !x.readAt);
    if (!b) {
      b = { id: `${t.toString(36)}${Math.random().toString(36).slice(2, 6)}`, at: t, from: '信箱看门', tag: '知会', fyi: true, bounce: key, asks: [], first: String(m.text || '').slice(0, BOUNCE_PREVIEW_CAP) };
      sb.push(b);
    }
    if (!b.asks.includes(m.ask)) b.asks.push(m.ask);
    b.text = `${m.from} 发给 ${line} 的 ${b.asks.map((a) => '#' + a).join(' ')} 到期了,对方没开着,送不到(机器明天还会再发)⇒ 那条线多半暂停了或没人接:`
      + `看它的板要不要标暂停(board.py pause <板>)或换主人。第一条原文:${b.first}`;
    return b.id;
  };
  if (owner === line) {
    const id = applyBounce(box);
    return { to: owner, id };
  }
  const id = withBoxLock(owner, () => {
    const sb = readBox(owner);
    const bid = applyBounce(sb);
    writeBox(owner, sb);
    return bid;
  });
  return { to: owner, id };
}

function observeWake(box, t) {
  let observed = false;
  for (const m of box) {
    if (!m.dueWakeSid || m.dueSeenAt) continue;
    m.dueSeenAt = t;
    observed = true;
  }
  return observed;
}

function noteDueFailure(e) {
  console.error(`✗ 信箱看门: ${detail(e)}`);
  if (e instanceof InboxWriteError) process.exitCode = 1;
}

function bounceEvidence(message, line, boxes, listed) {
  const owner = canonicalLine(message.dueBounce?.to || message.from);
  if (!boxes.has(owner)) return listed.has(path.basename(fileOf(owner))) ? null : false;
  const outbox = boxes.get(owner);
  if (message.dueBounce) return outbox.some((b) => b.id === message.dueBounce.id);
  // 旧退信没有关联 ID，用退信原有的键或文本核对。
  return outbox.some((b) => b.from === '信箱看门' && b.at >= message.dueAt &&
    (b.bounce === `${line}|${dayOf(message.dueAt)}` && b.asks?.includes(message.ask) ||
      b.text.startsWith(`你 #${message.ask} 发给 ${line} 的那件到期了,`)));
}

function reconcileDeadlines(files, t) {
  const boxes = new Map(), listed = new Set(files), summary = [];
  for (const f of files) {
    const line = f.replace(/\.jsonl$/, '');
    try { boxes.set(line, readBox(line)); } catch { /* readBox 已登记并备份；对账不据此宣布恢复。 */ }
  }
  for (const [line, box] of boxes) {
    const gaps = [];
    for (const m of box) {
      if (!m.ask || !Number.isFinite(m.by) || m.by > t || m.withdrawnAt) continue;
      const sender = canonicalLine(m.from);
      if (!m.readAt) {
        const status = [`#${m.ask} 到期仍未读`];
        if (!sender) status.push('发件线未知');
        if (m.dueResult === 'undeliverable') {
          if (!sender) status.push('无法退信');
          else if (bounceEvidence(m, line, boxes, listed) === false) status.push('无可核实的退信凭证');
        } else if (m.dueResult === 'idle') {
          continue;  // 已按平时活跃筛选留箱。
        } else if (!m.dueWakeSid) {
          status.push('无叫醒或退信凭证');
        }
        gaps.push(status.join('，'));
      }
      // readAt 可由看门送达时写入。下轮核实际读箱/进入会话，或收到同号回执。
      if (m.dueWakeSid && m.dueAt < t && !m.dueSeenAt) {
        if (!boxes.has(sender) && listed.has(path.basename(fileOf(sender)))) continue;
        if (!boxes.get(sender)?.some((r) => canonicalLine(r.from) === canonicalLine(line) && r.at >= m.at && inboxReceiptIds(r.tag, r.text).includes(m.ask))) {
          gaps.push(`#${m.ask} 已送到会话 ${m.dueWakeSid}，没有读箱、会话进入或同号回执凭证`);
        }
      }
    }
    if (gaps.length) summary.push(`${line}：${gaps.join('；')}`);
  }
  if (summary.length || boxes.size === files.length) {
    incident('deadline-audit', summary.length ? `全机信箱到期对账：\n${summary.join('\n')}` : null,
      { label: '全机信箱到期对账', dailyFyi: true });
  }
}

function dueBoxBucket(line, box, hit, bucket, t, dry, senders, snap) {
  const targetRes = resolveBucketTarget(line, bucket, snap);
  const resolved = targetRes.resolved;
  const lineSummary = (snap?.lines || []).find((l) => l && canonicalLine(l.line) === canonicalLine(line));
  const isPrimaryTarget = Boolean(
    !bucket.targeted ||
    (resolved && lineSummary && resolved.sessionId && lineSummary.sessionId === resolved.sessionId && !lineSummary.dualActive)
  );
  const hitIdSet = new Set(hit.map((m) => m && m.id).filter(Boolean));
  const seenUnreadIds = new Set();
  const bucketUnread = [];
  for (const m of unreadOf(box)) {
    if (!m || m.withdrawnAt) continue;
    if (m.id && seenUnreadIds.has(m.id)) continue;
    if (!hitIdSet.has(m.id)) {
      if (!resolved && !targetRes.delegateToWakeCmd) continue;
      if (!messageBelongsToBucket(m, bucket, resolved, snap, isPrimaryTarget)) continue;
    }
    if (m.id) seenUnreadIds.add(m.id);
    bucketUnread.push(m);
  }
  const ids = hit.map((m) => '#' + m.ask).join(' ');
  const steer = true;
  let r;
  if (!resolved && !targetRes.delegateToWakeCmd) {
    r = { status: 'dead', err: targetRes.reason || 'target-not-found' };
  } else {
    const codexBusy = !dry && resolved?.engine === 'codex' && isCodexSessionBusy(resolved, snap);
    const wakePayloadText = wakeText(line, bucketUnread);
    r = wake(line, wakePayloadText, dry, snap, {
      ...(resolved ? { resolved, pinTarget: Boolean(bucket.targeted) } : {}),
      steer,
      busy: codexBusy,
      tier: 1,
      line,
      msg: hit[0],
      box,
    });
  }
  if (r.status === 'busy') { console.log(`${line} → 先不叫:那条线正在跑(${ids} 到期;下一轮再看)`); return; }
  if (r.status === 'sent' || r.queuedOnly || (dry && r.status === 'alive')) {
    if (dry) { console.log(`[dry] ${line} → 会叫醒 ${String(r.sid).slice(0, SESSION_ID_PREVIEW)}:${ids} 到期,连同全部未读 ${bucketUnread.length} 条一起送进去`); return; }
    const unreadIds = new Set(bucketUnread.map((m) => m && m.id).filter(Boolean));
    if (r.queuedForTurnEnd || r.queuedOnly || r.mergedPointerOnly) {
      const sid = r.sid || resolved?.sessionId || '';
      withBoxLock(line, () => {
        const latest = readBox(line);
        let dirty = false;
        for (const m of latest) {
          if (!m || m.readAt || m.withdrawnAt) continue;
          if (hitIdSet.has(m.id)) {
            m.dueAt = t; m.dueResult = 'queued-only'; if (sid) m.dueWakeSid = sid;
            m.deliveryState = 'enqueued';
            m.deliveryLevel = 1;
            if (r.queueItemId) m.codexQueueItemId = r.queueItemId;
            dirty = true;
          } else if (unreadIds.has(m.id) && m.deliveryLevel !== 3) {
            m.deliveryState = m.deliveryState || 'enqueued';
            if (r.queueItemId && !m.codexQueueItemId) m.codexQueueItemId = r.queueItemId;
            dirty = true;
          }
        }
        if (dirty) writeBox(line, latest);
      });
      if (sid) {
        for (const um of bucketUnread) {
          if (!um || um.deliveryLevel === 3) continue;
          try {
            mailBoundary.queueUrgentFallback({
              line,
              engine: 'codex',
              sessionId: sid,
              msg: um,
              readBox,
              writeBox,
              now: t,
              fallbackQueueItemId: r.queueItemId || null,
            });
          } catch (_) {}
        }
      }
      for (const m of hit) {
        log(r.queuedOnly ? 'due-queued-only' : 'woken', m, line, {
          sid,
          queuedForTurnEnd: true,
          ...(r.queuedOnly ? { queuedOnly: true } : {}),
          ...(r.queueItemId ? { queueItemId: r.queueItemId } : {}),
          lateMin: Math.round((t - m.by) / 60000),
        });
      }
      if (r.queuedOnly) {
        console.log(`… ${line} → 对方忙/桌面独占未直达，已排短指针并登记边界待达(${String(sid).slice(0, SESSION_ID_PREVIEW)}:${ids}，待读 ${bucketUnread.length} 条)`);
      } else {
        console.log(`✓ ${line} → 忙时已排短指针到 ${String(sid).slice(0, SESSION_ID_PREVIEW)}:${ids} 到期(待读 ${bucketUnread.length} 条)`);
      }
      return;
    }
    withBoxLock(line, () => {
      const latest = readBox(line);
      const otherUnread = [];
      let dirty = false;
      for (const m of latest) {
        if (!m || m.readAt || m.withdrawnAt) continue;
        if (hitIdSet.has(m.id)) {
          m.dueAt = t; m.dueResult = 'woken'; m.dueWakeSid = r.sid; m.readAt = t;
          dirty = true;
        } else if (unreadIds.has(m.id)) {
          otherUnread.push(m);
        }
      }
      if (otherUnread.length) {
        markRead(line, otherUnread, t, 'due');
        dirty = true;
      }
      if (dirty) writeBox(line, latest);
    });
    for (const m of hit) {
      log('woken', m, line, { sid: r.sid, ...(r.steered ? { steered: true, turnId: r.turnId } : {}), lateMin: Math.round((t - m.by) / 60000) });
    }
    console.log(`✓ ${line} → 叫醒了 ${String(r.sid).slice(0, SESSION_ID_PREVIEW)}:${ids} 到期,送进全部未读 ${bucketUnread.length} 条`);
    return;
  }

  const outcomes = [];
  const hitUpdates = new Map();
  const sameLineBounces = [];
  for (const m of hit) {
    const back = canonicalLine(m.from);
    if (dry) {
      outcomes.push(`#${m.ask} ${back ? `会知会发信线「${back}」` : '发信线未知，会汇总给 AI Harness'}`);
      continue;
    }
    const upd = { dueAt: t, dueResult: 'undeliverable', dueBounce: null };
    m.dueAt = t; m.dueResult = 'undeliverable';
    log('undeliverable', m, line, { why: r.status, err: r.err || undefined });
    try {
      if (MACHINE_FROM.test(String(m.from || ''))) {
        const owner = canonicalLine(String(m.from || '').replace(/\s*[（(].*$/, '')) || '状态板';
        if (owner === line) {
          sameLineBounces.push({ kind: 'machine', m, upd });
        } else {
          upd.dueBounce = bounceToOwner(m, line, t, box);
        }
      } else if (back) {
        if (back === line) {
          sameLineBounces.push({ kind: 'human', m, upd });
        } else {
          const bid = withBoxLock(back, () => {
            const sb = readBox(back);
            let bounce = sb.find((b) => b.deadlineBounceFor === m.id);
            if (!bounce) {
              bounce = { id: randomUUID(), at: t, from: '信箱看门', tag: '知会', fyi: true, deadlineBounceFor: m.id,
                text: `你 #${m.ask} 发给 ${line} 的那件到期了,对方没开着,送不到 ⇒ 你来决定直发还是告诉负责人。原文:${m.text}` };
              sb.push(bounce);
              writeBox(back, sb);
            }
            return bounce.id;
          });
          upd.dueBounce = { to: back, id: bid };
        }
        senders.add(back);
      }
      if (upd.dueBounce) m.dueBounce = upd.dueBounce;
      if (m.id) hitUpdates.set(m.id, upd);
      outcomes.push(`#${m.ask} ${upd.dueBounce || sameLineBounces.some((x) => x.m === m) ? `已知会发信线「${upd.dueBounce ? upd.dueBounce.to : line}」` : '发信线未知，将进入 AI Harness 对账汇总'}`);
    } catch (e) {
      noteDueFailure(e);
      if (m.id) hitUpdates.set(m.id, upd);
      outcomes.push(`#${m.ask} 退信失败，将进入 AI Harness 对账汇总`);
    }
  }
  if (!dry) {
    withBoxLock(line, () => {
      const latest = readBox(line);
      let dirty = false;
      for (const item of sameLineBounces) {
        if (item.kind === 'machine') {
          item.upd.dueBounce = bounceToOwner(item.m, line, t, latest);
          dirty = true;
        } else {
          let bounce = latest.find((b) => b.deadlineBounceFor === item.m.id);
          if (!bounce) {
            bounce = { id: randomUUID(), at: t, from: '信箱看门', tag: '知会', fyi: true, deadlineBounceFor: item.m.id,
              text: `你 #${item.m.ask} 发给 ${line} 的那件到期了,对方没开着,送不到 ⇒ 你来决定直发还是告诉负责人。原文:${item.m.text}` };
            latest.push(bounce);
            dirty = true;
          }
          item.upd.dueBounce = { to: line, id: bounce.id };
        }
      }
      for (const m of latest) {
        if (!m || !hitUpdates.has(m.id)) continue;
        const u = hitUpdates.get(m.id);
        m.dueAt = u.dueAt;
        m.dueResult = u.dueResult;
        if (u.dueBounce) m.dueBounce = u.dueBounce;
        dirty = true;
      }
      if (dirty) writeBox(line, latest);
    });
  }
  console.log(`${dry ? '[dry]' : '✗'} ${line} → 叫不醒(${r.status}${r.err ? ':' + r.err : ''}):${outcomes.join('；')}`);
}

function dueBox(line, box, hit, t, dry, senders, snap = null) {
  const ids = hit.map((m) => '#' + m.ask).join(' ');
  const activity = lineActivity(line);
  if (activity.err) {
    console.error(`${line} → ${ids} 到期,查不到平时活跃状态: ${activity.err};下一轮再查`);
    return;
  }
  if (!activity.active) {
    const { lastSpoke, boards } = activity;
    const reason = lastSpoke ? `最后发话 ${lastSpoke}` : boards.length ? '没有有效发话记录' : '没认出对应板';
    if (!dry) {
      const hitIds = new Set(hit.map((m) => m && m.id).filter(Boolean));
      withBoxLock(line, () => {
        const latest = readBox(line);
        let dirty = false;
        for (const m of latest) {
          if (!m || !hitIds.has(m.id) || m.readAt || m.dueAt) continue;
          m.dueAt = t;
          m.dueResult = 'idle';
          dirty = true;
        }
        if (dirty) writeBox(line, latest);
      });
      for (const m of hit) log('idle', m, line, { lastSpoke, boards });
    }
    console.log(`${dry ? '[dry] ' : ''}${line} → ${ids} 到期: idle(${reason}),只留信箱`);
    return;
  }
  const activeSnap = snap || registrySnap({ includeLiveStatus: true });
  const buckets = new Map();
  for (const m of hit) {
    const b = messageTargetBucket(m);
    if (!buckets.has(b.key)) buckets.set(b.key, { bucket: b, hits: [] });
    buckets.get(b.key).hits.push(m);
  }
  for (const { bucket, hits: bucketHits } of buckets.values()) {
    const latestBox = dry ? box : readBox(line);
    dueBoxBucket(line, latestBox, bucketHits, bucket, t, dry, senders, activeSnap);
  }
}

function due() {
  const dry = dryRun, t = now(), senders = new Set();
  const snap = registrySnap({ includeLiveStatus: true });
  let acted = 0;
  for (const f of boxFiles()) {
    const line = f.replace(/\.jsonl$/, '');
    try {
      const box = readBox(line);
      const hit = box.filter((m) => isAsk(m) && !m.readAt && !m.withdrawnAt && !m.dueAt && m.by <= t);
      if (!hit.length) continue;
      acted++;
      dueBox(line, box, hit, t, dry, senders, snap);
    } catch (e) { noteDueFailure(e); }
  }
  for (const back of senders) {
    try {
      const sb = readBox(back), unread = unreadOf(sb).filter((m) => !m.withdrawnAt && !m.toSessionId && !m.toTitle);
      const r = wake(back, wakeText(back, unread), false, snap);
      if (r.status !== 'sent') {
        console.log(`  发信线「${back}」没叫醒(${r.status}),知会留在它信箱里,下次醒来贴`);
        incident(`bounce-wake:${back}`, r.status === 'error' ? `${back} 退信已入箱，叫醒出错: ${r.err || r.status}` : null,
          { label: `${back} 退信叫醒` });
        continue;
      }
      if (!r.queuedForTurnEnd && !r.queuedOnly && !r.mergedPointerOnly) {
        const sentIds = new Set(unread.map((m) => m && m.id).filter(Boolean));
        withBoxLock(back, () => {
          const latest = readBox(back);
          const toMark = latest.filter((m) => m && !m.readAt && !m.withdrawnAt && sentIds.has(m.id));
          if (toMark.length) {
            markRead(back, toMark, t, 'due');
            writeBox(back, latest);
          }
        });
      }
      incident(`bounce-wake:${back}`, null, { label: `${back} 退信叫醒` });
      console.log(`  ✓ 叫醒了发信线「${back}」`);
    } catch (e) { noteDueFailure(e); }
  }
  if (!acted && dry) console.log('[dry] 没有到期未读的【要你做】。');
  if (!dry) {
    try {
      const fbSnap = registrySnap({ includeLiveStatus: true });
      const fbRes = mailBoundary.flushFallbackWakes({
        now: t,
        readBox,
        writeBox,
        rwLoad,
        rwSave,
        queueOpsForSession: (eng, s) => (eng === 'codex' ? mailBoundary.createCodexQueueOps(s) : null),
        wakeTarget: ({ line: wLine, engine: wEngine, sessionId: wSid, text: wText, pending: wPending }) => {
          const allActive = Array.isArray(fbSnap.allActive) ? fbSnap.allActive : (fbSnap.lines || []);
          const matched = wSid
            ? allActive.find((x) => x && x.sessionId === wSid && (!wEngine || x.engine === wEngine))
            : lineRegistry.resolveLine(wLine, fbSnap);
          if (!matched) return { status: 'dead', err: wSid ? 'target-session-inactive' : 'target-not-found' };
          const hasUrgent = Array.isArray(wPending) && wPending.some(isUrgentMessage);
          const isBusy = matched.engine === 'codex'
            ? isCodexSessionBusy(matched, fbSnap)
            : matched.status === 'busy';
          if (isBusy) return { status: 'busy', sid: matched.sessionId };
          return wake(wLine, wText, false, fbSnap, { resolved: matched, pinTarget: true, steer: hasUrgent, line: wLine });
        },
      });
      const wokenLines = (Array.isArray(fbRes) ? fbRes : (fbRes?.results || [])).filter((x) => x && (x.action === 'woken' || x.status === 'woken' || x.status === 'sent')).map((x) => x.line).filter(Boolean);
      if (wokenLines.length) {
        const st = rwLoad();
        for (const wl of wokenLines) {
          st.last[wl] = t;
          delete st.pending[wl];
        }
        rwSave(st);
      }
    } catch (_) { /* fail-open */ }
  }
  try {
    receiptDue(dry, snap);
    incident('receipt-due', null, { label: '合并回执处理' });
  } catch (e) {
    if (!alertChanges.get('receipt-state')?.problem && !alertChanges.get('receipt-state-write')?.problem) {
      incident('receipt-due', `合并回执没处理成: ${detail(e)}`, { label: '合并回执处理' });
    }
    noteDueFailure(e);
  }
  if (!dry) reconcileDeadlines(boxFiles(), t);
}

function report() {
  const since = arg('--since'), from = since ? new Date(`${since}T00:00:00`).getTime() : 0;
  let rows = [];
  try { rows = fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && r.ts >= from); } catch {}
  const key = (r) => `${r.to}#${r.id}`;
  const uniq = (ev) => [...new Map(rows.filter((r) => r.event === ev).map((r) => [key(r), r])).values()];
  const late = uniq('read').filter((r) => r.lateMin > 0);
  const lost = new Set(uniq('undeliverable').map(key));
  console.log(`【要你做】试跑${since ? '(' + since + ' 起)' : ''}:`);
  console.log(`  进信箱 ${uniq('sent').length} 条`);
  console.log(`  靠看门叫醒 ${uniq('woken').length} 条`);
  console.log(`  晚过期限才被读到 ${late.length} 条${late.map((r) => `\n    - #${r.id} ${r.from} → ${r.to},最晚 ${stamp(r.by)},${stamp(r.readAt)} 才读到(晚 ${r.lateMin} 分钟${lost.has(key(r)) ? ';送不到过' : ''})`).join('')}`);
  console.log(`  送不到 ${uniq('undeliverable').length} 条`);
}

function tokenPilotLine(input, feature) {
  if (!input.cwd) return '';
  const projects = [['客户项目甲-总控', 'Desktop/客户项目甲'], ['示例-选品', 'work/示例项目']];
  let cwd;
  try { cwd = fs.realpathSync(input.cwd); } catch { return ''; }
  for (const [line, project] of projects) {
    try {
      const root = fs.realpathSync(path.join(HOME, project));
      if (cwd !== root && !cwd.startsWith(root + path.sep)) continue;
      const local = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.local.json'), 'utf8'));
      if (local.env?.[feature] === '1') return line;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) console.error('token pilot scope:', detail(error));
    }
  }
  return '';
}

function truncatedHint(line, truncatedIds) {
  const ids = [...new Set(truncatedIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, TRUNCATED_HINT_MAX_IDS);
  const idArg = ids.length ? ` --id ${ids.join(',')}` : '';
  return `\n(没贴全:node ~/.claude/scripts/inbox.js read "${line}"${idArg})`;
}

function buildMergedMachineRow(machineNotices) {
  const displayed = [];
  const snippets = [];
  let joined = '';
  let cutOff = false;
  for (let i = 0; i < machineNotices.length; i += 1) {
    if (displayed.length >= MERGED_MACHINE_MAX_ITEMS) {
      cutOff = true;
      break;
    }
    const r = machineNotices[i];
    const snip = firstSentence(r.text, MERGED_ITEM_CAP).summary.replace(/…$/, '');
    if (displayed.length === 0) {
      joined = snip.length > MERGED_RECEIPT_CAP ? snip.slice(0, MERGED_RECEIPT_CAP) + '…' : snip;
      snippets.push(snip);
      displayed.push(r);
      if (snip.length > MERGED_RECEIPT_CAP) {
        cutOff = machineNotices.length > 1;
        break;
      }
      continue;
    }
    const candidate = `${joined}；${snip}`;
    if (candidate.length > MERGED_RECEIPT_CAP) {
      cutOff = true;
      break;
    }
    joined = candidate;
    snippets.push(snip);
    displayed.push(r);
  }
  if (cutOff && !joined.endsWith('…')) joined += '…';
  const displayedSet = new Set(displayed);
  const hidden = machineNotices.filter((r) => !displayedSet.has(r));
  const row = `\n- ${machineNotices.length} 条机器回执:${joined}`;
  return { row, displayed, hidden, cutOff: cutOff || hidden.length > 0 };
}

function prepareHookPartition(line, unread, t, opts = {}) {
  const sessionId = opts.sessionId || '';
  const ownCtx = { line, sessionId };
  const ownedUnread = (Array.isArray(unread) ? unread : []).filter((m) => failNotice.verifyTargetOwnership(m, ownCtx).ok);
  const ledgerSync = opts.ledgerSync || failNotice.syncBoxWithLedger({
    line,
    sessionId,
    box: Array.isArray(opts.box) ? opts.box : ownedUnread,
    now: t,
    inboxDir: DIR,
    persist: false,
  });
  const suppressedSeen = [];
  const activeUnread = [];
  for (const m of ownedUnread) {
    if (m.id && ledgerSync.suppressedMsgIds.has(m.id)) {
      suppressedSeen.push(m);
      continue;
    }
    activeUnread.push(m);
  }

  const failureItems = [];
  const dedupedFailSeen = [];
  const normalUnread = [];
  const seenFailTasks = new Set();
  const unresolvedByTask = new Map((ledgerSync.unresolved || []).map((u) => [u.taskKey, u]));
  for (const m of [...activeUnread].reverse()) {
    const cls = failNotice.classifyMessage(m, ownCtx);
    if (cls.isFailure && cls.taskKey) {
      if (seenFailTasks.has(cls.taskKey)) {
        dedupedFailSeen.push(m);
        continue;
      }
      seenFailTasks.add(cls.taskKey);
      const entry = unresolvedByTask.get(cls.taskKey) || {
        taskKey: cls.taskKey,
        statusLabel: cls.statusLabel,
        takeoverOwner: cls.takeoverOwner,
        deliveryVerifiedOnly: cls.deliveryVerifiedOnly,
        summary: cls.summary,
        lastFailureAt: m.at || t,
        deliveryCount: 1,
        latestMsgId: m.id || '',
        remindedCount: 0,
      };
      failureItems.push({ msg: m, entry });
    } else {
      normalUnread.push(m);
    }
  }
  failureItems.reverse();
  normalUnread.reverse();
  const unresolvedReminders = (ledgerSync.unresolved || []).filter((u) => !seenFailTasks.has(u.taskKey));
  return { ownCtx, failureItems, unresolvedReminders, normalUnread, suppressedSeen, dedupedFailSeen };
}

function pilotInbox(input, line, unread, t, opts = {}) {
  const maxChars = fyiMaxChars(PILOT_FYI_MAX_CHARS);
  const { ownCtx, failureItems, unresolvedReminders, normalUnread, suppressedSeen, dedupedFailSeen } = prepareHookPartition(line, unread, t, opts);
  const base = ordered(normalUnread);
  const isActionable = (m) => isAsk(m) || isUrgentMessage(m, ownCtx) || (m.by && m.by <= t);
  const list = [...base.filter(isActionable), ...base.filter((m) => !isActionable(m))];
  const totalCount = failureItems.length + unresolvedReminders.length + list.length;
  if (totalCount === 0) {
    return { out: '', seen: [], suppressedSeen, dedupedFailSeen, shownFailureTaskKeys: [] };
  }
  const hasFailure = failureItems.length > 0 || unresolvedReminders.length > 0;
  const hasAsk = list.some(isActionable) || hasFailure;
  let out = hasAsk
    ? `📬 信箱 ${totalCount} 条(【知会】【回执】读到即可;【要你做】要做,做完回执带编号${hasFailure ? ';失败待接手须核验接手' : ''}):`
    : `📬 信箱 ${totalCount} 条(读到即可):`;
  const machineNotices = list.filter((m) => !isActionable(m) && isMachineNotice(m, ownCtx));
  const mergeMachine = machineNotices.length >= 2;  // 依据: 同一轮至少 2 条普通成功机器回执/知会合并为一行计数 + 最多 3 条首行
  let mergedInserted = false;
  let anyTruncated = false;
  let shown = 0;  // 依据: 已展示条数初值为 0
  const seen = [];
  const shownFailureTaskKeys = [];
  const truncatedIds = [];

  for (const rem of unresolvedReminders) {
    const row = '\n' + failNotice.formatFailureAlertLine(rem);
    if (shown > 0 && out.length + row.length > HOOK_CAP) break;
    out += row;
    shown += 1;
    if (rem.taskKey) shownFailureTaskKeys.push(rem.taskKey);
  }
  for (const { msg: fm, entry } of failureItems) {
    const row = '\n' + failNotice.formatFailureAlertLine(entry);
    if (shown > 0 && out.length + row.length > HOOK_CAP) {
      if (fm.id) truncatedIds.push(fm.id);
      continue;
    }
    out += row;
    shown += 1;
    seen.push(fm);
    if (entry.taskKey) shownFailureTaskKeys.push(entry.taskKey);
  }

  for (const m of list) {
    if (mergeMachine && !isActionable(m) && isMachineNotice(m, ownCtx)) {
      if (mergedInserted) continue;
      const merged = buildMergedMachineRow(machineNotices);
      if (shown > 0 && out.length + merged.row.length > HOOK_CAP) break;
      out += merged.row;
      shown += merged.displayed.length;
      // 截断保留待读：仅把真实展示出的条目记入 seen，未展示的第 4..N 条保留未读
      seen.push(...merged.displayed);
      mergedInserted = true;
      anyTruncated = true;
      for (const r of merged.hidden) if (r.id) truncatedIds.push(r.id);
      if (!merged.hidden.length) {
        for (const r of merged.displayed) if (r.id) truncatedIds.push(r.id);
      }
      continue;
    }
    let body;
    let itemTruncated = false;
    if (isActionable(m)) {
      body = m.text;
    } else {
      const res = firstSentence(m.text, maxChars);
      body = res.summary.length > maxChars ? res.summary.slice(0, Math.max(1, maxChars - 1)) + '…' : res.summary;
      if (res.truncated || body !== m.text) itemTruncated = true;
    }
    const row = '\n' + rowOf(m, body);
    if (shown > 0 && out.length + row.length > HOOK_CAP) break;
    out += row;
    shown++;
    seen.push(m);
    if (itemTruncated) {
      anyTruncated = true;
      if (m.id) truncatedIds.push(m.id);
    }
  }
  if (shown < totalCount) {
    const seenSet = new Set(seen);
    for (const m of list) if (!seenSet.has(m) && m.id) truncatedIds.push(m.id);
  }
  if (shown < totalCount || anyTruncated) out += truncatedHint(line, truncatedIds);
  return { out, seen, suppressedSeen, dedupedFailSeen, shownFailureTaskKeys: [...new Set(shownFailureTaskKeys)] };
}

function formatHookOutput(line, unread, opts = {}) {
  const maxChars = fyiMaxChars();
  const t = Number.isFinite(opts.now) ? opts.now : now();
  const { ownCtx, failureItems, unresolvedReminders, normalUnread, suppressedSeen, dedupedFailSeen } = prepareHookPartition(line, unread, t, opts);
  const list = ordered(normalUnread);
  const totalCount = failureItems.length + unresolvedReminders.length + list.length;
  if (totalCount === 0) {
    return { out: '', seen: [], suppressedSeen, dedupedFailSeen, shownFailureTaskKeys: [] };
  }
  const hasFailure = failureItems.length > 0 || unresolvedReminders.length > 0;
  const hasAsk = list.some(isAsk) || hasFailure;
  let out = hasAsk
    ? `📬 信箱 ${totalCount} 条(【知会】【回执】读到即可;【要你做】要做,做完回执带编号${hasFailure ? ';失败待接手须核验接手' : ''}):`
    : `📬 信箱 ${totalCount} 条(读到即可):`;
  const machineNotices = list.filter((m) => isMachineNotice(m, ownCtx));
  const mergeMachine = machineNotices.length >= 2;  // 依据: 同一轮至少 2 条普通成功机器回执/知会才合并为一行计数
  let mergedInserted = false;
  let anyTruncated = false;
  let shown = 0;  // 依据: 已展示条数初值为 0
  const seen = [];
  const shownFailureTaskKeys = [];
  const truncatedIds = [];

  for (const rem of unresolvedReminders) {
    const row = '\n' + failNotice.formatFailureAlertLine(rem);
    if (shown > 0 && out.length + row.length > HOOK_CAP) break;
    out += row;
    shown += 1;
    if (rem.taskKey) shownFailureTaskKeys.push(rem.taskKey);
  }
  for (const { msg: fm, entry } of failureItems) {
    const row = '\n' + failNotice.formatFailureAlertLine(entry);
    if (shown > 0 && out.length + row.length > HOOK_CAP) {
      if (fm.id) truncatedIds.push(fm.id);
      continue;
    }
    out += row;
    shown += 1;
    seen.push(fm);
    if (entry.taskKey) shownFailureTaskKeys.push(entry.taskKey);
  }

  for (const m of list) {
    if (mergeMachine && isMachineNotice(m, ownCtx)) {
      if (mergedInserted) continue;
      const merged = buildMergedMachineRow(machineNotices);
      if (shown > 0 && out.length + merged.row.length > HOOK_CAP) break;
      out += merged.row;
      shown += merged.displayed.length;
      // 截断保留待读：仅把真实展示出的条目记入 seen，未展示或被总长截断的条目保留未读
      seen.push(...merged.displayed);
      mergedInserted = true;
      anyTruncated = true;
      for (const r of merged.hidden) if (r.id) truncatedIds.push(r.id);
      if (!merged.hidden.length) {
        for (const r of merged.displayed) if (r.id) truncatedIds.push(r.id);
      }
      continue;
    }
    let body;
    let itemTruncated = false;
    if (isAsk(m) || isUrgentMessage(m, ownCtx)) {
      body = m.text.length > ITEM_CAP ? m.text.slice(0, ITEM_CAP) + '…' : m.text;
      if (m.text.length > ITEM_CAP) itemTruncated = true;
    } else {
      const res = firstSentence(m.text, maxChars);
      body = res.summary;
      if (res.truncated) itemTruncated = true;
    }
    const row = '\n' + rowOf(m, body);
    if (shown > 0 && out.length + row.length > HOOK_CAP) break;
    out += row;
    shown++;
    seen.push(m);
    if (itemTruncated) {
      anyTruncated = true;
      if (m.id) truncatedIds.push(m.id);
    }
  }
  if (shown < totalCount) {
    const seenSet = new Set(seen);
    for (const m of list) if (!seenSet.has(m) && m.id) truncatedIds.push(m.id);
  }
  if (shown < totalCount || anyTruncated) out += truncatedHint(line, truncatedIds);
  return { out, seen, suppressedSeen, dedupedFailSeen, shownFailureTaskKeys: [...new Set(shownFailureTaskKeys)] };
}

function hook(input) {
  const files = boxFiles();
  if (!files.length) return;                         // 绝大多数时候到这里就结束:零 token
  const sid = String(input.session_id || input.sessionId || input.thread_id || input.threadId || '').trim();
  const snap = registrySnap({ includeLiveStatus: false });
  const title = myTitle(sid, snap.allRaw);
  const t = now();
  const evName = String(input.hook_event_name || '');
  if (evName === 'PostToolBatch' || evName === 'PostToolUse' || evName === 'PreToolUse') {
    let line = title ? canonicalLine(title) : '';
    if (!line && sid) {
      try {
        const st = mailBoundary.loadBoundaryState();
        const hit = Object.values(st?.targets || {}).find((e) => e && e.sessionId === sid && e.line);
        if (hit) line = canonicalLine(hit.line);
      } catch (_) {}
    }
    if (!line) return;
    const engine = typeof mailBoundary.detectBoundaryEngine === 'function'
      ? mailBoundary.detectBoundaryEngine(input, { env: process.env, snap, sessionId: sid, line })
      : (evName === 'PostToolBatch' ? 'claude' : 'codex');
    const normalizedInput = evName === 'PreToolUse'
      ? { ...input, session_id: sid, hook_event_name: 'PostToolUse' }
      : (input.session_id ? input : { ...input, session_id: sid });
    mailBoundary.deliverAtBoundary({
      input: normalizedInput,
      line,
      engine,
      sessionId: sid,
      now: t,
      readBox,
      writeBox,
      emitStdout: (payload) => {
        let finalPayload = payload;
        if (evName === 'PreToolUse') {
          try {
            const parsed = JSON.parse(payload);
            if (parsed?.hookSpecificOutput) {
              parsed.hookSpecificOutput.hookEventName = 'PreToolUse';
              finalPayload = JSON.stringify(parsed);
            }
          } catch (_) {}
        }
        process.stdout.write(finalPayload + '\n');
      },
      rwLoad,
      rwSave,
    });
    return;
  }
  if (!title) return;
  if (evName === 'UserPromptSubmit') {
    const line = canonicalLine(title);
    const box = readBox(line);
    const ledgerSync = failNotice.syncBoxWithLedger({
      line,
      sessionId: sid,
      box,
      now: t,
      inboxDir: DIR,
      persist: true,
    });
    const unread = unreadOf(box).filter((m) =>
      lineRegistry.isMessageForSession(m, { sessionId: sid, title }, snap) &&
      failNotice.verifyTargetOwnership(m, { line, sessionId: sid }).ok
    );
    const observed = observeWake(box, t);
    let openTodosBlock = '';
    try {
      const openTodos = mailBoundary.listOpenTodosForLine({ line, sessionId: sid, box, now: t });
      if (openTodos.open.length > 0) {
        openTodosBlock = mailBoundary.formatOpenTodosSummary(openTodos.open, line);
      }
    } catch (_) { /* fail-open */ }
    if (!unread.length && !ledgerSync.unresolved.length) {
      if (observed) {
        withBoxLock(line, () => {
          const latest = readBox(line);
          if (observeWake(latest, t)) writeBox(line, latest);
        });
      }
      if (openTodosBlock) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: openTodosBlock } }));
      }
      return;
    }
    const commitHookSeen = (seenList) => {
      const seenIds = new Set(seenList.map((m) => m && m.id).filter(Boolean));
      const seenLegacy = seenList.filter((m) => m && !m.id);
      let marked = 0;
      withBoxLock(line, () => {
        const latest = readBox(line);
        const toMark = latest.filter((m) => m && !m.readAt && (
          (m.id && seenIds.has(m.id)) ||
          (!m.id && seenLegacy.some((u) => u.at === m.at && u.from === m.from && u.text === m.text))
        ));
        if (toMark.length) {
          markRead(line, toMark, t, 'hook');
          marked = toMark.length;
        }
        const obs = observeWake(latest, t);
        if (toMark.length || obs) writeBox(line, latest);
      });
      return marked;
    };
    const emitHookPayload = (outText) => {
      if (!outText) return true;
      const payload = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: outText } });
      if (process.env.INBOX_HOOK_SIMULATE_STDOUT_FAIL === '1') {
        throw new Error('simulated-stdout-write-failure');
      }
      fs.writeSync(1, payload);
      return true;
    };
    const hookOpts = { sessionId: sid, box, ledgerSync, now: t };
    const formatted = tokenPilotLine(input, 'TOKEN_PILOT_INBOX') === line
      ? pilotInbox(input, line, unread, t, hookOpts)
      : formatHookOutput(line, unread, hookOpts);
    const { out, seen, suppressedSeen = [], dedupedFailSeen = [], shownFailureTaskKeys = [] } = formatted;
    const combinedOut = out && openTodosBlock ? `${out}\n\n${openTodosBlock}` : (out || openTodosBlock);
    if (combinedOut) {
      // 两阶段送达：先确保 stdout 真正送达，传送失败绝不标 readAt
      emitHookPayload(combinedOut);
    }
    const toCommit = out ? [...seen, ...suppressedSeen, ...dedupedFailSeen] : [...suppressedSeen];
    if (toCommit.length || observed) {
      commitHookSeen(toCommit);
      if (seen.length) {
        try {
          mailBoundary.acknowledgeLineDelivered({
            line,
            readBox,
            deleteFallbackQueueItemForSession: deleteCodexFallbackForSession,
            queueOpsForSession: (eng, s) => (eng === 'codex' ? mailBoundary.createCodexQueueOps(s) : null),
            now: t,
          });
        } catch (_) { /* fail-open */ }
      }
    }
    if (shownFailureTaskKeys.length > 0) {
      try { failNotice.recordReminderShown({ line, taskKeys: shownFailureTaskKeys, now: t, inboxDir: DIR }); } catch (_) {}
    }
    return;
  }
  if (evName === 'Stop' && !input.stop_hook_active) {
    const late = [];
    // 10-24 复盘:原来只认 from === 本会话标题 ⇒ 换棒后(v2.5 → v2.6)发的信、和脚本代发的「全局事实比对(AI Harness)」永远没人被提醒(眼镜总控 4 条挂了 3 天)。
    // 改成按线名比,括号里写着线名的代发信也算这条线的。
    const me = canonicalLine(title);
    const meNames = lineAlias.equivalentLineNames(me);
    const mine = (f) => !!me && (canonicalLine(f) === me || meNames.some((n) => String(f || '').includes(`(${n})`)));
    for (const f of files) {
      const line = f.replace(/\.jsonl$/, '');
      let box;
      try { box = readBox(line); } catch (e) { console.error(detail(e)); continue; }
      const candidates = box.filter((m) =>
        m && !m.readAt && !m.escalated && (t - m.at > STALE_MS) && mine(m.from) &&
        !(canonicalLine(line) === me && canonicalLine(m.from) === me && (isReceiptTag(m.tag) || inboxReceiptIds(m.tag, m.text).length))
      );
      if (!candidates.length) continue;
      let hit = 0;
      try {
        withBoxLock(line, () => {
          const latest = readBox(line);
          for (const m of latest) {
            if (m.readAt || m.escalated || !(t - m.at > STALE_MS) || !mine(m.from)) continue;
            if (canonicalLine(line) === me && canonicalLine(m.from) === me && (isReceiptTag(m.tag) || inboxReceiptIds(m.tag, m.text).length)) continue;
            m.escalated = t; hit++;
          }
          if (hit) writeBox(line, latest);
        });
      } catch (e) { console.error(detail(e)); continue; }
      if (hit) late.push(`${line} ${hit} 条`);
    }
    if (!late.length) return;
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `你投进信箱的消息挂满 24 小时没人读:${late.join('、')}。对方可能停了 ⇒ 要它知道的,用 SendMessage 直发一条汇总(node ~/.claude/scripts/inbox.js read "<线名>" --peek 看原文);不重要了就不用管。同一批只提醒这一次。`,
    }));
  }
}

function main() {
  const cmd = process.argv[2];
  if (cmd === 'send') send();
  else if (cmd === 'alert') alert();
  else if (cmd === 'withdraw') withdraw();
  else if (cmd === 'list') list();
  else if (cmd === 'read') read(process.argv[3] || '');
  else if (cmd === 'due') due();
  else if (cmd === 'reconcile-deadlines') reconcileDeadlines(boxFiles(), now());
  else if (cmd === '_codex-steer') {
    let raw = '';
    process.stdin.on('data', (c) => (raw += c));
    process.stdin.on('end', () => {
      let req;
      try { req = JSON.parse(raw || '{}'); } catch (e) {
        console.log(JSON.stringify({ ok: false, state: 'error', err: detail(e) }));
        return;
      }
      codexSteerRpc(req).then((res) => {
        console.log(JSON.stringify(res));
      }).catch((e) => {
        console.log(JSON.stringify({ ok: false, state: 'error', err: detail(e) }));
      });
    });
  }
  else if (cmd === 'wake') {   // 给别的脚本用的叫醒入口(11-14 分发员要用,免得各抄一份 WAKE_PY):--to <线> --text <文字> [--probe] [--steer];打印 JSON 结果
    const to = arg('--to'), text = arg('--text');
    if (!to || (!text && !process.argv.includes('--probe'))) { console.error('用法:inbox.js wake --to <线名> --text <文字> [--probe] [--steer]'); process.exit(2); }
    const steer = process.argv.includes('--steer') || isUrgentText(text);
    const snap = registrySnap({ includeLiveStatus: true });
    const cli = process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || '';
    const from = cli ? myTitle(cli, snap.allRaw) : '';
    const allowSelf = Boolean(lineRegistry.isMachineSender(from) || process.argv.includes('--allow-self'));
    const tRes = lineRegistry.resolveTarget(to, snap, { fromSessionId: cli, fromTitle: from, fromLine: canonicalLine(from), allowSelf, strictDualActive: true });
    if (!tRes.ok || !tRes.target) {
      console.log(JSON.stringify({ status: 'error', errorCode: tRes.errorCode, err: tRes.error, candidates: tRes.candidates || [] }));
      process.exit(1);
    }
    const isProbe = process.argv.includes('--probe');
    const explicitSteer = process.argv.includes('--steer');
    const senderSid = (cli && from) ? cli : '';
    const wakeOut = wakeActionBridge.runWakeWithActionBridge({
      text: text || '',
      probe: isProbe,
      target: tRes.target,
      snap,
      from: from || arg('--from') || '(wake)',
      senderSid,
      explicitSteer,
      now: now(),
      canonicalLine,
      readBox,
      writeBox,
      updateBoxMessage,
      withBoxLock,
      rowOf,
      wake,
      wakeCodex,
      mailBoundary,
      log,
      fallbackWake: () => wake(tRes.target.line, text || '', isProbe, snap, { steer, resolved: tRes.target }),
    });
    console.log(JSON.stringify(wakeOut));
  }
  else if (cmd === 'report') report();
  else if (cmd === 'receipt-dry') receiptReplay();
  else if (cmd === 'ack-failure') {
    const toLine = arg('--to') || arg('--line') || '';
    const taskKey = arg('--task') || '';
    const evidence = arg('--evidence') || '';
    const actor = arg('--actor') || 'main-session';
    const res = failNotice.markTakenOver({ line: toLine, taskKey, evidence, actor, now: now(), inboxDir: DIR });
    if (!res.ok) {
      console.error(`⛔ ${res.err}`);
      process.exit(2);
    }
    console.log(`✓ 已登记接手有据: ${res.key} (${res.entry.resolutionEvidence})`);
  }
  else if (cmd === 'audit-failures') {
    const toLine = canonicalLine(arg('--to') || arg('--line') || '');
    if (!toLine) {
      console.error('用法: inbox.js audit-failures --to <线名>');
      process.exit(2);
    }
    const audit = failNotice.auditHistoricalFailures({ line: toLine, box: readBox(toLine), now: now() });
    console.log(JSON.stringify(audit, null, 2));
  }
  else if (cmd === 'hook') {
    let raw = '';
    process.stdin.on('data', (c) => (raw += c));
    process.stdin.on('end', () => {
      try {
        hook(JSON.parse(raw || '{}'));
        incident('inbox-hook', null, { label: '信箱钩子' });
      } catch (e) {
        console.error(detail(e));
        if (!e.cause) incident('inbox-hook', `信箱钩子失败: ${detail(e)}`, { label: '信箱钩子' });
      }
      process.exitCode = 0;
    });
  } else { console.error('用法:inbox.js send|alert|withdraw|list|read <线名>|due [--dry]|reconcile-deadlines|report [--since YYYY-MM-DD]|receipt-dry --to <线>|hook'); process.exit(2); }
}

if (require.main === module) {
  try { main(); } catch (e) {
    if (!(e instanceof InboxReadError)) throw e;
    console.error(e.message);
    if (process.argv[2] === 'read') process.exitCode = 1;
  }
}

module.exports = { lineOf, myTitle, tokenPilotLine, isMachineFrom, isMachineNotice, isReceiptTag, receiptIds, RECEIPT_HEAD, firstSentence, formatHookOutput, pilotInbox, parseSince, matchReadId, truncatedHint, mergeCodexQueueBundle, buildCodexShortPointer, resolveCodexRunReceiptOwner, parseBoardHumanReplyMeta };
