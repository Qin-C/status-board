#!/usr/bin/env node
/**
 * 状态板 · 把他在板上答了但还没交给这条线的事带进这一轮(给 UserPromptSubmit 用,也可手跑)
 *
 * 负责人 2026-10-06(对状态板线):「就算我可能我点了这个选项,但是我忘了发,那它后面它也会自己先去读到这个事情,那我觉得这也是OK的。
 * 只是说…这个hook的成本会不会高?…这个ROI还是需要计算一下的。」
 * 板上的卡 10-06 起可以直接点选项 / 写补充(记在本机 ~/.status-board/board-server/answers/);本脚本在他每次发话时
 * 跑 `board.py answers <本线的板>`(只读),有待处理的回答就原样塞进这一轮的上下文。
 *
 * 成本设计(他的条件是「成本要低」):
 *   · 本板和子板没有答复文件或方案入口 ⇒ 不起 python,直接静默退出(绝大多数轮走这条,约几十毫秒、0 字)。
 *   · 同一份输出对同一条会话 60 分钟内只带一次(他没粘、这条线也还没处理时,不每轮重复塞)。
 * ⛔ 纪律(与 board-pane-check.js 同一类):查询失败放行，下一轮重查；同一板连续超时从第二次起报警，其他查询错误首次报警；找不到归属板仍静默。
 *   只有拿满 5 秒的查询超时才计入单板连续超时；整轮预算用完或截短的查询留到下一轮。
 * ⭐ 1023 晚(示例-基建转负责人:「我这个事情我要还要回复那个示例群成员,这事情怎么就直接被淹没掉了?也没放在状态板上」):
 *   板上登记了对方群的行(`board.py row --chat oc_…`),`board.py chat-watch`(本机每 10 分钟)发现群里别人说了新的、这一行还没重判
 *   ⇒ 行上带 data-chat-new。这里读板文件(纯 JS 正则,不起 python),有就提醒这条线先读群、重判那一行;同一份 60 分钟内只带一次。
 * ⭐ 1026 负责人 18:43 批「收尾再查」(原话:「我板上已经回复了，但是好像你看不到……都得我提醒一下」):
 *   上面那段只在他发话时跑 ⇒ 一轮干活中途他在板上交的回答,这一轮看不到。⇒ 同一脚本也挂 Stop(参数 stop):
 *   本板有他新交的、还没贴给过这条会话的回答 ⇒ 拦一次收尾,把同一段贴进去让这一轮处理;贴过的(和发话时那份同一 key 去重)不再拦;
 *   stop_hook_active(已经被拦过一次)⇒ 不拦,免得来回。草稿(他还在写)board.py 本来就不列 ⇒ 不会因为半截的字拦。
 * 手跑:node board-answers-inject.js --session <cliSessionId>   或   --board <板文件名>   (加 stop = 按收尾那一路跑)
 * 自测:node board-answers-inject.selftest.js
 *
 * 1205 试点(依据 AI Harness #9b14):客户项目甲-总控、示例-选品按会话记已贴的卡、行和结果来源。
 *   再遇仍在板上的同一件只列号,转录新增 compact_boundary 后重贴全文。Stop 仍只因新内容拦收尾。
 *   撤回:建 ~/.status-board/board-answers-hook/disable-inject-once 即恢复旧逻辑;也可从 PILOT_BOARDS 删板。
 *
 * 否过什么、为什么:
 *   · 不把查询失败记成没答复，也不靠放宽单板超时掩盖慢查找：12-06 大扫除发现 228 条静默超时，发话钩子总共只有 10 秒。
 *   · 整轮预算导致未查或截短时不计单板失败：板没有拿满 5 秒。12-06 至 12-13 的 board-answers-hook.log
 *     有 1 次整轮预算耗尽、34 次其他首次超时、272 条 ETIMEDOUT（其中示例-选品板 179 条）和 3 条钩子超时告警。
 *   · 不把重复件整件省掉:漏接比费额度贵,11-13 起要求结果必接(出处:AI Harness #9b14 试点任务)。
 *   · 不只在 ~/.claude/boards 找板 —— 别线的板在各仓 .claude/boards/,6 天 772 次找不到板静默,负责人 10-12 在示例-选品板答的两张卡没送到(出处:7eec0fd3 10-12)
 *   · 不每轮重复塞同一份回答 —— 负责人 10-06 的条件是成本要低;同一份 60 分钟内只带一次,答案目录空就不起 python(出处:9d6ab1ff 10-06,本头注释「成本设计」)
 *   · 不把他还在写的草稿当已交 —— 半截的字会被拦下处理;只认点了「交给这条线」或停手到点的(出处:0db1ef79 10-26,负责人 10-26 18:43 批)
 *   · 不让 wake-lines 打断正忙的父板主人 —— 它这一轮收尾时本钩子会把子板回答一起带上(11-23 客户项目甲-总控 #c4a9:子板回答因只查本板被漏)
 */
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { createInterface } = require('readline');
const Q = path.join(os.homedir(), '.status-board');
const ANSWERS = process.env.BOARD_ANSWERS_HOOK_DIR || path.join(Q, 'board-server', 'answers');
const WRITES = process.env.BOARD_ANSWERS_HOOK_WRITES || path.join(Q, 'board-stop-hook', 'writes.jsonl');   // 两个 env 只给自测用
const STATE = process.env.BOARD_ANSWERS_HOOK_STATE || path.join(Q, 'board-stop-hook', 'state.json');
const SEEN = process.env.BOARD_ANSWERS_HOOK_SEEN || path.join(Q, 'board-answers-hook', 'seen.json');
const PILOT_BOARDS = new Set(['客户项目甲-总控.html', '示例-选品.html']);
const PILOT_OFF = path.join(path.dirname(SEEN), 'disable-inject-once');
const PILOT_STATE = path.join(path.dirname(SEEN), 'sessions');
const QUERY_TIMEOUT_STATE = path.join(path.dirname(SEEN), 'query-timeouts');
const NOTE_HEADING = '有新结果待接。用 row --ack <行> --say / --review / --checked 接住:\n';
const LOG = process.env.BOARD_ANSWERS_HOOK_LOG || path.join(Q, 'board-answers-hook.log');   // 1020 Harness 审计:自测别写进生产日志
// ⚠ 1012 修:原来只到 ~/.claude/boards 找板,而那里只有 3 块;其余线的板在各仓自己的 .claude/boards/ ⇒ 6 天里
//   772 次 board-file-missing,只有本线自己那块板生效过(状态板 v1.6 查出)。boards-web/ 是全机每块活板的硬链,先找它。
const BOARDS = (process.env.BOARD_ANSWERS_HOOK_BOARDS
  || [path.join(os.homedir(), '.claude', 'boards-web'), path.join(os.homedir(), '.claude', 'boards')].join(path.delimiter)).split(path.delimiter);
// 依据:投影关系记在首个板目录的 _children.json;路径覆盖只给自测用。
const CHILDREN = process.env.BOARD_ANSWERS_HOOK_CHILDREN || path.join(BOARDS[0], '_children.json');
// 依据:board.py _wake_state_file() 记录已送达的板名、卡号与回答 ts;路径覆盖只给自测用。
const WOKEN = process.env.BOARD_ANSWERS_HOOK_WOKEN || path.join(Q, 'board-server', 'woken.json');
const BOARD_OVERRIDE = process.env.BOARD_ANSWERS_HOOK_BOARD_PY;
// 未验证: board-answers-hook.log无重复提醒的有效性标注,一小时间隔无对照;11-03按重复提醒/已处理回答复盘。
const REPEAT_MS = 60 * 60 * 1000;
const NONE = '没有待处理的回答';
// ⭐ 1026 晚(示例-投流达人转):他在对话里叫你看板上的回复 = 他认为写完了 ⇒ 板上还没点交的也当作交了(board.py answers --take-drafts)
// 1103 示例-选品 v3.2:他说「板上的事项我都处理完了」没触发 ⇒ 4 张点了「记下」没点「交」的卡被当草稿;加处理完 / 弄完 / 搞定这类说法
const ASKS_BOARD = /(状态板|板上|板里|方案板|方案页)[^。!?！？\n]{0,10}(回复|回了|答了|答完|写了|写完|填了|留言|处理完|处理好|处理了|弄完|弄好|搞定)|(看|瞅|读)[^。!?！？\n]{0,6}(状态板|板上|方案板|方案页)/;
function asksBoard(prompt) { return ASKS_BOARD.test(String(prompt || '')); }
function log(line) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, new Date().toISOString() + ' ' + line + '\n'); } catch (_) {} }

const { readBoardSnapshot, isRetiredBoard, boardRetirementCheck, reportBoardIssue, BOARD_PY, BOARD_RUN } = require('./own-board');   // 1113:认板跳过已退场的板(见 own-board.js)
function ownBoard(sid) {                             // 与 board-pane-check.js 同一套找法:先 stop hook 学出来的 own,再 touch 的声明
  if (!sid) return null;
  try {
    const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    const candidates = Object.entries(st).filter(([key, entry]) => key.startsWith(sid + '::') && entry?.own)
      .map(([, entry]) => entry.own);
    const retired = boardRetirementCheck(candidates);
    for (const name of candidates) if (!retired(name)) return name;
  } catch (_) {}
  try {
    const lines = fs.readFileSync(WRITES, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try { const e = JSON.parse(lines[i]); if (e.sid === sid && e.board && !isRetiredBoard(e.board)) return path.basename(e.board); } catch (_) {}
    }
  } catch (_) {}
  return null;
}
function hasAnswers(file) {
  try { return fs.statSync(file).size > 2; } // 依据: 空答案对象序列化为 {}。
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}
function unq(v) { return String(v || '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'); }
function chatLines(t, tracker, board) {             // 1023 晚:登记的对方群里有人说了新的、这一行还没重判(见文件头)
  if (t.indexOf('data-chat-new="') < 0) return [];
  const out = [], re = /<[a-z]+\b[^>]*\bdata-chat-new="[^"]*"[^>]*>/g; let m;
  while ((m = re.exec(t))) {
    const tag = m[0], g = (n) => { const x = new RegExp('\\s' + n + '="([^"]*)"').exec(tag); return x ? unq(x[1]) : ''; };
    const ack = g('data-ack');
    if (g('data-status') === 'done' || !ack) continue;
    const tm = /<b\b[^>]*>([\s\S]*?)<\/b>/.exec(t.slice(re.lastIndex, re.lastIndex + 3000));
    const title = tm ? unq(tm[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim().slice(0, 30) : '';
    const when = g('data-chat-new');
    const chat = g('data-chat').split(',')[0];
    const line = `  · 行 ${ack}「${title}」:群 ${chat} 里 ${when.replace('T', ' ').slice(5, 16)} ${g('data-chat-who') || '对方'} 说:「${g('data-chat-say')}」(共 ${g('data-chat-n') || 1} 条)`;
    if (!tracker || tracker.fresh(['chat', board, ack, chat], [when, line], ack)) out.push(line);
  }
  return out;
}
const NOTE_MAX_CHARS = 80;
function parseStampMs(val) {
  if (val == null || val === '') return null;
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val >= 1e12 ? val : val * 1000;
  }
  const s = String(val).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n >= 1e12 ? n : n * 1000;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}
function rowUpdatedMs(tag) {
  let latest = null;
  for (const attr of ['data-upd', 'data-txt-at', 'data-chk-at', 'data-present-at']) {
    const m = new RegExp('\\s' + attr + '="([^"]+)"').exec(tag);
    if (!m) continue;
    const ms = parseStampMs(unq(m[1]));
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}
function trimNoteText(text, maxChars = NOTE_MAX_CHARS) {
  const firstLine = String(text || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  const normalized = firstLine.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const m = /^.+?(?:[。！？]|[.!?](?=\s|$))/.exec(normalized);
  const sentence = m ? m[0].trim() : normalized;
  const chars = [...sentence];
  if (chars.length <= maxChars) return sentence;
  return chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…';
}
function shortNotePath(p) {
  const cleaned = String(p || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : cleaned;
}
function noteSection(src, sid, board, tracker) {
  const out = [];
  // 依据: board.py _note_set 按来源记 JSON，codex:运行目录、inbox:线#事件号。
  for (const { 0: tag } of src.matchAll(/<[a-z]+\b[^>]*\bdata-machine-notes="[^"]*"[^>]*>/g)) {
    if (!/\sclass="[^"]*\bcrow\b/.test(tag)) continue;
    const ack = /\sdata-ack="([^"]+)"/.exec(tag)?.[1];
    if (!ack) continue;
    const raw = /\sdata-machine-notes="([^"]*)"/.exec(tag)?.[1];
    const updatedMs = rowUpdatedMs(tag);
    try {
      for (const [source, record] of Object.entries(JSON.parse(unq(raw)))) {
        const noteMs = parseStampMs(record?.ts);
        if (updatedMs !== null && noteMs !== null && updatedMs > noteMs) continue;
        const body = trimNoteText(`${record?.fail ? '处理失败，' : ''}${record?.text || ''}`);
        const shortPath = shortNotePath(record?.path);
        const line = `  · 行 ${ack}: ${body}${shortPath ? ' · 产物 ' + shortPath : ''}`;
        if (tracker) {
          if (tracker.fresh(['note', board, ack, source], [record?.ts, line], ack)) out.push(line);
        } else if (seenOnce(`note::${sid || 'nosid'}::${board}::${ack}::${source}`, JSON.stringify([record?.ts, line]))) {
          out.push(line);
        }
      }
    } catch (_) {}
  }
  if (!out.length) return '';
  return NOTE_HEADING + out.join('\n');
}
function seenOnce(key, text) {                       // 同一份输出对同一条会话 60 分钟内只带一次;第一次 ⇒ true
  const h = crypto.createHash('sha1').update(text).digest('hex');
  let seen = {}; try { seen = JSON.parse(fs.readFileSync(SEEN, 'utf8')); } catch (_) {}
  if (seen[key] && seen[key].h === h && Date.now() - seen[key].t < REPEAT_MS) return false;
  seen[key] = { h, t: Date.now() };
  try { fs.mkdirSync(path.dirname(SEEN), { recursive: true }); fs.writeFileSync(SEEN, JSON.stringify(seen)); } catch (_) {}
  return true;
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return null; }
}
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 和 post-compact-checkpoint.js 一样认主会话转录的 compact_boundary。
// 只读上次读完的换行之后追加的字节,未写完的 JSON 行留给下一次。
function transcriptCursor(file, previous) {
  if (!file) return { cursor: null, reset: Boolean(previous) };
  const fd = fs.openSync(file, 'r');
  try {
    const { dev, ino, size } = fs.fstatSync(fd);
    const sameFile = previous?.dev === dev && previous.ino === ino
      && Number.isSafeInteger(previous.offset) && previous.offset >= 0 && previous.offset <= size;
    let offset = sameFile ? previous.offset : 0;
    let reset = !sameFile;
    const buf = Buffer.alloc(256 * 1024);
    if (!sameFile) {
      // 没有可复用的去重记录,旧压缩边界无需逐条读。
      for (let end = size; end > 0;) {
        const start = Math.max(0, end - buf.length);
        const n = fs.readSync(fd, buf, 0, end - start, start);
        if (n !== end - start) throw new Error('转录读取未完成');
        const newline = buf.subarray(0, n).lastIndexOf(10);
        if (newline >= 0) { offset = start + newline + 1; break; }
        end = start;
      }
    } else {
      let partial = '';
      for (let pos = offset; pos < size;) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (!n) throw new Error('转录读取未完成');
        // 边界字段是 ASCII。latin1 一字节对应一字符,可直接计算换行偏移。
        const lines = (partial + buf.toString('latin1', 0, n)).split('\n');
        partial = lines.pop();
        pos += n;
        offset = pos - partial.length;
        for (const line of lines) {
          if (!line.includes('"compact_boundary"')) continue;
          try {
            const record = JSON.parse(line);
            if (record.type === 'system' && record.subtype === 'compact_boundary') reset = true;
          } catch (_) {}
        }
      }
    }
    return { cursor: { dev, ino, offset }, reset };
  } finally { fs.closeSync(fd); }
}

function repeatReminder(ids) {
  return ids.length ? `还有 ${ids.length} 件没接: ${ids.join('、')}\n` : '';
}

function sessionTracker(input, sid, board) {
  if (!sid || !PILOT_BOARDS.has(path.basename(board)) || fs.existsSync(PILOT_OFF)) return null;
  const file = path.join(PILOT_STATE, digest(sid) + '.json');
  const saved = readJson(file);
  let cursor, reset, readable = true;
  try { ({ cursor, reset } = transcriptCursor(input.transcript_path, saved?.cursor)); }
  catch (_) { readable = false; }
  const seen = readable && !reset ? (saved?.seen || {}) : {};
  let changed = Boolean(reset);
  const repeats = new Map();
  return {
    fresh(key, version, id) {
      const item = JSON.stringify(key);
      const hash = digest(version);
      if (seen[item] === hash) {
        repeats.set(item, id);
        return false;
      }
      seen[item] = hash;
      changed = true;
      return true;
    },
    reminder() { return repeatReminder([...repeats.values()]); },
    save() {
      if (!readable || (!saved && !Object.keys(seen).length) ||
          (!changed && saved?.cursor?.offset === cursor?.offset)) return;
      const tmp = file + '.' + process.pid + '.tmp';
      try {
        fs.mkdirSync(PILOT_STATE, { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ cursor, seen }), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch (_) { try { fs.rmSync(tmp, { force: true }); } catch (_) {} }
    }
  };
}

// board.py _answers_report:板上的卡和各方案页分组,同题号可出现在不同方案页。
function answerReport(text, board, fresh) {
  const lines = text.split('\n');
  const reportIndex = lines.findIndex(line => /:他在板上 \/ 方案页上答了 \d+ 条,还没消化$/.test(line));
  if (reportIndex < 0) return text;
  const report = lines[reportIndex];
  const count = Number(/答了 (\d+) 条/.exec(report)[1]);
  const groups = new Map();
  const items = [];
  let page = board, group = null;
  for (let start = reportIndex + 1; start < lines.length; start++) {
    const line = lines[start];
    if (line.startsWith('■ 板上的卡(')) {
      page = board;
      group = start;
    } else if (line.startsWith('■ ')) {
      const match = /^■ 方案页 (.+)\(\d+ 题\)$/.exec(line);
      if (!match) return text;
      page = match[1];
      group = start;
    } else {
      const match = /^  · \[([^\]]+)\]/.exec(line);
      if (!match) continue;
      let end = start + 1;
      while (end < lines.length && lines[end].startsWith('      ')) end++;
      items.push({ start, end, group, page, id: match[1] });
      start = end - 1;
      continue;
    }
    groups.set(group, 0);
  }
  if (!count || items.length !== count) return text;
  const omit = new Set();
  let kept = 0;
  for (const item of items) {
    if (fresh(item, lines.slice(item.start, item.end).join('\n'))) {
      kept++;
      if (groups.has(item.group)) groups.set(item.group, groups.get(item.group) + 1);
    } else {
      for (let i = item.start; i < item.end; i++) omit.add(i);
    }
  }
  if (kept === count) return text;
  if (!kept) return '';
  lines[reportIndex] = report.replace(/答了 \d+ 条/, `答了 ${kept} 条`);
  for (const [i, n] of groups) {
    if (n) lines[i] = lines[i].replace(/\(\d+ (?=张|题)/, `(${n} `);
    else omit.add(i);
  }
  return lines.filter((_, i) => !omit.has(i)).join('\n');
}
function boardFile(board) {
  for (const dir of BOARDS) {
    const file = path.join(dir, path.basename(board));
    try {
      if (fs.statSync(file, { throwIfNoEntry: false })) return file;
    } catch (err) {
      if (err.code !== 'ENOTDIR') return file;  // 让 readBoard 报告路径不可读。
    }
  }
}
function childAnswerFile(board) {
  // 依据:board_paths.answers_file_name 先 unquote、取 basename、去空白;Python quote 额外转义 !'()*。
  const decoded = board.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replace(/%/g, ''), 'hex').toString('utf8'));
  const name = path.basename(decoded).trim();
  if (!/^[^.].*\.html?$/s.test(name) || [...name].length > 200) return null;
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return path.join(ANSWERS, encoded + '.json');
}
function queryIssue(board, prefix, title, error) {
  const kind = error.code || (error.status != null ? 'exit-' + error.status : error.signal || error.name);
  const detail = String(error.stderr?.trim() || error.message).trim().replace(/\s+/g, ' ').slice(0, 500);
  log(`${prefix} verdict=ERROR(${title}: ${kind} ${detail})`);
  reportBoardIssue('board-answers-inject', title, `${board}：${kind} ${detail}`, {
    failed: false, dailyKey: [new Date().toISOString().slice(0, 10), board, kind],
  });
}
function answerPresence(file, board, prefix) {
  try { return Boolean(file && hasAnswers(file)); }
  catch (err) { queryIssue(board, prefix, '状态板答复文件检查失败', err); return null; }
}
function readBoard(file, board, prefix) {
  try { return readBoardSnapshot(file); }
  catch (err) { queryIssue(board, prefix, '状态板答复探测读板失败', err); return null; }
}
// 方案页按页名存答复，可能完全没有板名同名的文件。是否待收交给 board.py 判。
function mayHaveProposalAnswers(src) {
  return /\bdata-deep-page\s*=|\bhref\s*=\s*["'][^"']*\bproposals\//.test(src);
}

// 镜像交给 board.py 时会跨根按 inode 反查正本。已知会话仓或家目录内有同 inode 正本时直接传它。
function queryPath(file, cwd) {
  const name = path.basename(file);
  try {
    const original = fs.statSync(file, { bigint: true });
    const candidates = [path.join(os.homedir(), '.claude', 'boards', name)];
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      if (fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
        candidates.unshift(path.join(dir, '.claude', 'boards', name));
        break;
      }
      if (dir === path.dirname(dir)) break;
    }
    for (const candidate of candidates) {
      const stat = fs.statSync(candidate, { bigint: true, throwIfNoEntry: false });
      if (stat?.dev === original.dev && stat.ino === original.ino) return candidate;
    }
  } catch (_) { /* 路径提示不可用时仍走 board.py 的路径检查。 */ }
  return file;
}
async function childAnswers(board, sid, prefix, take, tracker, query) {
  const children = readJson(CHILDREN)?.[path.basename(board)];
  if (!Array.isArray(children) || !children.length) return [];
  const woken = readJson(WOKEN);
  const sections = [];
  for (const child of children) {
    const name = child?.file;
    if (typeof name !== 'string' || name !== path.basename(name)) continue;
    const childPrefix = `${prefix} child=${name}`;
    const file = boardFile(name);
    if (!file) { log(`${childPrefix} verdict=silent(board-file-missing)`); continue; }
    const src = readBoard(file, name, childPrefix);
    if (src === null) continue;
    const answerFile = childAnswerFile(name);
    if (!mayHaveProposalAnswers(src)) {
      const present = answerPresence(answerFile, name, childPrefix);
      if (present === null) continue;
      if (!present) { log(`${childPrefix} verdict=silent(no-answers-on-disk)`); continue; }
      const answers = readJson(answerFile);
      if (answers && Object.entries(answers).every(([id, rec]) =>
        !(rec?.choice || rec?.note) || (rec.ts != null && woken?.[name]?.[id] === rec.ts))) {
        log(`${childPrefix} verdict=silent(already-woken)`);
        continue;
      }
    }
    const out = await pendingAnswers(file, sid, name, childPrefix, take, tracker, query, true);
    if (out) sections.push(`【子线的卡】下面是 ${child.title || name} 的卡(子板 ${name}),他多半是在你板上的投影卡里答的:子线开着就用 SendMessage 带给它,不开着就代它处理并在子板上收卡(answer 的板参数用子板)\n${out}`);
  }
  return sections;
}
const STOP_MODE = process.argv.slice(2).includes('stop');
// settings.json 给发话 / Stop 10 / 15 秒。留 1 秒给进程启动和输出，单板维持原来的 5 秒。
const ANSWERS_TIMEOUT_MS = 5000;
// 否过什么、为什么:
// · 单次超时就报警：12-07 误报，下一轮自动重查，不丢回答。
// · 把整轮预算耗尽计作单板超时：未开查或没拿满 5 秒，留到下一轮查（见文件头 12-06 至 12-13 数据）。
// · 整个关掉超时报警：同一板连续查不到是真故障。
// 同一板连续 2 次超时开始报警。依据:12-04 起 5 次 ETIMEDOUT 均孤立单次,见 board-answers-hook.log。
function queryTimeoutFile(board) {
  return path.join(QUERY_TIMEOUT_STATE, digest(path.basename(board)));
}
function recordFirstQueryTimeout(board) {
  // 每次超时原子追加一条定长记录。用同一文件描述符检查首条，避免并发超时都被当成第一次。
  // 成功查询删除该路径，后续查询重新计数；已打开旧文件的追加不会写到新一轮的文件。
  const attempt = crypto.randomBytes(16);
  const first = Buffer.alloc(attempt.length);
  fs.mkdirSync(QUERY_TIMEOUT_STATE, { recursive: true });
  const fd = fs.openSync(queryTimeoutFile(board), 'a+', 0o600);
  try {
    if (fs.writeSync(fd, attempt) !== attempt.length || fs.readSync(fd, first, 0, first.length, 0) !== first.length) {
      throw new Error('答复查询超时记录读写不完整');
    }
    return first.equals(attempt);
  } finally {
    fs.closeSync(fd);
  }
}
function queryTimedOut(err) {
  // execFileSync 超时使用 SIGKILL；仅有信号且没有退出码时也按超时处理。
  return err.code === 'ETIMEDOUT'
    || (!err.code && err.status == null && err.signal === 'SIGKILL');
}
// Keep one interpreter for the round. Query in board order so draft submission
// and shown receipts are visible to the next board, as with individual calls.
// A single batch timeout would drop completed boards and let one slow board
// spend the full round. Kill only a stalled worker; the next board can restart it.
function answersQuery(input, budget) {
  const deadline = performance.now() + budget;
  const program = process.env.BOARD_ANSWERS_HOOK_BOARD_RUN || BOARD_RUN;
  const legacy = BOARD_OVERRIDE || (!fs.existsSync(program) && BOARD_PY);
  let worker;
  function close(kill = false) {
    if (!worker) return;
    const { proc, lines } = worker;
    worker = undefined;
    if (kill) {
      proc.kill('SIGKILL');
      lines.close();
    }
    proc.stdin.end();
  }
  function start() {
    const proc = spawn('python3', ['-X', 'utf8', program, '--answers-worker'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const current = { proc, lines, stderr: '', failure: null };
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => { current.stderr = (current.stderr + chunk).slice(-8192); });
    lines.on('close', () => { current.closed = true; });
    proc.on('error', err => { current.failure = err; lines.close(); });
    proc.stdin.on('error', err => { current.failure ||= err; lines.close(); });
    return current;
  }
  async function run(file, take) {
    const target = queryPath(file, input.cwd || process.cwd());
    const started = performance.now();
    const boardDeadline = started + ANSWERS_TIMEOUT_MS;
    const limit = Math.min(deadline, boardDeadline);
    const timeout = limit < boardDeadline ? Math.floor(deadline - started) : ANSWERS_TIMEOUT_MS;
    if (timeout <= 0) throw Object.assign(new Error('本轮答复查询已用完时间，下一轮重查'), { code: 'ROUND_TIMEOUT' });
    const timeoutCode = timeout < ANSWERS_TIMEOUT_MS ? 'ROUND_TRUNCATED_TIMEOUT' : 'ETIMEDOUT';
    if (legacy) {
      // Existing overrides supply a standalone CLI. Older installs can still
      // check answers before the launcher has been copied into place.
      try {
        return execFileSync('python3', [legacy, 'answers', target].concat(take ? ['--take-drafts'] : []),
          { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], killSignal: 'SIGKILL' });
      } catch (err) {
        if (timeoutCode === 'ROUND_TRUNCATED_TIMEOUT' && queryTimedOut(err)) err.code = timeoutCode;
        throw err;
      }
    }
    if (worker?.closed) close();
    const current = worker ||= start();
    const { proc, lines } = current;
    const result = await new Promise((resolve, reject) => {
      const onLine = line => { cleanup(); resolve(line); };
      const onClose = () => {
        cleanup();
        close();
        reject(current.failure || Object.assign(new Error('答复进程提前退出'), { stderr: current.stderr }));
      };
      const timer = setTimeout(() => {
        cleanup();
        close(true);
        reject(Object.assign(new Error('答复查询超时'), { code: timeoutCode }));
      }, Math.max(1, Math.floor(limit - performance.now())));
      function cleanup() {
        clearTimeout(timer);
        lines.off('line', onLine);
        lines.off('close', onClose);
      }
      lines.once('line', onLine);
      lines.once('close', onClose);
      proc.stdin.write(JSON.stringify([target, take]) + '\n');
    });
    const { status, out, err } = JSON.parse(result);
    if (status !== 0) throw Object.assign(new Error('答复查询退出 ' + status), { status, stderr: err });
    return out;
  }
  return { run, close };
}
async function pendingAnswers(file, sid, board, prefix, take, tracker, query, child = false) {
  let raw;
  try {
    raw = await query.run(file, take);
  } catch (err) {
    if (err.code === 'ROUND_TIMEOUT') {
      log(`${prefix} verdict=SOFT(本轮时间用完，未查，下一轮续查)`);
      return '';
    }
    if (err.code === 'ROUND_TRUNCATED_TIMEOUT') {
      log(`${prefix} verdict=SOFT(单板查询时间被整轮截短，下一轮续查)`);
      return '';
    }
    if (queryTimedOut(err)) {
      try {
        if (recordFirstQueryTimeout(board)) {
          log(`${prefix} verdict=SOFT(状态板答复查询超时: ${err.code || err.signal}，下一轮重查)`);
          return '';
        }
      } catch (stateErr) {
        queryIssue(board, prefix, '状态板答复超时计数失败', stateErr);
        return '';
      }
    }
    queryIssue(board, prefix, '状态板答复查询失败', err);
    return '';
  }
  try { fs.rmSync(queryTimeoutFile(board), { force: true }); }
  catch (err) { queryIssue(board, prefix, '状态板答复超时计数清零失败', err); }
  if (take && !child) log(`${prefix} take-drafts=1`);
  const out = raw.trim();
  if (!out || out.split('\n')[0].startsWith(NONE)) {
    if (child || !STOP_MODE) log(`${prefix} verdict=silent(none-pending)`);
    return '';
  }
  if (tracker) {
    const answers = new Map();
    const rendered = answerReport(child ? raw : out, path.basename(board), ({ page, id }, text) => {
      if (!answers.has(page)) {
        const file = childAnswerFile(page);
        answers.set(page, file ? readJson(file) : null);
      }
      // board.py 只显示到分钟;新答若仍在同一分钟,用记录的原始 ts 辨认。
      return tracker.fresh(['answer', board, page, id], [answers.get(page)?.[id]?.ts, text.trimEnd()], id);
    });
    if (rendered) log(`${prefix} verdict=${STOP_MODE ? 'BLOCK' : 'PRINTED'}(${rendered.length} chars)`);
    return rendered;
  }
  if (!seenOnce((sid || 'nosid') + '::' + board, out)) {
    log(`${prefix} verdict=silent(${STOP_MODE ? 'already-shown' : 'same-as-last, <60min'})`);
    return '';
  }
  log(`${prefix} verdict=${STOP_MODE ? 'BLOCK' : 'PRINTED'}(${out.length} chars)`);
  return child ? raw : out;
}
async function main(input) {
  const argv = process.argv.slice(2);
  const bi = argv.indexOf('--board'), si = argv.indexOf('--session');
  const sid = si >= 0 ? argv[si + 1] : (input.session_id || '');
  const tag = `sid=${String(sid).slice(0, 8)}`;
  const board = bi >= 0 ? argv[bi + 1] : ownBoard(sid);
  if (!board) { log(`${tag} verdict=silent(no-board)`); return; }
  const tracker = sessionTracker(input, sid, board);
  const query = answersQuery(input, STOP_MODE ? 14000 : 9000);
  try {
    if (STOP_MODE) await stopMain(input, sid, tag, board, tracker, query);
    else await promptMain(input, sid, tag, board, tracker, query);
  } finally {
    query.close();
  }
}
async function promptMain(input, sid, tag, board, tracker, query) {
  const file = boardFile(board);
  if (!file) { log(`${tag} board=${board} verdict=silent(board-file-missing)`); return; }
  const prefix = `${tag} board=${board}`;
  const src = readBoard(file, board, prefix);
  const notes = src === null ? '' : noteSection(src, sid, board, tracker);
  let output = notes ? notes + '\n' : '';
  const chat = src === null ? [] : chatLines(src, tracker, board);
  if (chat.length && (tracker || seenOnce('chat::' + (sid || 'nosid') + '::' + board, chat.join('\n')))) {
    log(`${tag} board=${board} verdict=CHAT(${chat.length} rows)`);
    if (!tracker) output = '';   // 非试点保留旧行为
    output += '💬 你板上这几行登记的对方群里,有人在你上次重判这一行之后说了新的(机器每 10 分钟拉一次群,不是他这一轮打的字)。'
      + '这一轮先读群(`lark-cli im +chat-messages-list --as user --chat-id <群> --order desc --page-size 10`),按新情况重判那一行'
      + '(`board.py row <板> --ack <行> --say "现在到哪了" …`,跑完板上红标自动拿掉);要他回对方 ⇒ 挂卡 `board.py ask <板> --row <行> …`:\n' + chat.join('\n') + '\n';
  }
  const take = asksBoard(input.prompt);
  const own = await ownAnswers(file, src, sid, board, prefix, take, tracker, query);
  const sections = await childAnswers(board, sid, prefix, take, tracker, query);
  if (own) sections.unshift(own);
  if (sections.length) {
    output += '📋 他在状态板上直接答了下面这些,还没粘给你(机器读的板上记录,不是他这一轮打的字)。这一轮一并处理,做法见每条后面的命令:\n' + sections.join('\n');
    if (!output.endsWith('\n')) output += '\n';
  }
  if (tracker) output += tracker.reminder();
  if (output) process.stdout.write(output);
  tracker?.save();
}
function ownAnswers(file, src, sid, board, prefix, take, tracker, query) {
  if (src === null) return '';
  const present = answerPresence(childAnswerFile(board), board, prefix);
  if (present === null) return '';
  if (present || mayHaveProposalAnswers(src)) {
    return pendingAnswers(file, sid, board, prefix, take, tracker, query);
  }
  if (!STOP_MODE) log(`${prefix} verdict=silent(no-answers-on-disk)`);
  return '';
}
async function stopMain(input, sid, tag, board, tracker, query) {
  if (input.stop_hook_active) return;                // 这一轮已经被拦过一次 ⇒ 放行
  const file = boardFile(board);
  if (!file) return;
  const prefix = `${tag} board=${board} stop`;
  const src = readBoard(file, board, prefix);
  const own = await ownAnswers(file, src, sid, board, prefix, false, tracker, query);
  const sections = await childAnswers(board, sid, prefix, false, tracker, query);
  if (own) sections.unshift(own);
  const notes = src === null ? '' : noteSection(src, sid, board, tracker);
  const answers = sections.length ? '📋 收尾前再查:这一轮里他在状态板上交了下面这些回答(机器读的板上记录,你这一轮还没见过)。'
    + '先照办再收尾,做法见每条后面的命令;只回他一句的,也要在板上收卡:\n' + sections.join('\n') : '';
  const reason = [answers, notes].filter(Boolean).join('\n');
  if (reason) process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
  tracker?.save();
}
if (require.main !== module) {
  module.exports = { answerReport, repeatReminder, trimNoteText, shortNotePath, parseStampMs, rowUpdatedMs };
} else if (process.stdin.isTTY || process.argv.includes('--board') || process.argv.includes('--session')) {
  main({}).catch(e => log('main threw (argv mode): ' + (e && e.stack || e)));
} else {
  let input = '';
  process.stdin.on('data', (c) => { input += c; });
  process.stdin.on('end', async () => {
    try { await main(JSON.parse(input || '{}')); } catch (e) { log('main threw (stdin mode): ' + (e && e.stack || e)); }
  });
}
