#!/usr/bin/env node
'use strict';
/**
 * 会话路由表与状态板共用的只读可查询目录辅助模块（无第二份地址簿）。
 * 仅复用现有单源:
 *   - 会话发现: line-registry.js (Claude / Codex / agy 实时只读快照)
 *   - 职责与明确别名: reference/rules-ondemand/line-routing.md
 *   - 状态板绑定: board_paths.py 同源配置 (team-defaults.json / board-config.json) 指向的
 *     launch-titles.json、boards-web/*.html(仅板名与 <title>)、launch-sessions.json、
 *     board-stop-hook/writes.jsonl(尾部窗口)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

// 依据: 板头提取脚本超时上限 5s，防阻塞调用方。
const EXTRACTOR_TIMEOUT_MS = 5000;
// 依据: writes.jsonl 可能长期追加，仅读末尾 256KB 即可覆盖近期各线活跃写板记录且避免大文件阻塞。
const WRITES_TAIL_BYTES = 262144;
// 依据: 24 小时内有活动的会话视为当天新鲜活跃 (fresh)。
const FRESH_WINDOW_MS = 24 * 3600 * 1000;
// 依据: 7 天内有活动与双活检测窗口保持一致，视为近期活跃 (recent)，超过则标 stale。
const RECENT_WINDOW_MS = 7 * 86400 * 1000;
// 依据: 新鲜度时间差换算为分钟的毫秒基数。
const MS_PER_MINUTE = 60000;

function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const val = JSON.parse(raw);
    return val && typeof val === 'object' ? val : null;
  } catch {
    return null;
  }
}

function resolveBoardPaths(opts = {}) {
  const explicitState = opts.boardStateDir || process.env.LINE_REGISTRY_BOARD_STATE_DIR || '';
  const explicitWeb = opts.boardWebRoot || process.env.LINE_REGISTRY_BOARD_WEB_ROOT || '';
  // 当调用方通过 INBOX_REGISTRY / LINE_REGISTRY_CLAUDE_DIR 隔离测试且未显式指定板目录时，不跨读本机真实状态板状态
  if (!explicitState && !explicitWeb && (process.env.INBOX_REGISTRY || process.env.LINE_REGISTRY_CLAUDE_DIR) && !opts.includeDefaultBoards) {
    return { disabled: true, stateDir: '', webRoot: '' };
  }
  const teamDefaults = readJsonSafe(path.join(__dirname, 'team-defaults.json'))
    || readJsonSafe(path.join(os.homedir(), '.claude', 'scripts', 'team-defaults.json'))
    || {};
  const cfgPath = expandHome(
    opts.boardConfig
    || process.env.BOARD_CONFIG
    || teamDefaults.config_path
    || '~/.status-board/board-config.json',
  );
  const userCfg = cfgPath ? (readJsonSafe(cfgPath) || {}) : {};
  const stateDir = expandHome(explicitState || userCfg.state_dir || teamDefaults.state_dir || '~/.status-board');
  const webRoot = expandHome(explicitWeb || userCfg.web_root || teamDefaults.web_root || '~/.claude/boards-web');
  return { disabled: false, stateDir, webRoot };
}

function readTailLines(filePath, maxBytes = WRITES_TAIL_BYTES) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    const size = st.size;
    if (size <= 0) return [];
    const readLen = Math.min(size, maxBytes);
    const start = size - readLen;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(readLen);
    const n = fs.readSync(fd, buf, 0, readLen, start);
    const text = buf.subarray(0, n).toString('utf8');
    const lines = text.split(/\r?\n/);
    if (start > 0 && lines.length > 0) lines.shift();
    return lines.filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function resolveExtractorPath() {
  return path.join(__dirname, 'board-scope-extract.py');
}

function scanVerifiedBoards(webRoot) {
  const verified = new Map();
  if (!webRoot) return { status: '未接', verified };
  const extractor = resolveExtractorPath();
  if (!fs.existsSync(extractor)) {
    return { status: '未接(缺少职责提取模块)', verified };
  }
  const p = cp.spawnSync('python3', [extractor, '--web-root', webRoot, '--json'], {
    encoding: 'utf8',
    timeout: EXTRACTOR_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (p.error || p.status !== 0) {
    return { status: '读取失败(extractor)', verified };
  }
  let parsed;
  try {
    parsed = JSON.parse(p.stdout || '{}');
  } catch {
    return { status: '读取失败(extractor-json)', verified };
  }
  if (parsed.status !== 'ok') {
    return { status: String(parsed.status || '读取失败'), verified };
  }
  for (const [fn, meta] of Object.entries(parsed.boards || {})) {
    if (!meta || meta.retired) continue;
    const stem = String(meta.stem || fn.slice(0, -'.html'.length));
    const titleName = String(meta.titleName || '');
    verified.set(fn, {
      board: fn,
      stem,
      stemLower: stem.toLowerCase(),
      titleName,
      titleNameLower: titleName.toLowerCase(),
      baton: meta.baton || null,
      headStamp: meta.headStamp || null,
      scope: meta.scope || '',
      scopeStatus: meta.scopeStatus || 'missing',
      scopeSource: meta.scopeSource || 'none',
      scopeReason: meta.scopeReason || '',
    });
  }
  return { status: 'ok', verified };
}

function normalizeBoardFile(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return path.basename(s);
}

function loadBoardBindings(opts = {}) {
  const paths = resolveBoardPaths(opts);
  if (paths.disabled) {
    return {
      status: '隔离跳过',
      verifiedBoards: new Map(),
      launchTitles: {},
      launchSessions: {},
      headSessions: {},
      recentWritesBySid: new Map(),
    };
  }
  const webScan = scanVerifiedBoards(paths.webRoot);
  const verifiedBoards = webScan.verified;

  const launchTitles = paths.stateDir ? (readJsonSafe(path.join(paths.stateDir, 'launch-titles.json')) || {}) : {};
  const launchSessions = paths.stateDir ? (readJsonSafe(path.join(paths.stateDir, 'launch-sessions.json')) || {}) : {};
  const headSessions = paths.stateDir
    ? (readJsonSafe(path.join(paths.stateDir, 'board-server', 'head-sessions.json'))
      || readJsonSafe(path.join(paths.stateDir, 'head-sessions.json'))
      || {})
    : {};

  const recentWritesBySid = new Map();
  if (paths.stateDir) {
    const writesFile = path.join(paths.stateDir, 'board-stop-hook', 'writes.jsonl');
    for (const line of readTailLines(writesFile, WRITES_TAIL_BYTES)) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const sid = String(rec.sid || rec.session_id || rec.sessionId || '').trim();
      const board = normalizeBoardFile(rec.board);
      const ts = Number(rec.ts || 0);
      if (!sid || !board || !verifiedBoards.has(board)) continue;
      const prev = recentWritesBySid.get(sid);
      if (!prev || ts >= prev.ts) {
        recentWritesBySid.set(sid, { board, ts });
      }
    }
  }

  return {
    status: webScan.status,
    verifiedBoards,
    launchTitles,
    launchSessions,
    headSessions,
    recentWritesBySid,
  };
}

function isOneOffTitle(title) {
  const s = String(title || '').trim();
  return s.startsWith('【') || s.startsWith('单开#');
}

function bindBoardForLine(line, lineSessions, boardData, helpers) {
  if (!boardData || !boardData.verifiedBoards || boardData.verifiedBoards.size === 0) {
    return {
      board: null,
      boardStatus: 'unknown',
      boardSource: null,
      boardCandidates: [],
      boardSessionMatches: new Map(),
    };
  }
  const { verifiedBoards, launchTitles, launchSessions, recentWritesBySid } = boardData;
  const { lineOf, normalizeTitle } = helpers;
  const normLine = normalizeTitle(line);
  const lineLower = String(line || '').trim().toLowerCase();

  // 记录每个候选板来自哪些源及匹配到的 sessionId
  const candidates = new Map();
  const boardSessionMatches = new Map();
  const addCandidate = (boardFile, source, sid = null) => {
    const b = normalizeBoardFile(boardFile);
    if (!b || !verifiedBoards.has(b)) return;
    if (!candidates.has(b)) candidates.set(b, []);
    const srcs = candidates.get(b);
    if (!srcs.includes(source)) srcs.push(source);
    if (sid) {
      if (!boardSessionMatches.has(b)) boardSessionMatches.set(b, new Set());
      boardSessionMatches.get(b).add(sid);
    }
  };

  // 1. launch-titles.json（复用现役学习映射）
  const activeTitlesNorm = new Set((lineSessions || []).map((s) => normalizeTitle(s.title)));
  const lineIsOneOff = isOneOffTitle(line);
  for (const [k, v] of Object.entries(launchTitles || {})) {
    const b = normalizeBoardFile(typeof v === 'string' ? v : v && v.board);
    if (!b || !verifiedBoards.has(b)) continue;
    if (!lineIsOneOff && isOneOffTitle(k)) continue;
    const normK = normalizeTitle(k);
    const keyLine = lineOf(k);
    if (normK === normLine || activeTitlesNorm.has(normK) || (keyLine && normalizeTitle(keyLine) === normLine)) {
      addCandidate(b, 'launch-titles');
    }
  }

  // 2. boards-web 现役板精确文件名或 <title>（去尾「状态板」）
  for (const info of verifiedBoards.values()) {
    if (info.stemLower === lineLower || normalizeTitle(info.stem) === normLine) {
      addCandidate(info.board, 'exact-board');
    } else if (info.titleName && (info.titleNameLower === lineLower || normalizeTitle(info.titleName) === normLine)) {
      addCandidate(info.board, 'board-title');
    }
  }

  // 3. launch-sessions.json（匹配 Claude desktopSessionId 或 sessionId）
  for (const s of lineSessions || []) {
    const keys = [s.desktopSessionId, s.sessionId].filter(Boolean);
    for (const k of keys) {
      const val = launchSessions[k];
      if (!val) continue;
      const b = normalizeBoardFile(typeof val === 'string' ? val : val.board);
      if (b && verifiedBoards.has(b)) {
        addCandidate(b, 'launch-sessions', s.sessionId);
      }
    }
  }

  // 4. board-stop-hook/writes.jsonl（匹配活跃会话 sid）
  for (const s of lineSessions || []) {
    const keys = [s.sessionId, s.desktopSessionId].filter(Boolean);
    for (const k of keys) {
      const rec = recentWritesBySid.get(k);
      if (rec && verifiedBoards.has(rec.board)) {
        addCandidate(rec.board, 'writes-log', s.sessionId);
      }
    }
  }

  const candList = [...candidates.keys()];
  if (candList.length === 0) {
    return {
      board: null,
      boardStatus: 'unknown',
      boardSource: null,
      boardCandidates: [],
      boardSessionMatches,
    };
  }
  if (candList.length === 1) {
    const only = candList[0];
    return {
      board: only,
      boardStatus: 'verified',
      boardSource: candidates.get(only)[0],
      boardCandidates: [only],
      boardSessionMatches,
    };
  }
  return {
    board: null,
    boardStatus: 'conflict',
    boardSource: null,
    boardCandidates: candList.sort(),
    boardSessionMatches,
  };
}

function parseVersionTuple(verStr) {
  const s = String(verStr || '').trim().replace(/^v/i, '');
  if (!s) return null;
  const parts = s.split('.').map((p) => Number(p));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

function compareVersionTuples(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

/**
 * 双活交接主权判定：仅凭已确认的交接证据选主，绝不凭低版本、旧 launch-sessions 或最近活跃时间猜主。
 * 优先级：
 *   1. 调用方显式传入 confirmedPrimary[line]（明确指定已确认接班者）
 *   2. 唯一已核板在 head-sessions.json 中的接班认领记录（唯一匹配当前某活跃会话）
 *   3. 唯一已核板板头 data-head-ok 接班戳 + 棒次一致（由 board.py head 写入，唯一匹配当前某活跃会话版本）
 *   4. 无上述明确交接证据 ⇒ 返回 null（handoffConfirmed=false，目录列候选、严格解析拒猜）
 */
function pickIncumbentSession(line, activePeers, opts = {}) {
  if (!Array.isArray(activePeers) || activePeers.length === 0) {
    return { incumbent: null, handoffConfirmed: false, reason: 'none' };
  }
  if (activePeers.length === 1) {
    return { incumbent: activePeers[0], handoffConfirmed: true, reason: 'single-active' };
  }

  const confirmedMap = opts.confirmedPrimary || {};
  const confirmedVal = confirmedMap[line];
  if (confirmedVal) {
    const hits = activePeers.filter(
      (s) => s.sessionId === confirmedVal || s.desktopSessionId === confirmedVal || s.title === confirmedVal,
    );
    if (hits.length === 1) {
      return { incumbent: hits[0], handoffConfirmed: true, reason: 'explicit-confirmed' };
    }
  }

  const verifiedBoard = opts.verifiedBoard || null;
  const normalizeTitleFn = typeof opts.normalizeTitle === 'function'
    ? opts.normalizeTitle
    : (t) => String(t || '').trim().toLowerCase();
  const extractVersion = opts.extractVersion;

  const verifiedBoards = opts.boardData && opts.boardData.verifiedBoards ? opts.boardData.verifiedBoards : null;
  const boardMeta = (verifiedBoard && verifiedBoards && verifiedBoards.has(verifiedBoard)) ? verifiedBoards.get(verifiedBoard) : null;
  const boardStamp = String((boardMeta && boardMeta.headStamp) || '').trim().toLowerCase();
  const boardBaton = String((boardMeta && boardMeta.baton) || '').trim().toLowerCase();
  const boardHeaderConflict = Boolean(boardStamp && boardBaton && boardStamp !== boardBaton);

  // 2. head-sessions.json 认领记录（board.py head / boards-server.py 写入）；若板头已有不一致的棒次/盖戳（陈旧记录或陈旧板头），拒绝确认
  const headSessions = opts.boardData && opts.boardData.headSessions ? opts.boardData.headSessions : {};
  if (verifiedBoard && !boardHeaderConflict && headSessions && typeof headSessions === 'object') {
    const rec = headSessions[verifiedBoard];
    if (rec && typeof rec === 'object') {
      const recSid = String(rec.sessionId || '').trim();
      const recTitle = String(rec.title || '').trim();
      const recBaton = String(rec.baton || '').trim().toLowerCase();
      let hits = [];
      if (recSid) {
        hits = activePeers.filter((s) => s.sessionId === recSid || s.desktopSessionId === recSid);
      } else if (recTitle) {
        const normRecTitle = normalizeTitleFn(recTitle);
        hits = activePeers.filter((s) => normalizeTitleFn(s.title) === normRecTitle);
      }
      if (hits.length === 1) {
        const peerVer = typeof extractVersion === 'function' ? String(extractVersion(hits[0].title) || '').toLowerCase() : '';
        const recTitleVer = (recTitle && typeof extractVersion === 'function') ? String(extractVersion(recTitle) || '').toLowerCase() : '';
        const titleVerOk = !recTitleVer || !peerVer || peerVer === recTitleVer;
        const batonOk = !recBaton || !peerVer || peerVer === recBaton;
        const boardBatonOk = !boardBaton || !peerVer || peerVer === boardBaton;
        const boardStampOk = !boardStamp || !peerVer || peerVer === boardStamp;
        if (titleVerOk && batonOk && boardBatonOk && boardStampOk) {
          return { incumbent: hits[0], handoffConfirmed: true, reason: 'board-head-session' };
        }
      }
    }
  }

  // 3. 已核板板头 data-head-ok（board.py head 盖戳）与棒次一致，且唯一匹配某活跃会话版本
  if (verifiedBoard && boardMeta && !boardHeaderConflict && typeof extractVersion === 'function') {
    if (boardStamp && (!boardBaton || boardBaton === boardStamp)) {
      const hits = activePeers.filter((s) => String(extractVersion(s.title) || '').toLowerCase() === boardStamp);
      if (hits.length === 1) {
        return { incumbent: hits[0], handoffConfirmed: true, reason: 'board-head-stamp' };
      }
    }
  }

  const reason = boardHeaderConflict ? 'stale-board-header' : (verifiedBoard ? 'ambiguous-dual-active' : 'no-verified-board');
  return { incumbent: null, handoffConfirmed: false, reason };
}

function computeFreshness(lastActivityAt, nowMs = Date.now()) {
  const at = Number(lastActivityAt || 0);
  if (!Number.isFinite(at) || at <= 0) {
    return { freshness: 'unknown', ageMinutes: null };
  }
  const ageMs = Math.max(0, nowMs - at);
  const ageMinutes = Math.floor(ageMs / MS_PER_MINUTE);
  if (ageMs <= FRESH_WINDOW_MS) return { freshness: 'fresh', ageMinutes };
  if (ageMs <= RECENT_WINDOW_MS) return { freshness: 'recent', ageMinutes };
  return { freshness: 'stale', ageMinutes };
}

function sanitizeSourceStatus(status) {
  const s = String(status || '').trim();
  if (!s) return 'unknown';
  // 不泄露本地文件系统绝对路径
  return s.replace(/\/[^\s)）]+/g, '<local>');
}

function bindBoardsForLines(snapshot, boardData, helpers) {
  const prepared = [];
  const byLine = new Map();
  const byVerifiedBoard = new Map();
  const warnings = [];
  for (const item of snapshot.lines || []) {
    const lineSessions = helpers.collectLineSessions(item.line, snapshot);
    const boardBind = bindBoardForLine(item.line, lineSessions, boardData, helpers);
    const rec = { item, lineSessions, boardBind, sharedConflict: null };
    prepared.push(rec);
    byLine.set(item.line, rec);
    if (boardBind.boardStatus === 'verified' && boardBind.board) {
      if (!byVerifiedBoard.has(boardBind.board)) byVerifiedBoard.set(boardBind.board, []);
      byVerifiedBoard.get(boardBind.board).push(rec);
    }
  }
  for (const [boardName, owners] of byVerifiedBoard.entries()) {
    if (owners.length <= 1) continue;
    const ownerNames = owners.map((o) => o.item.line);
    warnings.push(`板绑定冲突: 「${boardName}」同时命中多条活跃线(${ownerNames.join(' / ')})，已清空 board 字段并标 conflict`);
    for (const o of owners) {
      o.boardBind = {
        ...o.boardBind,
        board: null,
        boardStatus: 'conflict',
        boardSource: null,
        boardCandidates: [boardName],
      };
      o.sharedConflict = { type: 'shared-board', board: boardName, lines: ownerNames };
    }
  }
  return { prepared, byLine, byVerifiedBoard, warnings };
}

function resolveLineDuty(boardBind, sharedConflict, boardData) {
  if (boardBind && boardBind.boardStatus === 'verified' && boardBind.board && boardData && boardData.verifiedBoards && boardData.verifiedBoards.has(boardBind.board)) {
    const bMeta = boardData.verifiedBoards.get(boardBind.board);
    return {
      scope: bMeta.scope || '',
      scopeStatus: bMeta.scopeStatus || 'missing',
      scopeSource: bMeta.scopeSource || 'none',
      scopeReason: bMeta.scopeReason || '',
      board: boardBind.board,
      boardStatus: 'verified',
    };
  }
  if (boardBind && boardBind.boardStatus === 'conflict') {
    return {
      scope: '',
      scopeStatus: 'board-conflict',
      scopeSource: 'none',
      scopeReason: sharedConflict ? 'board-shared-conflict' : 'board-multi-match',
      board: null,
      boardStatus: 'conflict',
    };
  }
  if (boardData && boardData.status && boardData.status !== 'ok') {
    return {
      scope: '',
      scopeStatus: 'unavailable',
      scopeSource: 'none',
      scopeReason: 'boards-unavailable',
      board: null,
      boardStatus: 'unknown',
    };
  }
  return {
    scope: '',
    scopeStatus: 'board-unknown',
    scopeSource: 'none',
    scopeReason: 'board-unknown',
    board: null,
    boardStatus: 'unknown',
  };
}

function resolveDutyScopeMap(snapshot, opts = {}) {
  const helpers = opts.helpers;
  if (!helpers) throw new Error('resolveDutyScopeMap requires helpers');
  const boardData = opts.boardData || loadBoardBindings(opts);
  const bound = bindBoardsForLines(snapshot, boardData, helpers);
  const dutyByLine = new Map();
  const activeOwnersByBoard = new Map();
  for (const rec of bound.prepared) {
    dutyByLine.set(rec.item.line, resolveLineDuty(rec.boardBind, rec.sharedConflict, boardData));
    if (rec.boardBind.boardStatus === 'verified' && rec.boardBind.board) {
      activeOwnersByBoard.set(rec.boardBind.board, rec.item.line);
    }
  }
  for (const extraLine of opts.extraLines || []) {
    const name = String(extraLine || '').trim();
    if (!name || dutyByLine.has(name)) continue;
    const bBind = bindBoardForLine(name, [], boardData, helpers);
    let sharedConflict = null;
    let effectiveBind = bBind;
    if (bBind.boardStatus === 'verified' && bBind.board && activeOwnersByBoard.has(bBind.board) && activeOwnersByBoard.get(bBind.board) !== name) {
      sharedConflict = { type: 'shared-board', board: bBind.board, lines: [activeOwnersByBoard.get(bBind.board), name] };
      effectiveBind = { ...bBind, board: null, boardStatus: 'conflict', boardSource: null, boardCandidates: [bBind.board] };
    }
    dutyByLine.set(name, resolveLineDuty(effectiveBind, sharedConflict, boardData));
  }
  return {
    boardData,
    boardsStatus: sanitizeSourceStatus(boardData.status),
    bound,
    byLine: dutyByLine,
    warnings: bound.warnings,
  };
}

function buildCatalog(snapshot, opts = {}) {
  const helpers = opts.helpers;
  if (!helpers) throw new Error('buildCatalog requires helpers');
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const boardData = opts.boardData || loadBoardBindings(opts);
  const routing = snapshot.routing || { entries: [], pointers: [], byLine: new Map(), aliases: new Map(), aliasesByTarget: new Map() };
  const aliasesByTarget = routing.aliasesByTarget || new Map();
  const aliasesMap = routing.aliases || new Map();

  const activeLineNames = new Set((snapshot.lines || []).map((l) => helpers.normalizeTitle(l.line)));
  const entries = [];
  // 第一阶段：先绑定所有线的板并检测跨线共享板冲突，确保冲突板不提供 scope 也不作为交接证据
  const { prepared, warnings } = bindBoardsForLines(snapshot, boardData, helpers);

  for (const { item, lineSessions, boardBind, sharedConflict } of prepared) {
    const aliases = aliasesByTarget.get(item.line) || [];
    const conflicts = [];
    const unknowns = [];

    // 检查别名冲突：当前线是某个已配置别名的源名，且原主线仍未归档活跃
    let aliasConflict = null;
    const normLine = helpers.normalizeTitle(item.line);
    const aliasRule = aliasesMap.get(normLine);
    if (aliasRule && activeLineNames.has(helpers.normalizeTitle(aliasRule.targetLine))) {
      aliasConflict = {
        alias: item.line,
        ownerLine: aliasRule.targetLine,
        reason: '原主线未归档，别名不可提前换主',
      };
      conflicts.push('alias_owner_active');
      warnings.push(`别名冲突: 「${item.line}」是「${aliasRule.targetLine}」的明确别名，原主线仍活跃，禁止提前换主`);
    }

    // 检查是否有活跃会话直接占用了本线的某个明确别名
    for (const al of aliases) {
      if (activeLineNames.has(helpers.normalizeTitle(al))) {
        if (!conflicts.includes('alias_overlap')) conflicts.push('alias_overlap');
      }
    }

    let chosenTitle = item.title;
    let chosenEngine = item.engine;
    let chosenStatus = item.status;
    let chosenAt = item.lastActivityAt;
    let chosenLastActive = item.lastActive;
    let addressState = 'confirmed';
    let handoffConfirmed = true;
    let dualMeta = null;

    let normalizedConfirmedPrimary = opts.confirmedPrimary;
    if (opts.confirmedPrimary && typeof opts.confirmedPrimary === 'object') {
      normalizedConfirmedPrimary = { ...opts.confirmedPrimary };
      for (const [k, v] of Object.entries(opts.confirmedPrimary)) {
        const normK = helpers.normalizeTitle(helpers.lineOf(k) || k);
        const aRule = aliasesMap.get(normK);
        if (aRule && aRule.targetLine && !(aRule.targetLine in normalizedConfirmedPrimary)) {
          normalizedConfirmedPrimary[aRule.targetLine] = v;
        }
      }
    }

    if (item.dualActive) {
      const activePeers = (item.activeEngines || []).map((ae) => {
        const full = lineSessions.find((s) => s.sessionId === ae.sessionId) || ae;
        return full;
      });
      const pickOpts = {
        confirmedPrimary: normalizedConfirmedPrimary,
        boardData,
        verifiedBoard: boardBind.boardStatus === 'verified' ? boardBind.board : null,
        extractVersion: helpers.extractVersion,
        normalizeTitle: helpers.normalizeTitle,
      };
      let pick = pickIncumbentSession(item.line, activePeers, pickOpts);
      if (!pick.handoffConfirmed && lineSessions.length > activePeers.length) {
        const fallbackPick = pickIncumbentSession(item.line, lineSessions, pickOpts);
        if (fallbackPick.handoffConfirmed && fallbackPick.incumbent) {
          pick = fallbackPick;
        }
      }
      handoffConfirmed = pick.handoffConfirmed;
      if (!handoffConfirmed) {
        addressState = 'conflict-dual-active';
        conflicts.push('dual_active_unconfirmed_handoff');
        warnings.push(
          `双活未确认交棒: 线「${item.line}」同时活跃(${activePeers.map((p) => `${p.engine}:${p.title}`).join(' / ')})，无明确交接证据前仅列候选不猜主`,
        );
      }
      if (handoffConfirmed && pick.incumbent) {
        chosenTitle = pick.incumbent.title;
        chosenEngine = pick.incumbent.engine;
        chosenStatus = pick.incumbent.status || item.status;
        chosenAt = pick.incumbent.lastActivityAt;
        chosenLastActive = pick.incumbent.lastActive || helpers.formatTime(pick.incumbent.lastActivityAt);
      } else {
        chosenTitle = null;
        chosenEngine = 'unknown';
        chosenStatus = 'conflict';
        chosenAt = 0;
        chosenLastActive = '-';
        unknowns.push('currentAddress');
      }
      dualMeta = {
        primaryPolicy: handoffConfirmed ? 'confirmed-handoff' : 'candidates-only-no-guess',
        incumbentReason: pick.reason,
        incumbent: (handoffConfirmed && pick.incumbent) ? {
          engine: pick.incumbent.engine,
          title: pick.incumbent.title,
          status: pick.incumbent.status || 'unknown',
          lastActive: pick.incumbent.lastActive || helpers.formatTime(pick.incumbent.lastActivityAt),
        } : null,
        activeSessions: activePeers.map((p) => {
          const pf = computeFreshness(p.lastActivityAt, nowMs);
          return {
            engine: p.engine,
            title: p.title,
            status: p.status || 'unknown',
            lastActive: p.lastActive || helpers.formatTime(p.lastActivityAt),
            freshness: pf.freshness,
          };
        }),
      };
    } else if (lineSessions.length >= 2) {
      const dormantPick = pickIncumbentSession(item.line, lineSessions, {
        confirmedPrimary: normalizedConfirmedPrimary,
        boardData,
        verifiedBoard: boardBind.boardStatus === 'verified' ? boardBind.board : null,
        extractVersion: helpers.extractVersion,
        normalizeTitle: helpers.normalizeTitle,
      });
      if (dormantPick.handoffConfirmed && dormantPick.incumbent && dormantPick.incumbent.sessionId !== item.sessionId) {
        chosenTitle = dormantPick.incumbent.title;
        chosenEngine = dormantPick.incumbent.engine;
        chosenStatus = dormantPick.incumbent.status || item.status;
        chosenAt = dormantPick.incumbent.lastActivityAt;
        chosenLastActive = dormantPick.incumbent.lastActive || helpers.formatTime(dormantPick.incumbent.lastActivityAt);
      }
    }

    if (aliasConflict && addressState === 'confirmed') {
      addressState = 'conflict-alias';
    }

    // 目录 scope 仅来自唯一绑定的已核状态板板头长期职责主句；未核明/临时进度/无板/冲突板一律留空并给来源状态
    const { scope, scopeStatus, scopeSource, scopeReason } = resolveLineDuty(boardBind, sharedConflict, boardData);

    const freshInfo = computeFreshness(chosenAt, nowMs);
    if (!scope) unknowns.push('scope');
    if (boardBind.boardStatus === 'unknown') unknowns.push('board');
    if (boardBind.boardStatus === 'conflict') {
      conflicts.push(sharedConflict ? 'board_shared_conflict' : 'board_multi_match');
    }
    if (freshInfo.freshness === 'unknown') unknowns.push('freshness');

    entries.push({
      line: item.line,
      title: chosenTitle,
      engine: chosenEngine,
      status: chosenStatus,
      scope,
      scopeStatus,
      scopeSource,
      scopeReason,
      board: boardBind.board,
      dualActive: Boolean(item.dualActive),
      freshness: freshInfo.freshness,
      lastActive: chosenLastActive || '-',
      ageMinutes: freshInfo.ageMinutes,
      boardStatus: boardBind.boardStatus,
      boardSource: boardBind.boardSource,
      boardCandidates: boardBind.boardCandidates,
      ...(sharedConflict ? { boardConflict: sharedConflict } : {}),
      aliases,
      addressState,
      handoffConfirmed,
      ...(dualMeta || {}),
      ...(aliasConflict ? { aliasConflict } : {}),
      conflicts,
      unknowns,
    });
  }

  // 可选过滤：--line（支持明确别名）、--board、--active-only
  let filtered = entries;
  if (opts.lineFilter) {
    const rawFilter = String(opts.lineFilter).trim();
    const baseFilter = helpers.lineOf(rawFilter) || rawFilter;
    const normFilter = helpers.normalizeTitle(baseFilter);
    const aliasHit = aliasesMap.get(normFilter);
    const exactMatch = filtered.filter((e) => helpers.normalizeTitle(e.line) === normFilter);
    if (exactMatch.length) {
      filtered = exactMatch;
    } else if (aliasHit) {
      const targetNorm = helpers.normalizeTitle(aliasHit.targetLine);
      filtered = filtered.filter((e) => helpers.normalizeTitle(e.line) === targetNorm);
    } else {
      filtered = [];
    }
  }
  if (opts.boardFilter) {
    const rawBoard = normalizeBoardFile(opts.boardFilter);
    const normBoard = rawBoard.toLowerCase();
    const withHtml = normBoard.endsWith('.html') ? normBoard : `${normBoard}.html`;
    filtered = filtered.filter((e) => {
      if (e.board && e.board.toLowerCase() === withHtml) return true;
      return (e.boardCandidates || []).some((b) => b.toLowerCase() === withHtml);
    });
  }
  if (opts.activeOnly) {
    filtered = filtered.filter((e) => e.freshness === 'fresh' || e.freshness === 'recent' || e.status === 'busy');
  }

  const summary = {
    total: filtered.length,
    verifiedBoards: filtered.filter((e) => e.boardStatus === 'verified').length,
    unknownBoards: filtered.filter((e) => e.boardStatus === 'unknown').length,
    boardConflicts: filtered.filter((e) => e.boardStatus === 'conflict').length,
    dualActiveCount: filtered.filter((e) => e.dualActive).length,
    aliasConflicts: filtered.filter((e) => e.conflicts.includes('alias_owner_active') || e.conflicts.includes('alias_overlap')).length,
  };

  return {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    sources: {
      claude: sanitizeSourceStatus(snapshot.sources?.claude),
      codex: sanitizeSourceStatus(snapshot.sources?.codex),
      agy: sanitizeSourceStatus(snapshot.sources?.agy),
      routing: sanitizeSourceStatus(snapshot.sources?.routing),
      boards: sanitizeSourceStatus(boardData.status),
    },
    summary,
    warnings,
    entries: filtered,
  };
}

function formatCatalogText(catalog) {
  const out = [];
  out.push(
    `数据源: claude=${catalog.sources.claude} | codex=${catalog.sources.codex} | agy=${catalog.sources.agy} | routing=${catalog.sources.routing} | boards=${catalog.sources.boards}`,
  );
  if (!catalog.entries.length) {
    out.push('(无匹配目录项)');
    return out.join('\n');
  }
  out.push('线名\t当前标题\t平台\t状态\t板名\t双活\t新鲜度\t冲突/未知\t职责');
  for (const e of catalog.entries) {
    const boardLabel = e.boardStatus === 'verified'
      ? e.board
      : (e.boardStatus === 'conflict' ? `冲突(${(e.boardCandidates || []).join('/')})` : '未知');
    const dualLabel = e.dualActive
      ? (e.handoffConfirmed ? '双活(已交棒)' : '双活(未交棒)')
      : '否';
    const flags = [
      ...e.conflicts.map((c) => `冲突:${c}`),
      ...e.unknowns.map((u) => `未知:${u}`),
    ].join(',') || '-';
    out.push([
      e.line,
      e.title || '未知',
      e.engine,
      e.status,
      boardLabel,
      dualLabel,
      `${e.freshness}(${e.lastActive})`,
      flags,
      e.scope || '-',
    ].join('\t'));
  }
  return out.join('\n');
}

module.exports = {
  resolveBoardPaths,
  scanVerifiedBoards,
  loadBoardBindings,
  bindBoardForLine,
  bindBoardsForLines,
  resolveLineDuty,
  resolveDutyScopeMap,
  pickIncumbentSession,
  computeFreshness,
  sanitizeSourceStatus,
  buildCatalog,
  formatCatalogText,
};
