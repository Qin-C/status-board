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
 * 4. 重投去重与接手抑制：同线同 taskKey 重投自动合并去重；收到更新的成功回执、确切接手凭证、
 *    或同一轮同一线真实 codex-runs meta.json accept(合格/作废) 且晚于原故障时自动销项并抑制提醒。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

let lineAlias = null;
try {
  lineAlias = require(path.join(__dirname, 'line-alias'));
} catch (_) {
  lineAlias = null;
}

const TRUSTED_MACHINE_FROM_RE = /(?:[（(]机器|^(?:codex-run|gemini-app-run|gemini-web-run|agent-run|dispatch-failure-reconcile|sink-ledger|patrol|持续故障看门|派活巡检|状态板)(?:\b|[（(:/_\-\s]|$))/i;
const ROUTING_HEADER_TARGET_RE = /^\s*(?:【[^】\r\n]{1,24}】\s*发给\s*([^:：\n(\[（【]{1,40})|发给\s*([^:：\n(\[（【]{1,40})(?:\([^)\r\n]{1,24}\)|（[^）\r\n]{1,24}）)?\s*[:：])/;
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

const ACCEPT_CLOSURE_VERDICTS = new Set(['合格', '作废']);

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
const NO_APP_ROUTE_PAREN_RE = /未交\s*App\s*[（(](?:[^()（）\r\n]|[（(][^()（）\r\n]{0,60}[）)]){0,100}[）)]/gi;

// 局部短语净化（仅用于自由文本失败模式扫描与接手方提取，绝不影响结构化 outcome/exitCode 与同条消息中其它真实故障信号）：
// 1) 「部分完成后最终交付」「从 partial 转为 ok」等明确已完成闭环的过渡表述（后接失败/未/没/异常等否定词时绝不剥离）；
// 2) 引述/样例短语（如「原话『...』」「『...』的样例已过」「另由某线处理的样例」），避免引文与回归样例污染当前判定与接手人；
// 3) 否定与误报说明（如「不再因它误标部分完成」「非 partial」「partial 误报」），不跨越子句边界，绝不吞掉同条消息的真实失败；
// 4) 「历史 partial 记录」「无 partial / 0 条失败」等历史名词引用或零计数否定。
const FAILURE_TERM_CORE_SRC = '(?:\\b(?:partial|failed|fail|lost_unrecorded|lost|handoff_failed|await_confirm_unclaimed|timeout|stalled|blocked|app-stopped)\\b|部分完成|未完成|执行失败|任务失败|异常退出|失败|已失联|会话失联|进程消失|失联|确认待接手|仍未接手|未接手|待接手|需(?:立即)?接手|运行超时|超时被杀|超时|阻塞待处理)';
const QUOTED_SPAN_SRC = '(?:「[^」\\r\\n]{1,120}」|『[^』\\r\\n]{1,120}』|“[^”\\r\\n]{1,120}”|"[^"\\r\\n]{1,120}"|`[^`\\r\\n]{1,120}`)';
const RESOLVED_TRANSITION_PHRASE_RE = /(?:(?:\bpartial\b|部分完成|未完成)\s*(?:后|之后)(?:[，,]\s*)?(?:已|最终|均已|全部|顺利|成功)?(?:最终)?(?:交付|完成|闭环|通过|合入|恢复|解决|验收(?:合格)?)|(?:从|由)\s*(?:\bpartial\b|部分完成|未完成)\s*(?:转为|变为|变成|恢复为|补完为|到|至)\s*(?:ok\b|完成|成功|最终交付|已交付|合格|闭环))(?!\s*(?:失败|未|没|不|异常|中断|超时|失联))/gi;
const QUOTED_REF_OR_SAMPLE_PHRASE_RE = new RegExp(
  `(?:(?:原话|原文|引述|引用|摘录|样例|示例|样本|用例|反例|历史样例|复现样例|回归样例|测试样例)(?:[:：]|\\s*(?:为|是|中|里|含|包含|如下))?\\s*${QUOTED_SPAN_SRC}|${QUOTED_SPAN_SRC}\\s*(?:(?:的)?(?:历史|过往|复现|回归|测试)?(?:样例|示例|样本|用例|案例|反例|原话|原文|引述|引用|字样|词|误报|误判|误标)|(?:为|是|属|属于|仅作|仅为|只是)\\s*(?:历史|过往|复现|回归|测试)?(?:样例|示例|样本|用例|案例|反例|原话|原文|引述|引用|误报|误判|误标))|(?:另)?由\\s*[^\\r\\n，。,;；()（）]{1,28}?\\s*(?:接手|续做|承接|处理)(?:的)?(?:样例|示例|样本|用例|反例)|(?:不|不再|不会|无需|无须|不用|不必|并非|不是|没有|并未)\\s*由\\s*[^\\r\\n，。,;；()（）]{1,28}?\\s*(?:接手|续做|承接|处理))`,
  'gi'
);
const NEGATED_FAILURE_PHRASE_RE = new RegExp(
  `(?:(?:不再|不会|不要|不应|不该|不可|不能|不需要|无需|无须|不用|不必|并未|并没有|并非|不是|不算|不属于|未曾|未见|未发现|未出现|未发生|未触发)\\s*(?:因(?:它|此|其|这|该|之|此条|这条|该条|该项))?(?:把(?:它|此|其|此条|这条|该条|该项))?(?:再|再被|被)?(?:误标|误判|误报|误认|误归|误算|标|标记|判|算作|当作|视为|归为|触发|报|出现|发生)?(?:为|成|作)?\\s*[「『“"']?\\s*(?:(?:状态|outcome|status|结果)\\s*[:=：]\\s*)?${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?|(?:不|避免|防止|杜绝|消除|修复)\\s*(?:因(?:它|此|其|这|该|之|此条|这条|该条|该项))?(?:把(?:它|此|其|此条|这条|该条|该项))?(?:再|再被|被)?(?:误标|误判|误报|误认|误归|误算|标为|标成|判为|判成|算作|当作|视为|归为|触发)(?:为|成|作)?\\s*[「『“"']?\\s*(?:(?:状态|outcome|status|结果)\\s*[:=：]\\s*)?${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?|(?<![是并])非\\s*[「『“"']?\\s*${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?|未\\s*(?:失败|执行失败|任务失败|异常退出|失联|已失联|会话失联|进程消失|超时|运行超时|超时被杀|阻塞待处理)|[「『“"']?\\s*${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?\\s*(?:的)?(?:误报|误判|误标|假阳性|样例|示例|样本|用例|反例|字样|关键词))`,
  'gi'
);
const HISTORICAL_FAILURE_MENTION_RE = new RegExp(
  `(?:(?:历史|过往|此前|之前|旧轮|上轮|上一轮|复现|回归|测试|参考)(?:的)?\\s*[「『“"']?\\s*${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?\\s*(?:的)?(?:记录|样本|样例|示例|用例|案例|反例|回执|词|字样|场景)|(?:无|零|没有|未见|未发现|(?<![\\d.])0\\s*(?:条|件|个|次|项))\\s*[「『“"']?\\s*${FAILURE_TERM_CORE_SRC}\\s*[」』”"']?)`,
  'gi'
);

const TRUSTED_DIGEST_SENDER_RE = /(?:沉底记账|sink-ledger|过期确认提醒|过期未处理|状态板)/i;
const TRUSTED_DIGEST_HEADER_RE = /【(?:过期未处理[^】\r\n]{0,24}(?:合并|汇总|提醒)|沉底[^】\r\n]{0,24}(?:合并|汇总|提醒))】/;
const DIGEST_QUOTED_ITEM_RE = /^(\s*\d+[.、)]\s+[^\r\n]*?(?:[·•—–-]\s*)?)(?:追问|原话|原文|提问|问题|卡题|标题|用户问|他问)\s*[:：].*$/;

const TRUSTED_ROUTER_SENDER_RE = /^消息分发员(?:[（(]机器|\b|$)/i;
const ASK_TAG_RE = /^要你做(?:#[0-9a-f]{4})?$/i;
const ASK_LINE1_HEAD_RE = /^\s*【要你做(?:#[0-9a-f]{4})?】/i;
const STALL_DIGEST_HEADER_RE = /【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】/;
const STALL_DIGEST_STANDALONE_SIGNAL_RE = /^\s*(?:(?:任务\s+\S+\s+)?(?:状态|outcome|status|结果)\s*[:=：]|(?:退出码|exit[_\s-]?code|app_exit_code|rc)\s*[:=：]?\s*[1-9]\d*(?!\d)|(?:确认待接手|待接手|仍未接手|未接手|需(?:立即)?接手|请(?:立即)?接手))/i;
const STALL_DIGEST_SECTION_LINE_RE = /^\s*(?:等你点的卡|机器叫过还没动的|原日正文未留存[^\r\n]*|还有\s*\d+\s*条[，,]?\s*见各线板|已暂停或[^\r\n]*(?:挂着卡|安静的线)[^\r\n]*|\d+\s*块板没读出来|…\s*\(原文超\s*\d+\s*字已截断[^\r\n]*\))\s*$/;
const STALL_DIGEST_ITEM_LINE_RE = /^\s*[^\r\n·•:：]{1,40}\s*[·•]\s+.+$/;
const ROUTER_MSG_LINE_RE = /^\s*\[\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\]\s+[^\r\n:：]{1,60}[:：]\s*/;
const ROUTER_DISPATCH_ID_LINE_RE = /^\s*【分发编号\s+[^】\r\n]+】\s*$/;
const EXPLICIT_TAKEOVER_REQUEST_RE = /(?:确认待接手|需(?:立即)?接手|请(?:立即)?接手)/i;
const INLINE_STALL_QUOTE_RES = [
  /“([^”\r\n]*【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】[^”\r\n]*)”/g,
  /「([^」\r\n]*【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】[^」\r\n]*)」/g,
  /『([^』\r\n]*【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】[^』\r\n]*)』/g,
  /"([^"\r\n]*【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】[^"\r\n]*)"/g,
];
const INLINE_STALL_UNQUOTED_RE = /(?:正文\s*)?【(?:停滞清单补发|每日停滞清单(?:\s*[·•]\s*机器发)?)】[^。；;\r\n]*/g;

const TRUSTED_SCHEDULED_RECOVERY_SENDER_RE = /^(?:scheduled-failure-watch|持续故障看门)(?:\b|[（(:/_\-\s]|$)/i;
const RECOVERY_ROUTING_PREFIX_RE = /^\s*(?:【知会】\s*)?(?:发给\s*[^:：\n(\[（【]{1,40}(?:\([^)\r\n]{1,24}\)|（[^）\r\n]{1,24}）)?\s*[:：]\s*)?/;
const ALERT_RECOVERED_BANNER_RE = /^故障已恢复(?:[，,]\s*期间没有影响(?:[，,]\s*不用处理)?)?[。.]?\s*$/;
const SCHEDULED_RECOVERY_LINE_RE = /^(?:LaunchAgent\s+\S+\s+(?:已恢复(?:[。，,：:\s]|$)|已重新核对(?:[。，,：:\s]|$)|的运行凭证已可读取(?:[。，,：:\s]|$))|LaunchAgent\s+清单已恢复可读(?:[：:\s]|$)|桌面定时任务(?:和会话目录)?(?:\s+\S+)?\s+(?:已恢复(?:[。，,：:\s]|$)|的日程已可读取(?:[。，,：:\s]|$))|定时任务巡检(?:\s+\S+|状态文件)?\s*已恢复(?:[。，,：:\s]|$)|[^\r\n]{1,40}巡检恢复(?:[。，,：:\s]|$)|只写板(?:入口|引用)\s+\S+\s+已恢复可读(?:[。，,：:\s]|$)|重新核对后[，,]?\s*以下\s*LaunchAgent\s*当前没有缺跑(?:[。，,：:\s]|$))/;
const PRIOR_RECOVERY_CLAUSE_RE = /此前观察到(?:退出码|exit[_\s-]?code|app_exit_code|rc)\s*[:=：]?\s*[1-9]\d*(?:\s*[,，]\s*在持续失败急报门槛内恢复)?[。.]?/gi;
const RECOVERY_LOG_TAIL_HEADER_RE = /^\s*(?:错误日志|输出日志)末尾\s*[·•]/;
const RECOVERY_NO_LOG_LINE_RE = /^\s*(?:错误日志与输出日志都在失败开始前[,，]\s*没有本轮记录|错误日志\s+\S+[^\r\n]{0,80}(?:在失败开始前|没配输出日志|读不到输出日志)|输出日志\s+\S+[^\r\n]{0,80}在失败开始前|读不到(?:错误|输出)日志|没配(?:错误|输出)日志)\s*$/;
const RECOVERY_NEW_ERROR_LINE_RE = /^\s*(?:(?:另|但|但是|不过|同时|此外|新增故障|当前故障|当前状态|新故障)\s*[:：，,]?|LaunchAgent\s+\S+\s+(?:当前|仍|持续|再次|继续|已连续)?(?:失败|异常|退出|缺跑|停摆)|桌面定时任务(?:\s+\S+)?\s+(?:当前|仍|持续|再次|继续)?(?:失败|异常|停摆|缺跑)|-\s+\S+\(\d{2}-\d{2}\s+\d{2}:\d{2}\)\s*[:：])/;

const ENGINE_SPEC_RE = /(?:引擎|engine|model)\s*[:=：]?\s*[A-Za-z0-9._/-]+/gi;
const ENGINE_OR_MODEL_NAME_RE = /^(?:gemini-\d[a-z0-9.-]*|claude-(?:opus|sonnet|haiku|\d)[a-z0-9.-]*|gpt-\d[a-z0-9.-]*|o[1-9](?:-[a-z0-9.-]+)?|agy|codex|qwen\d[a-z0-9.-]*|deepseek-[a-z0-9.-]+)$/i;
const SAFE_RUN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

const PR_WAIT_SENDER_RE = /^pr-wait(?:\s|[-_（(]|$)/i;
const PR_WAIT_REF_RE = /\b([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#\d+)\b/;
const PR_WAIT_EXIT_RE = /(?:后台\s*pr-wait\s*退|pr-wait\s*退)\s*(\d+)(?!\d)/i;
const PR_WAIT_FAIL_STATUS_RE = /^(?:FAILURE|FAIL|FAILED|ERROR|TIMED_OUT|ACTION_REQUIRED|CANCELLED|CANCELED|STARTUP_FAILURE|STALE)$/i;
const PR_WAIT_PASS_STATUS_RE = /^(?:SUCCESS|PASS|PASSED|SKIPPED|NEUTRAL|OK)$/i;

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

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  return String(m[1] || m[2] || '').trim();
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

function isPrWaitSender(from) {
  return PR_WAIT_SENDER_RE.test(String(from || '').trim());
}

function extractAskCode(m) {
  if (!m || typeof m !== 'object') return '';
  const rawAsk = String(m.ask || '').trim();
  if (/^[0-9a-f]{4}$/i.test(rawAsk)) return rawAsk.toLowerCase();
  const tagMatch = /#([0-9a-f]{4})(?![0-9a-f])/i.exec(String(m.tag || ''));
  if (tagMatch) return tagMatch[1].toLowerCase();
  const firstLine = String(m.text || '').split(/\r?\n/)[0] || '';
  const headMatch = /【(?:要你做|急|回执)#([0-9a-f]{4})】/i.exec(firstLine);
  if (headMatch) return headMatch[1].toLowerCase();
  return '';
}

function parsePrWaitDetails(m) {
  const text = String(m?.text || '');
  const lines = text.split(/\r?\n/);
  const askCode = extractAskCode(m);
  let prRef = '';
  let exitCode = null;
  const failedChecks = [];
  const failedSet = new Set();
  const nonPassLines = [];
  let headline = '';

  const pushFailed = (rawName) => {
    const name = String(rawName || '').replace(/^\[pr-wait\]\s+failed\s+/i, '').trim();
    if (name && !failedSet.has(name)) {
      failedSet.add(name);
      failedChecks.push(name);
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!headline && !rawLine.includes('\t') && !/^\[pr-wait\] failed /i.test(line)) {
      const stripped = line
        .replace(/^(?:【(?:知会|回执[^】]*|急[^】]*|要你做[^】]*)】\s*)?(?:发给\s*[^:：\n]{1,30}[:：]\s*)?/, '')
        .trim() || line;
      headline = stripped.replace(/[。:：]+$/, '').trim();
    }
    if (!prRef) {
      const refMatch = PR_WAIT_REF_RE.exec(line);
      if (refMatch) prRef = refMatch[1];
    }

    if (rawLine.includes('\t')) {
      const parts = rawLine.split('\t').map((p) => p.trim());
      const status = parts[1] || '';
      if (PR_WAIT_FAIL_STATUS_RE.test(status)) {
        pushFailed(parts[0]);
        nonPassLines.push(line);
        continue;
      }
      if (PR_WAIT_PASS_STATUS_RE.test(status)) {
        continue;
      }
    } else {
      const prefixMatch = /^\[pr-wait\]\s+failed\s+(.+)$/i.exec(line);
      if (prefixMatch) {
        let rest = prefixMatch[1].trim();
        rest = rest.replace(/\s+https?:\/\/\S+$/i, '').trim();
        const tailTokenMatch = /^(.*?)\s+([A-Z_]+)$/.exec(rest);
        if (tailTokenMatch && PR_WAIT_PASS_STATUS_RE.test(tailTokenMatch[2])) {
          continue;
        }
        if (tailTokenMatch && PR_WAIT_FAIL_STATUS_RE.test(tailTokenMatch[2])) {
          pushFailed(tailTokenMatch[1]);
        } else {
          pushFailed(rest);
        }
        nonPassLines.push(line);
        continue;
      }
      const spacedRowMatch = /^(.+?)\s{2,}([A-Z_]+)(?:\s{2,}https?:\/\/\S+)?$/.exec(line);
      if (spacedRowMatch) {
        if (PR_WAIT_FAIL_STATUS_RE.test(spacedRowMatch[2])) {
          pushFailed(spacedRowMatch[1]);
          nonPassLines.push(line);
          continue;
        }
        if (PR_WAIT_PASS_STATUS_RE.test(spacedRowMatch[2])) {
          continue;
        }
      }
    }

    if (exitCode === null) {
      const exitMatch = PR_WAIT_EXIT_RE.exec(line);
      if (exitMatch) exitCode = Number(exitMatch[1]);
    }
    nonPassLines.push(line);
  }

  return {
    prRef,
    askCode,
    exitCode,
    failedChecks,
    headline,
    nonPassText: nonPassLines.join('\n'),
  };
}

function buildPrWaitSummary(info) {
  // 先写失败原因，避免长标题或成功项挤掉真正的检查名。截断沿用机器摘要预算。
  const label = [info.askCode && `#${info.askCode}`, info.prRef].filter(Boolean).join(' ');
  const checks = info.failedChecks.join('；');
  const why = checks ? `失败检查 ${checks}` : '检查未通过，未提供失败项名称';
  return compactSummary(`${label} ${why}`.trim(), 120);
}

// 退 6 表示检查未通过。退 11 是等待审查回应，其他退出原因仍按既有规则分类，
// 不能仅凭非零把它们全部升级为新的“失败待接手”。
function prWaitCheckInfo(m) {
  if (!isTrustedMachineSender(m?.from) || !isPrWaitSender(m.from)) return null;
  const info = parsePrWaitDetails(m);
  if (info.exitCode !== null && info.exitCode !== 6 && info.exitCode !== 0) return null;
  return info;
}

function extractTaskKeyDetail(m, pw = prWaitCheckInfo(m)) {
  if (!m) return { taskKey: '', source: 'none' };
  for (const field of ['taskKey', 'taskId', 'runId', 'demandId', 'jobId']) {
    if (m[field] && String(m[field]).trim()) {
      return { taskKey: String(m[field]).trim().toLowerCase(), source: 'field' };
    }
  }
  if (pw && pw.exitCode !== 0 && (pw.exitCode === 6 || pw.failedChecks.length)) {
    if (pw.prRef && pw.askCode) {
      return { taskKey: `pr-wait:${pw.prRef.toLowerCase()}#${pw.askCode}`, source: 'pr-wait' };
    }
    if (pw.prRef) {
      return { taskKey: `pr-wait:${pw.prRef.toLowerCase()}`, source: 'pr-wait' };
    }
    if (pw.askCode) {
      return { taskKey: `pr-wait:#${pw.askCode}`, source: 'pr-wait' };
    }
    if (m.id && String(m.id).trim()) {
      return { taskKey: `msg-${String(m.id).trim().toLowerCase()}`, source: 'msg-id-fallback' };
    }
    return { taskKey: '', source: 'none' };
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
          return { taskKey: cand, source: 'text' };
        }
      }
      if (hit[0] === '') gre.lastIndex += 1;
    }
  }
  if (m.ask) return { taskKey: `ask-${String(m.ask).trim().toLowerCase()}`, source: 'ask' };
  if (m.id && String(m.id).trim()) {
    return { taskKey: `msg-${String(m.id).trim().toLowerCase()}`, source: 'msg-id-fallback' };
  }
  return { taskKey: '', source: 'none' };
}

function extractTaskKey(m) {
  return extractTaskKeyDetail(m).taskKey;
}

function extractTakeoverOwner(m, fallbackLine) {
  if (m && typeof m === 'object') {
    for (const field of ['takeoverOwner', 'handoffOwner', 'owner', 'assignee']) {
      if (m[field] && String(m[field]).trim()) return String(m[field]).trim();
    }
  }
  const text = scrubLocalizedNonFailurePhrases(String(m?.text || ''));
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

function scrubLocalizedNonFailurePhrases(text) {
  return String(text || '')
    .replace(QUOTED_REF_OR_SAMPLE_PHRASE_RE, ' ')
    .replace(RESOLVED_TRANSITION_PHRASE_RE, ' ')
    .replace(NEGATED_FAILURE_PHRASE_RE, ' ')
    .replace(HISTORICAL_FAILURE_MENTION_RE, ' ');
}

function isTrustedDigestReminder(m, text) {
  if (!isTrustedMachineSender(m?.from)) return false;
  if (!TRUSTED_DIGEST_SENDER_RE.test(String(m?.from || '').trim())) return false;
  const firstLine = String(text || '').split(/\r?\n/)[0] || '';
  return TRUSTED_DIGEST_HEADER_RE.test(firstLine);
}

function stripTrustedDigestQuotedContent(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*>/.test(line)) return '';
      if (DIGEST_QUOTED_ITEM_RE.test(line)) return line.replace(DIGEST_QUOTED_ITEM_RE, '$1');
      return line;
    })
    .join('\n');
}

function getTrustedStallDigestContext(m, text) {
  if (!isTrustedMachineSender(m?.from)) return null;
  const rawText = String(text || '');
  if (!STALL_DIGEST_HEADER_RE.test(rawText)) return null;
  const from = String(m.from || '').trim();
  const tag = String(m.tag || '').trim();
  const firstLine = rawText.split(/\r?\n/)[0] || '';
  if (TRUSTED_ROUTER_SENDER_RE.test(from) && (tag === '知会' || (!tag && /^\s*【分发员】/.test(firstLine)))) {
    return { mode: 'router-digest' };
  }
  if (canonicalLine(from) === '状态板' && (ASK_TAG_RE.test(tag) || ASK_LINE1_HEAD_RE.test(firstLine))) {
    return { mode: 'board-ask-relay' };
  }
  return null;
}

function stripInlineStallDigestQuotes(line) {
  let out = String(line || '');
  for (const re of INLINE_STALL_QUOTE_RES) {
    out = out.replace(re, (full, inner) => {
      if (NONZERO_EXIT_RE.test(inner) || EXPLICIT_TAKEOVER_REQUEST_RE.test(inner)) return full;
      return ' ';
    });
  }
  if (STALL_DIGEST_HEADER_RE.test(out)) {
    out = out.replace(INLINE_STALL_UNQUOTED_RE, (full) => {
      if (NONZERO_EXIT_RE.test(full) || EXPLICIT_TAKEOVER_REQUEST_RE.test(full)) return full;
      return ' ';
    });
  }
  return out;
}

function stripTrustedStallDigestQuotedContent(text, mode) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let inStallDigest = false;

  for (const line of lines) {
    if (ROUTER_DISPATCH_ID_LINE_RE.test(line)) {
      inStallDigest = false;
      out.push(line);
      continue;
    }
    if (STALL_DIGEST_STANDALONE_SIGNAL_RE.test(line)) {
      inStallDigest = false;
      out.push(line);
      continue;
    }

    const headerMatch = STALL_DIGEST_HEADER_RE.exec(line);
    if (headerMatch) {
      if (mode === 'board-ask-relay') {
        // 修复要求中的「真正任务状态 partial 仍须报」是反例描述，不能吞掉其它句的实况。
        const stripped = stripInlineStallDigestQuotes(line).replace(
          /(?:真正|真实)(?:的)?任务状态\s*partial(?=[^。；;\r\n]{0,40}仍(?:然)?(?:须|需|要|应)(?:告警|报|提醒))/gi, ' '
        );
        const afterPrefix = line.replace(ROUTER_MSG_LINE_RE, '').trim();
        if (STALL_DIGEST_HEADER_RE.test(afterPrefix) && afterPrefix.startsWith(headerMatch[0]) && !/命中/.test(afterPrefix)) {
          inStallDigest = true;
        }
        out.push(stripped);
        continue;
      }
      if (mode === 'router-digest') {
        const prefix = line.slice(0, headerMatch.index);
        if (
          ROUTER_MSG_LINE_RE.test(line) ||
          prefix.trim() === '' ||
          /^\s*【分发员】/.test(prefix)
        ) {
          inStallDigest = true;
          const tail = line.slice(headerMatch.index + headerMatch[0].length);
          // 标题之外紧随的显式状态、接手请求或非零退出仍是告警。
          const explicit = tail.split(/[。；;]/).filter(part =>
            STALL_DIGEST_STANDALONE_SIGNAL_RE.test(part) || NONZERO_EXIT_RE.test(part) ||
            EXPLICIT_TAKEOVER_REQUEST_RE.test(part) || /任务状态\s*[:：=]/.test(part)
          );
          out.push(prefix + explicit.join('。'));
          continue;
        }
      }
    }

    if (inStallDigest) {
      if (ROUTER_MSG_LINE_RE.test(line)) {
        inStallDigest = false;
        out.push(line);
        continue;
      }
      if (!line.trim()) {
        out.push(line);
        continue;
      }
      if (STALL_DIGEST_SECTION_LINE_RE.test(line) || STALL_DIGEST_ITEM_LINE_RE.test(line)) {
        out.push('');
        continue;
      }
      inStallDigest = false;
    }

    out.push(line);
  }

  return out.join('\n');
}

function getTrustedScheduledRecoveryContext(m, text, metaOutcome, metaExitCode) {
  if (!isTrustedMachineSender(m?.from)) return null;
  const from = String(m.from || '').trim();
  if (!TRUSTED_SCHEDULED_RECOVERY_SENDER_RE.test(from)) return null;
  const tag = String(m.tag || '').trim();
  if (tag && tag !== '知会') return null;
  if (m.ask || m.steer === true || m.deliveryLevel === 1) return null;
  if (metaOutcome && FAILURE_OUTCOMES.has(metaOutcome)) return null;
  if (metaExitCode !== null && metaExitCode !== 0) return null;

  const lines = String(text || '').split(/\r?\n/);
  const firstLine = lines[0] || '';
  if (URGENT_LINE1_HEAD_RE.test(firstLine) || ASK_LINE1_HEAD_RE.test(firstLine)) return null;
  const firstBody = firstLine.replace(RECOVERY_ROUTING_PREFIX_RE, '').trim();
  if (SCHEDULED_RECOVERY_LINE_RE.test(firstBody)) {
    return { headerLineIdx: 0 };
  }
  if (ALERT_RECOVERED_BANNER_RE.test(firstBody)) {
    const secondBody = String(lines[1] || '').trim();
    if (SCHEDULED_RECOVERY_LINE_RE.test(secondBody)) {
      return { headerLineIdx: 1 };
    }
  }
  return null;
}

function stripTrustedScheduledRecoveryContent(text, recoveryCtx) {
  const lines = String(text || '').split(/\r?\n/);
  const headerLineIdx = recoveryCtx ? Number(recoveryCtx.headerLineIdx || 0) : 0;
  const out = [];
  let inLogTail = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i <= headerLineIdx) {
      out.push(i === headerLineIdx ? line.replace(PRIOR_RECOVERY_CLAUSE_RE, ' ') : line);
      continue;
    }
    if (RECOVERY_LOG_TAIL_HEADER_RE.test(line)) {
      inLogTail = true;
      out.push('');
      continue;
    }
    if (RECOVERY_NO_LOG_LINE_RE.test(line)) {
      inLogTail = false;
      out.push('');
      continue;
    }
    if (inLogTail) {
      if (!line.trim()) {
        inLogTail = false;
        out.push(line);
        continue;
      }
      if (STALL_DIGEST_STANDALONE_SIGNAL_RE.test(line) || RECOVERY_NEW_ERROR_LINE_RE.test(line)) {
        inLogTail = false;
        out.push(line);
        continue;
      }
      out.push('');
      continue;
    }
    out.push(line);
  }

  return out.join('\n');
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
      taskKeySource: 'none',
    };
  }

  const trustedMachine = isTrustedMachineSender(m.from);
  const prWaitInfo = prWaitCheckInfo(m);
  const taskKeyDetail = extractTaskKeyDetail(m, prWaitInfo);
  const taskKey = taskKeyDetail.taskKey;
  const taskKeySource = taskKeyDetail.source;
  const text = String(m.text || '');
  const metaOutcome = String(m.outcome || m.status || m.handoffState || '').trim().toLowerCase();
  const rawExit = m.exitCode ?? m.rc ?? m.app_exit_code;
  const metaExitCode = (rawExit !== undefined && rawExit !== null && String(rawExit).trim() !== '' && Number.isFinite(Number(rawExit)))
    ? Number(rawExit)
    : null;

  // 先剥离括号内的转派/上轮原因（如「(上一轮 partial 转派)」「(上一轮 partial 退出码 8 转派)」），
  // 防止新回执正文或括号引用旧轮 partial / 非零退出码时污染当前 ok 判定。
  const textWithoutTransferReason = (prWaitInfo ? prWaitInfo.nonPassText : text).replace(TRANSFER_REASON_PAREN_RE, '');
  // 仅在可信合并提醒或可信停滞清单引用中隔离引用追问/原文/原卡标题，保留结构化状态、非零退出码与非引用失败正文
  const isDigestReminder = Boolean(trustedMachine && isTrustedDigestReminder(m, textWithoutTransferReason));
  let textForSignalScan = isDigestReminder
    ? stripTrustedDigestQuotedContent(textWithoutTransferReason)
    : textWithoutTransferReason;
  const stallDigestCtx = trustedMachine ? getTrustedStallDigestContext(m, textForSignalScan) : null;
  if (stallDigestCtx) {
    textForSignalScan = stripTrustedStallDigestQuotedContent(textForSignalScan, stallDigestCtx.mode);
  }
  const scheduledRecoveryCtx = trustedMachine
    ? getTrustedScheduledRecoveryContext(m, textForSignalScan, metaOutcome, metaExitCode)
    : null;
  if (scheduledRecoveryCtx) {
    textForSignalScan = stripTrustedScheduledRecoveryContent(textForSignalScan, scheduledRecoveryCtx);
  }
  // 联查要求中的统计项不是当前任务状态。只去掉被要求反馈的字段名，
  // 保留同封信的独立故障、状态字段、非零退出和真实接手请求。
  if (/^要你做(?:#[0-9a-f]{4})?$/i.test(String(m.tag || ''))) {
    textForSignalScan = textForSignalScan.replace(
      /((?:请)?(?:回报|反馈|回|列出|汇总|核对|统计|说明|分析|核查|排查)\s*(?:(?:数量|条数|卡号|明细|版本)[、和与及，,\s]*)*)未接手(?:归因|原因|的原因|情况|数量|统计|清单|分析)/g,
      '$1统计项');
  }
  const headlineFirstLine = textForSignalScan.split(/\r?\n/)[0] || '';
  const hasExplicitOkOutcome = Boolean(metaOutcome && SUCCESS_OUTCOMES.has(metaOutcome) && !FAILURE_OUTCOMES.has(metaOutcome));
  const hasOkHeadline = HEADLINE_OK_RE.test(headlineFirstLine);
  const headlineExitSource = hasOkHeadline ? headlineFirstLine.replace(NO_APP_ROUTE_PAREN_RE, ' ') : headlineFirstLine;
  const textExitSource = (metaExitCode === 0 || hasExplicitOkOutcome || (prWaitInfo && prWaitInfo.exitCode === 0))
    ? ''
    : (hasOkHeadline ? headlineExitSource : textForSignalScan);
  const textExitMatch = textExitSource ? NONZERO_EXIT_RE.exec(textExitSource) : null;
  const prWaitNonZeroExit = (prWaitInfo && prWaitInfo.exitCode !== null && prWaitInfo.exitCode !== 0)
    ? prWaitInfo.exitCode
    : null;
  const exitCode = (metaExitCode !== null && metaExitCode !== 0)
    ? metaExitCode
    : (prWaitNonZeroExit !== null ? prWaitNonZeroExit : (textExitMatch ? Number(textExitMatch[1]) : null));

  const deliveryVerifiedOnly = Boolean(
    m.deliveryVerifiedOnly ||
    (m.delivery && String(m.delivery.status || '').toLowerCase() === 'verified' && !m.takeoverVerified) ||
    DELIVERY_VERIFIED_ONLY_RE.test(text)
  );

  // 1. 显式接手有据 / 验收闭环（允许可信机器或同线显式 takeoverVerified 标记，绝不把 delivery.json=verified 当接手，
  //    也绝不把已隔离的摘要/清单引用标题解析成成功核销）
  const hasExplicitTakeover = Boolean(
    m.takeoverVerified === true ||
    m.resolvedAt ||
    m.acceptedAt ||
    (trustedMachine && TAKEOVER_VERIFIED_RE.test(textForSignalScan))
  );

  // 2. 失败/未完成/退出码非零/失联/确认待接手（严格要求可信机器发件人）
  // 主标题明确为「跑完 —— ok」或结构化 outcome=ok/exitCode=0 且无非零退出码时绝不误判失败
  const isExplicitOkHeadline = Boolean((hasOkHeadline || hasExplicitOkOutcome) && (exitCode === null || exitCode === 0));
  const textForFailureScan = scrubLocalizedNonFailurePhrases(textForSignalScan);
  let failureKind = null;
  if (trustedMachine) {
    if (metaOutcome && FAILURE_OUTCOMES.has(metaOutcome)) {
      failureKind = metaOutcome;
    } else if (prWaitInfo && prWaitInfo.exitCode !== 0 && prWaitInfo.failedChecks.length > 0) {
      failureKind = 'failed';
    } else if (exitCode !== null && exitCode !== 0) {
      failureKind = exitCode === 8 ? 'partial' : exitCode === 7 ? 'lost' : 'failed';
    } else if (stallDigestCtx && EXPLICIT_TAKEOVER_REQUEST_RE.test(textForSignalScan)) {
      failureKind = 'pending_handoff';
    } else if (!isExplicitOkHeadline && !(prWaitInfo && prWaitInfo.exitCode === 0)) {
      for (const pat of FAILURE_TEXT_PATTERNS) {
        if (pat.re.test(textForFailureScan)) {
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
    const summary = prWaitInfo ? buildPrWaitSummary(prWaitInfo) : compactSummary(text, 120);
    return {
      isFailure: true,
      isResolution: false,
      blocked: false,
      trustedMachine: true,
      taskKey,
      taskKeySource,
      failureKind,
      exitCode,
      statusLabel,
      takeoverOwner,
      deliveryVerifiedOnly,
      summary,
      fingerprint: sha256(`${own.line || ''}|${taskKey}|${failureKind}|${exitCode ?? ''}`).slice(0, 16),
    };
  }

  // 3. 可信成功闭环或显式接手有据（可抑制陈旧失败；仅扫描非引用正文，避免清单标题误核销）
  const isSuccessOutcome = Boolean(
    trustedMachine &&
    !failureKind &&
    (
      (metaOutcome && SUCCESS_OUTCOMES.has(metaOutcome)) ||
      (metaExitCode === 0 && !exitCode) ||
      (SUCCESS_TEXT_RE.test(textForSignalScan) && !exitCode) ||
      (ZERO_EXIT_RE.test(textForSignalScan) && !exitCode)
    )
  );

  // Recovery describes scheduler health. A quoted successful exit cannot close work.
  if (!scheduledRecoveryCtx && (hasExplicitTakeover || isSuccessOutcome) && taskKey) {
    const evidence = m.takeoverEvidence
      || m.resolutionEvidence
      || (hasExplicitTakeover ? `takeover-verified:${m.id || taskKey}` : `trusted-success:${m.id || taskKey}`);
    return {
      isFailure: false,
      isResolution: true,
      blocked: false,
      trustedMachine,
      taskKey,
      taskKeySource,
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
    taskKeySource,
  };
}

function isTrustedFailureNotice(m, ctx = {}) {
  return classifyMessage(m, ctx).isFailure;
}

function resolveHomeDir(opts = {}) {
  const env = opts.env || process.env;
  if (opts.homeDir && String(opts.homeDir).trim()) return path.resolve(String(opts.homeDir).trim());
  if (env && env.HOME && String(env.HOME).trim()) return path.resolve(String(env.HOME).trim());
  return path.resolve(os.homedir());
}

function resolveInboxDir(opts = {}) {
  const env = opts.env || process.env;
  if (opts.inboxDir) return opts.inboxDir;
  if (opts.ledgerPath) return path.dirname(opts.ledgerPath);
  if (env.INBOX_DIR) return env.INBOX_DIR;
  return path.join(resolveHomeDir(opts), '.status-board', 'inbox');
}

function resolveRunsRoot(opts = {}) {
  const env = opts.env || process.env;
  if (opts.runsRoot && String(opts.runsRoot).trim()) return path.resolve(String(opts.runsRoot).trim());
  if (env && env.CODEX_RUNS_ROOT && String(env.CODEX_RUNS_ROOT).trim()) {
    return path.resolve(String(env.CODEX_RUNS_ROOT).trim());
  }
  const homeDir = resolveHomeDir(opts);
  const explicitCustomHome = Boolean(opts.homeDir || (opts.env && opts.env.HOME));
  const customInbox = opts.inboxDir || (env && env.INBOX_DIR) || (opts.ledgerPath ? path.dirname(opts.ledgerPath) : '');
  if (!explicitCustomHome && customInbox) {
    const absInbox = path.resolve(String(customInbox));
    if (absInbox !== homeDir && !absInbox.startsWith(homeDir + path.sep)) {
      return path.join(path.dirname(absInbox), 'codex-runs');
    }
  }
  return path.join(homeDir, '.status-board', 'codex-runs');
}

function resolveLedgerPath(opts = {}) {
  const env = opts.env || process.env;
  if (opts.ledgerPath) return opts.ledgerPath;
  if (env.INBOX_FAIL_LEDGER_PATH) return env.INBOX_FAIL_LEDGER_PATH;
  return path.join(resolveInboxDir(opts), '.fail-notice-ledger.json');
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (_) {
    return null;
  }
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch (_) {
    return '';
  }
}

function isValidRunName(name) {
  const s = String(name || '');
  return Boolean(s && SAFE_RUN_NAME_RE.test(s) && s !== '.' && s !== '..' && !s.includes('..'));
}

/**
 * 纯内存提取消息中指向「当前授权 runsRoot」的规范运行目录引用（零任意路径 stat/read）。
 */
function extractAuthorizedRunRefs(mOrText, opts = {}) {
  const runsRoot = resolveRunsRoot(opts).replace(/\/+$/, '');
  const homeDir = resolveHomeDir(opts).replace(/\/+$/, '');
  const prefixes = new Set([runsRoot]);

  if (runsRoot === path.join(homeDir, '.status-board', 'codex-runs')) {
    prefixes.add('~/.status-board/codex-runs');
    prefixes.add('$HOME/.status-board/codex-runs');
    prefixes.add('${HOME}/.status-board/codex-runs');
  }

  const rootStat = safeLstat(runsRoot);
  if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
    const realRoot = safeRealpath(runsRoot).replace(/\/+$/, '');
    if (realRoot) prefixes.add(realRoot);
  }

  const chunks = [];
  if (typeof mOrText === 'string') {
    chunks.push(mOrText);
  } else if (mOrText && typeof mOrText === 'object') {
    for (const f of ['runDir', 'runPath', 'text']) {
      if (typeof mOrText[f] === 'string' && mOrText[f]) chunks.push(mOrText[f]);
    }
  }
  if (!chunks.length) return [];

  const combined = chunks.join('\n');
  const seen = new Set();
  const out = [];
  for (const prefix of prefixes) {
    if (!prefix || !combined.includes(prefix)) continue;
    const re = new RegExp(
      `${escapeRegExp(prefix)}\\/([A-Za-z0-9][A-Za-z0-9._-]{1,127})(?:\\/rounds\\/([1-9]\\d{0,5}))?(?:\\/meta\\.json)?(?=$|[\\s()（）\\[\\]【】<>'"\`,;；:：!?！？])`,
      'g'
    );
    let hit;
    while ((hit = re.exec(combined)) !== null) {
      const runName = hit[1];
      const round = hit[2] ? Number(hit[2]) : 1;
      if (!isValidRunName(runName) || !Number.isInteger(round) || round < 1) continue;
      const dedupeKey = `${runName}#${round}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        out.push({ runName, round });
      }
    }
  }
  return out;
}

function parseAcceptTimestampMs(rawAt) {
  if (typeof rawAt !== 'string') return NaN;
  const s = rawAt.trim();
  if (!s) return NaN;
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(s);
  if (localMatch) {
    const yr = Number(localMatch[1]);
    const mo = Number(localMatch[2]);
    const dy = Number(localMatch[3]);
    const hr = Number(localMatch[4]);
    const mi = Number(localMatch[5]);
    const sc = Number(localMatch[6]);
    const ms = localMatch[7] ? Number(localMatch[7].padEnd(3, '0')) : 0;
    const dt = new Date(yr, mo - 1, dy, hr, mi, sc, ms);
    if (
      dt.getFullYear() !== yr ||
      dt.getMonth() !== mo - 1 ||
      dt.getDate() !== dy ||
      dt.getHours() !== hr ||
      dt.getMinutes() !== mi ||
      dt.getSeconds() !== sc
    ) {
      return NaN;
    }
    return dt.getTime();
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function readVerifiedMetaJson(metaPath, realRunsRoot) {
  const st = safeLstat(metaPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  const realMeta = safeRealpath(metaPath);
  if (!realMeta || !realMeta.startsWith(realRunsRoot + path.sep)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(realMeta, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function doesRunMatchTaskKey(taskKey, runName, meta) {
  const tk = String(taskKey || '').trim().toLowerCase();
  if (!tk) return true;
  const rn = String(runName || '').trim().toLowerCase();
  if (tk === rn) return true;
  const rnExtracted = extractTaskKey({ text: runName });
  if (rnExtracted && tk === rnExtracted) return true;
  if (tk.length >= 6 && rn.includes(tk)) return true;
  for (const field of ['demand_id', 'app_tag', 'thread_id', 'task_id', 'job_id']) {
    const v = String(meta?.[field] || '').trim().toLowerCase();
    if (v && (tk === v || tk === `#${v}`)) return true;
  }
  if (meta?.slug) {
    const slugTk = extractTaskKey({ text: String(meta.slug) });
    if (slugTk && tk === slugTk) return true;
  }
  return false;
}

/**
 * 严格核验 msg-<id> fallback 身份：
 * 仅在可信机器失败通知、确由本消息 id 触发 fallback（非显式 taskKey/正则任务名）、
 * 线与会话归属一致、且能从原消息唯一核对授权运行目录与轮次（且与账面 runName/round 一致）时，
 * 才允许返回准确 run 身份参与验收；绝不泛放行 msg- 前缀或略过明确任务名校验。
 */
function verifyMsgIdFallbackRunIdentity({
  taskKey = '',
  line = '',
  sessionId = '',
  entrySessionId = '',
  message = null,
  trackedMsgIds = null,
  expectedRunName = '',
  expectedRound = null,
  ioOpts = {},
} = {}) {
  const tk = String(taskKey || '').trim().toLowerCase();
  if (!tk.startsWith('msg-') || tk.length <= 4) {
    return { ok: false, reason: 'not-msg-fallback-key' };
  }
  const canonLine = canonicalLine(line);
  if (!canonLine) return { ok: false, reason: 'missing-line' };
  if (!message || typeof message !== 'object' || message.withdrawnAt) {
    return { ok: false, reason: 'missing-source-message' };
  }
  const msgId = String(message.id || '').trim().toLowerCase();
  if (!msgId || tk !== `msg-${msgId}`) {
    return { ok: false, reason: 'msg-fallback-id-mismatch' };
  }
  if (Array.isArray(trackedMsgIds)) {
    const uniqTracked = [...new Set(trackedMsgIds.map((id) => String(id || '').trim().toLowerCase()).filter(Boolean))];
    if (uniqTracked.length !== 1 || uniqTracked[0] !== msgId) {
      return { ok: false, reason: 'msg-fallback-tracked-id-mismatch' };
    }
  }

  const reqSid = String(sessionId || '').trim();
  const entSid = String(entrySessionId || '').trim();
  const msgSid = String(message.toSessionId || message.targetSid || '').trim();
  if (reqSid && entSid && reqSid !== entSid) {
    return { ok: false, reason: 'entry-session-mismatch' };
  }
  if (reqSid && msgSid && reqSid !== msgSid) {
    return { ok: false, reason: 'message-session-mismatch' };
  }
  if (entSid && msgSid && entSid !== msgSid) {
    return { ok: false, reason: 'entry-message-session-mismatch' };
  }
  const checkSid = reqSid || entSid;
  const expectedSid = msgSid || entSid || reqSid;

  const own = verifyTargetOwnership(message, { line: canonLine, sessionId: checkSid });
  if (!own.ok) return { ok: false, reason: own.reason || 'target-ownership-failed' };
  if (!isTrustedMachineSender(message.from)) {
    return { ok: false, reason: 'untrusted-sender' };
  }
  const cls = classifyMessage(message, { line: canonLine, sessionId: checkSid });
  if (cls.blocked || !cls.trustedMachine || !cls.isFailure) {
    return { ok: false, reason: 'not-trusted-failure-message' };
  }
  if (cls.taskKeySource !== 'msg-id-fallback' || cls.taskKey !== tk) {
    return { ok: false, reason: 'not-msg-id-fallback' };
  }

  const msgRefs = extractAuthorizedRunRefs(message, ioOpts);
  if (msgRefs.length === 0) return { ok: false, reason: 'no-authorized-run-ref' };
  if (msgRefs.length > 1) return { ok: false, reason: 'ambiguous-run-refs' };
  const uniqueRef = msgRefs[0];

  const expRun = String(expectedRunName || '').trim();
  if (expRun && expRun !== uniqueRef.runName) {
    return { ok: false, reason: 'expected-run-mismatch' };
  }
  if (expectedRound !== null && expectedRound !== undefined && String(expectedRound).trim() !== '') {
    const expRd = Number(expectedRound);
    if (!Number.isInteger(expRd) || expRd < 1 || expRd !== uniqueRef.round) {
      return { ok: false, reason: 'expected-round-mismatch' };
    }
  }

  return {
    ok: true,
    runName: uniqueRef.runName,
    round: uniqueRef.round,
    expectedSid,
  };
}

/**
 * 核验指定任务的真实 codex-runs meta.json 验收销项凭证（可复用只读入口）：
 * - 严格限制在当前授权 runsRoot 内，拒绝任意路径、.. 穿越与任何层级软链；
 * - 严禁 readdir/opendir 扫全盘；
 * - 同一任务 + 同一轮次 + 同一规范线名 + meta.accept.verdict ∈ {合格, 作废} + accept.at 严格晚于原故障方可销项；
 * - delivery.json / meta.delivery 绝不算销项；后续轮次有未验收失败或在跑记录绝不销项。
 */
function resolveRunAcceptClosure({
  line,
  sessionId = '',
  entrySessionId = '',
  taskKey = '',
  runName = '',
  round = 1,
  expectedRound = null,
  runRefs = null,
  text = '',
  message = null,
  trackedMsgIds = null,
  failureAt = 0,
  env = process.env,
  homeDir,
  inboxDir,
  ledgerPath,
  runsRoot,
} = {}) {
  const canonLine = canonicalLine(line);
  if (!canonLine) return { closed: false, reason: 'missing-line' };

  const ioOpts = { env, homeDir, inboxDir, ledgerPath, runsRoot };
  const normalizedTaskKey = String(taskKey || '').trim().toLowerCase();
  let effectiveTaskKey = taskKey;
  let verifiedMsgFallback = null;

  const candidates = [];
  const seen = new Set();
  const pushRef = (rn, rd) => {
    const n = Number(rd || 1);
    if (!isValidRunName(rn) || !Number.isInteger(n) || n < 1) return;
    const k = `${rn}#${n}`;
    if (!seen.has(k)) {
      seen.add(k);
      candidates.push({ runName: rn, round: n });
    }
  };

  if (normalizedTaskKey.startsWith('msg-')) {
    verifiedMsgFallback = verifyMsgIdFallbackRunIdentity({
      taskKey: normalizedTaskKey,
      line: canonLine,
      sessionId,
      entrySessionId,
      message,
      trackedMsgIds,
      expectedRunName: runName,
      expectedRound,
      ioOpts,
    });
    if (verifiedMsgFallback.ok) {
      effectiveTaskKey = verifiedMsgFallback.runName;
      pushRef(verifiedMsgFallback.runName, verifiedMsgFallback.round);
    } else {
      return { closed: false, reason: verifiedMsgFallback.reason || 'task-key-mismatch' };
    }
  } else {
    if (runName) pushRef(runName, round);
    if (Array.isArray(runRefs)) {
      for (const ref of runRefs) if (ref) pushRef(ref.runName, ref.round);
    }
    if (!candidates.length && (message || text)) {
      for (const ref of extractAuthorizedRunRefs(message || text, ioOpts)) {
        pushRef(ref.runName, ref.round);
      }
    }
  }
  if (!candidates.length) {
    return { closed: false, reason: 'no-authorized-run-ref' };
  }

  const effectiveRunsRoot = resolveRunsRoot(ioOpts);
  const rootStat = safeLstat(effectiveRunsRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { closed: false, reason: 'runs-root-unavailable' };
  }
  const realRunsRoot = safeRealpath(effectiveRunsRoot);
  if (!realRunsRoot) {
    return { closed: false, reason: 'runs-root-realpath-failed' };
  }

  // 每个 runName 仅保留最高轮次，严禁同一任务在高轮次缺 meta/未验收时回退到低轮次旧合格
  const maxRoundByRun = new Map();
  for (const ref of candidates) {
    const prev = maxRoundByRun.get(ref.runName) || 0;
    if (ref.round > prev) maxRoundByRun.set(ref.runName, ref.round);
  }
  const orderedRefs = candidates
    .filter((ref) => ref.round === maxRoundByRun.get(ref.runName))
    .sort((a, b) => b.round - a.round);
  let lastReason = 'no-matching-accept';

  for (const ref of orderedRefs) {
    const topRunDir = path.join(effectiveRunsRoot, ref.runName);
    const topStat = safeLstat(topRunDir);
    if (!topStat) {
      lastReason = 'run-dir-not-found';
      continue;
    }
    if (topStat.isSymbolicLink() || !topStat.isDirectory()) {
      lastReason = 'run-dir-symlink-or-invalid';
      continue;
    }

    let targetDir = topRunDir;
    if (ref.round > 1) {
      const roundsDir = path.join(topRunDir, 'rounds');
      const roundsStat = safeLstat(roundsDir);
      if (!roundsStat || roundsStat.isSymbolicLink() || !roundsStat.isDirectory()) {
        lastReason = 'rounds-dir-missing-or-invalid';
        continue;
      }
      targetDir = path.join(roundsDir, String(ref.round));
      const targetStat = safeLstat(targetDir);
      if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        lastReason = 'round-dir-missing-or-invalid';
        continue;
      }
    }

    const meta = readVerifiedMetaJson(path.join(targetDir, 'meta.json'), realRunsRoot);
    if (!meta) {
      lastReason = 'meta-missing-or-invalid';
      continue;
    }
    const hasMetaRound = meta.round !== undefined && meta.round !== null && String(meta.round).trim() !== '';
    if ((ref.round > 1 && !hasMetaRound) || (hasMetaRound && Number(meta.round) !== ref.round)) {
      lastReason = 'meta-round-mismatch';
      continue;
    }
    if (!doesRunMatchTaskKey(effectiveTaskKey, ref.runName, meta)) {
      lastReason = 'task-key-mismatch';
      continue;
    }
    const metaLine = canonicalLine(meta.line || '');
    if (!metaLine || metaLine !== canonLine) {
      return { closed: false, reason: 'line-mismatch' };
    }
    if (verifiedMsgFallback && verifiedMsgFallback.ok) {
      const metaOwnerSid = String(meta.owner_session || meta.session || '').trim();
      if (metaOwnerSid && verifiedMsgFallback.expectedSid && metaOwnerSid !== verifiedMsgFallback.expectedSid) {
        return { closed: false, reason: 'owner-session-mismatch' };
      }
    }

    const accept = meta.accept;
    if (!accept || typeof accept !== 'object' || Array.isArray(accept)) {
      return { closed: false, reason: 'pending-accept' };
    }
    const verdict = String(accept.verdict || '').trim();
    if (!ACCEPT_CLOSURE_VERDICTS.has(verdict)) {
      return { closed: false, reason: `unaccepted-verdict:${verdict || 'empty'}` };
    }
    const acceptedAtMs = parseAcceptTimestampMs(accept.at);
    if (!Number.isFinite(acceptedAtMs) || acceptedAtMs <= 0) {
      return { closed: false, reason: 'invalid-accept-timestamp' };
    }
    const metaFinishedMs = (Number.isFinite(Number(meta.finished_epoch)) && Number(meta.finished_epoch) > 0)
      ? Math.floor(Number(meta.finished_epoch) * 1000)
      : 0;
    const baselineFailureMs = Math.max(Number(failureAt || 0), metaFinishedMs);
    if (baselineFailureMs <= 0 || !(acceptedAtMs > baselineFailureMs)) {
      return { closed: false, reason: 'stale-accept-timestamp' };
    }

    let latestAcceptedAtMs = acceptedAtMs;
    let latestAcceptedRound = ref.round;
    const roundsSubdir = path.join(topRunDir, 'rounds');
    const roundsSubStat = safeLstat(roundsSubdir);
    if (roundsSubStat) {
      if (roundsSubStat.isSymbolicLink() || !roundsSubStat.isDirectory()) {
        return { closed: false, reason: 'rounds-dir-invalid' };
      }
      for (let r = ref.round + 1, gaps = 0; r <= ref.round + 32 && gaps < 3; r += 1) {
        const rDir = path.join(roundsSubdir, String(r));
        const rStat = safeLstat(rDir);
        if (!rStat) {
          gaps += 1;
          continue;
        }
        gaps = 0;
        if (rStat.isSymbolicLink() || !rStat.isDirectory()) {
          return { closed: false, reason: `subsequent-round-${r}-invalid` };
        }
        const rMeta = readVerifiedMetaJson(path.join(rDir, 'meta.json'), realRunsRoot);
        if (!rMeta) {
          return { closed: false, reason: `subsequent-round-${r}-missing-meta` };
        }
        if (rMeta.round !== undefined && rMeta.round !== null && String(rMeta.round).trim() !== '' && Number(rMeta.round) !== r) {
          return { closed: false, reason: `subsequent-round-${r}-mismatch` };
        }
        const rOutcome = String(rMeta.outcome || '').trim().toLowerCase();
        const rStatus = String(rMeta.status || '').trim().toLowerCase();
        const rRawExit = rMeta.app_exit_code ?? rMeta.exit_code ?? rMeta.rc;
        const rHasNonZeroExit = rRawExit !== undefined && rRawExit !== null && String(rRawExit).trim() !== '' && Number(rRawExit) !== 0;
        const rIsCleanSuccess = !rHasNonZeroExit
          && !FAILURE_OUTCOMES.has(rOutcome)
          && !FAILURE_OUTCOMES.has(rStatus)
          && (SUCCESS_OUTCOMES.has(rOutcome) || SUCCESS_OUTCOMES.has(rStatus));
        if (!rIsCleanSuccess) {
          const rLine = canonicalLine(rMeta.line || '');
          const rAcc = rMeta.accept;
          const rVerdict = (rAcc && typeof rAcc === 'object' && !Array.isArray(rAcc)) ? String(rAcc.verdict || '').trim() : '';
          const rAccAtMs = (rAcc && typeof rAcc === 'object') ? parseAcceptTimestampMs(rAcc.at) : NaN;
          const rFinMs = (Number.isFinite(Number(rMeta.finished_epoch)) && Number(rMeta.finished_epoch) > 0)
            ? Math.floor(Number(rMeta.finished_epoch) * 1000)
            : 0;
          const rBaseFailMs = Math.max(baselineFailureMs, rFinMs);
          if (
            rLine !== canonLine ||
            !ACCEPT_CLOSURE_VERDICTS.has(rVerdict) ||
            !Number.isFinite(rAccAtMs) ||
            !(rAccAtMs > rBaseFailMs)
          ) {
            return { closed: false, reason: `subsequent-round-${r}-unaccepted-failure` };
          }
          latestAcceptedAtMs = Math.max(latestAcceptedAtMs, rAccAtMs);
          latestAcceptedRound = r;
        }
      }
    }

    return {
      closed: true,
      runName: ref.runName,
      round: latestAcceptedRound,
      verdict,
      acceptedAtMs: latestAcceptedAtMs,
      acceptedAt: String(accept.at).trim(),
      why: String(accept.why || '').trim(),
      evidence: `meta-accept:${ref.runName}#r${latestAcceptedRound}:${verdict}@${String(accept.at).trim()}`,
    };
  }

  return { closed: false, reason: lastReason };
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
 * - 收到更新的接手有据/成功回执，或核验到同一轮同一线真实 meta.json accept(合格/作废) 晚于原故障后自动标 resolved 并抑制；
 * - 忽略非本线/错会话/伪造正文消息。
 */
function syncBoxWithLedger({
  line,
  sessionId = '',
  box = [],
  now = Date.now(),
  env = process.env,
  homeDir,
  inboxDir,
  ledgerPath,
  runsRoot,
  persist = true,
} = {}) {
  const canonLine = canonicalLine(line);
  const ioOpts = { env, homeDir, inboxDir, ledgerPath, runsRoot };
  const ledger = loadLedger(ioOpts);
  if (!canonLine) {
    return { unresolved: [], suppressedMsgIds: new Set(), failureMetaByMsgId: new Map(), ledger };
  }

  let dirty = false;
  const sorted = [...(Array.isArray(box) ? box : [])]
    .filter((m) => m && typeof m === 'object' && !m.withdrawnAt)
    .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));

  const failureMetaByMsgId = new Map();
  const suppressedMsgIds = new Set();
  const runRefsByKey = new Map();
  const recordMsgRunRefs = (key, m) => {
    const refs = extractAuthorizedRunRefs(m, ioOpts);
    if (!refs.length) return refs;
    let bucket = runRefsByKey.get(key);
    if (!bucket) {
      bucket = [];
      runRefsByKey.set(key, bucket);
    }
    for (const ref of refs) {
      if (!bucket.some((x) => x.runName === ref.runName && x.round === ref.round)) {
        bucket.push(ref);
      }
    }
    return refs;
  };

  for (const m of sorted) {
    const c = classifyMessage(m, { line: canonLine, sessionId });
    if (c.blocked || !c.taskKey) continue;
    const key = ledgerKey(canonLine, c.taskKey);
    if (!key) continue;
    const msgAt = Number(m.at || now);
    const isUnreadMsg = !m.readAt && !m.deliveredAt;

    if (c.isFailure) {
      failureMetaByMsgId.set(m.id, c);
      const msgRefs = recordMsgRunRefs(key, m);
      const isMsgFallback = c.taskKeySource === 'msg-id-fallback';
      const topRef = isMsgFallback
        ? (msgRefs.length === 1 ? msgRefs[0] : null)
        : (msgRefs.length ? [...msgRefs].sort((a, b) => b.round - a.round)[0] : null);
      // 仅修已在跟踪、来源可唯一对上的旧提醒。保留到达和提醒次数，不重放已读历史。
      if (c.taskKeySource === 'pr-wait' && m.id && isUnreadMsg === false && !ledger.entries[key]) {
        const priorKey = ledgerKey(canonLine, extractTaskKeyDetail(m, null).taskKey);
        const prior = ledger.entries[priorKey];
        if (prior?.state === 'unresolved' && prior.origin === 'live-unread' &&
            prior.latestMsgId === m.id && prior.sourceMsgIds?.length === 1 &&
            prior.sourceMsgIds[0] === m.id &&
            (!prior.targetSessionId || !sessionId || prior.targetSessionId === sessionId) &&
            (!prior.trackedSessionId || !sessionId || prior.trackedSessionId === sessionId)) {
          ledger.entries[key] = { ...prior, key, taskKey: c.taskKey, summary: c.summary,
            statusLabel: c.statusLabel, failureKind: c.failureKind, exitCode: c.exitCode,
            fingerprint: c.fingerprint, lastUpdatedAt: now };
          delete ledger.entries[priorKey];
          dirty = true;
        }
      }
      const existing = ledger.entries[key];
      if (existing && existing.state === 'resolved' && Number(existing.resolvedAt || 0) >= msgAt) {
        // 已被更新的接手/成功回执或真实 accept 覆盖的陈旧失败 ⇒ 抑制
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
          ...(topRef ? { runName: topRef.runName, runRound: topRef.round } : {}),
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
        if (
          topRef &&
          (!existing.runName || (!isMsgFallback && existing.runName === topRef.runName && topRef.round > Number(existing.runRound || 0)))
        ) {
          existing.runName = topRef.runName;
          existing.runRound = topRef.round;
          dirty = true;
        }
        if (isNewDelivery) {
          seenIds.push(m.id);
          existing.origin = 'live-unread';
          if (!existing.trackedSessionId && sessionId) existing.trackedSessionId = String(sessionId);
          existing.sourceMsgIds = seenIds;
          existing.deliveryCount = seenIds.length;
          existing.latestMsgId = m.id;
          existing.lastFailureAt = Math.max(Number(existing.lastFailureAt || 0), msgAt);
          if (topRef && (!isMsgFallback || !existing.runName)) {
            existing.runName = topRef.runName;
            existing.runRound = Math.max(Number(existing.runRound || 0), topRef.round);
          }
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

  // 自动消除旧版全历史扫描留下的台账污染、清理来源已撤回或已修正误判的条目，并执行真实 meta.json accept 验收销项：
  const withdrawnIdSet = new Set(
    (Array.isArray(box) ? box : [])
      .filter((m) => m && typeof m === 'object' && m.withdrawnAt && m.id)
      .map((m) => m.id)
  );
  const boxMsgById = new Map(sorted.filter((m) => m.id).map((m) => [m.id, m]));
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
    if (
      trackedIds.length > 0 &&
      trackedIds.every((id) => withdrawnIdSet.has(id) || (boxMsgById.has(id) && !failureMetaByMsgId.has(id)))
    ) {
      entry.state = 'resolved';
      entry.resolvedAt = now;
      entry.resolvedBy = 'classifier-reconcile';
      entry.resolutionEvidence = 'reclassified-non-failure';
      entry.lastUpdatedAt = now;
      dirty = true;
      continue;
    }

    // 验收销项：核对同一轮同一线真实 codex-runs meta.json accept(合格/作废) 且晚于原故障
    const candidateRefs = [...(runRefsByKey.get(entry.key) || [])];
    if (entry.runName) {
      candidateRefs.push({ runName: entry.runName, round: Number(entry.runRound || 1) });
    }
    if (!candidateRefs.length && entry.summary) {
      candidateRefs.push(...extractAuthorizedRunRefs(entry.summary, ioOpts));
    }
    if (candidateRefs.length > 0) {
      const sourceMessage = trackedIds.length === 1 ? (boxMsgById.get(trackedIds[0]) || null) : null;
      const hasEntryRound = entry.runRound !== undefined && entry.runRound !== null && String(entry.runRound).trim() !== '';
      const closure = resolveRunAcceptClosure({
        line: canonLine,
        sessionId,
        entrySessionId: entry.targetSessionId || entry.trackedSessionId || '',
        taskKey: entry.taskKey,
        runName: entry.runName || '',
        round: entry.runName ? Number(entry.runRound || 1) : 1,
        expectedRound: hasEntryRound ? Number(entry.runRound) : null,
        runRefs: candidateRefs,
        message: sourceMessage,
        trackedMsgIds: trackedIds,
        failureAt: Number(entry.lastFailureAt || entry.firstSeenAt || 0),
        ...ioOpts,
      });
      if (closure.closed) {
        entry.runName = closure.runName;
        entry.runRound = closure.round;
        entry.state = 'resolved';
        entry.resolvedAt = closure.acceptedAtMs;
        entry.resolvedBy = 'agent-run-accept';
        entry.resolutionEvidence = closure.evidence;
        entry.lastUpdatedAt = now;
        dirty = true;
        continue;
      }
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
    saveLedger(ledger, ioOpts);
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
  extractAuthorizedRunRefs,
  resolveRunAcceptClosure,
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
