#!/usr/bin/env node
'use strict';
/**
 * 统一线路登记表 —— 三家原生源只读自动聚合(绝不手维护) + 路由表「什么事找谁」查询:
 *   1. Claude: ~/Library/Application Support/Claude/claude-code-sessions/<acct>/<org>/local_*.json
 *   2. Codex:  ~/.codex/state_5.sqlite 的 threads 表(只读打开)
 *   3. agy:    agy conversations list(不可用或无命名常驻线时标「未接」)
 *   4. 路由表: ~/.claude/reference/rules-ondemand/line-routing.md(表格与项目指路自动解析，不写死线名)
 *
 * 用法:
 *   node ~/.claude/scripts/line-registry.js list [--json]
 *   node ~/.claude/scripts/line-registry.js resolve <线名> [--json]
 *   node ~/.claude/scripts/line-registry.js who <事由关键词> [--json]
 *   node ~/.claude/scripts/line-registry.js catalog [--json] [--line <线名>] [--board <板名>] [--active-only]
 *
 * 测试/隔离环境变量:
 *   LINE_REGISTRY_CLAUDE_DIR / INBOX_REGISTRY
 *   LINE_REGISTRY_CLAUDE_SESS_DIR / INBOX_SESS_DIR
 *   LINE_REGISTRY_CODEX_DB / CODEX_HOME
 *   LINE_REGISTRY_CODEX_SOCKET / CODEX_DAEMON_SOCKET
 *   LINE_REGISTRY_AGY_CMD
 *   LINE_REGISTRY_DUAL_ACTIVE_MS
 *   LINE_REGISTRY_ROUTING_FILE
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const lineCatalog = require('./line-catalog');
const lineAlias = require('./line-alias');

// 依据: agy conversations list 本机离线 CLI 查询通常 <1s，5s 封顶防阻塞调用方。
const AGY_TIMEOUT_MS = 5000;
// 依据: agy 按最近修改时间取前 50 条即可覆盖近期活跃会话，避免全量 500+ 条拖慢查询。
const AGY_LIST_LIMIT = 50;
// 依据: 搬家试跑窗口 24~48h 及周级换棒周期内，两家未归档会话活跃时间差在 7 天内判为双活冲突；隔数月的陈旧副本不误报双活。
const DUAL_ACTIVE_WINDOW_MS = 7 * 86400e3;
// 依据: 未显式命名的会话首行标题不超过 60 字才可能是线名而非长任务提示词。
const UNNAMED_TITLE_CAP = 60;
// 依据: 找不到线时近似标题提示前缀取前 4 字，与 inbox.js 保持一致。
const NEAR_PREFIX_LEN = 4;
// 依据: 找不到线时近似候选最多列 5 条，避免刷屏。
const NEAR_CANDIDATES_CAP = 5;
// 依据: sqlite3 CLI 兜底只读查询本地文件上限 5s 防锁死。
const SQLITE_CLI_TIMEOUT_MS = 5000;
// 依据: who 子命令多条命中按相关度最多列前 3 条，避免刷屏。
const WHO_TOP_K = 3;
// 依据: list/resolve 每条线「它管什么」一句话摘要封顶 60 字，保证单行表格可读。
const SCOPE_SUMMARY_CAP = 60;
// 依据: 兜底线默认从 line-routing.md 解析；仅当文件缺失或未写兜底规则时回退到 AI Harness。
const DEFAULT_FALLBACK_LINE = 'AI Harness';

const WORKER_PROMPT_HEAD = /^(?:本机常有|无需读|只做一件事|只回复|请只回复|Reply with|Run (?:the|these)|Do these steps|Without using|This is a harness|用你自带的)/i;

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

function stripTrailingParens(title) {
  let text = String(title || '').trim();
  const pairs = { '(': ')', '（': '）' };
  while (text) {
    const end = text.at(-1);
    if (end !== ')' && end !== '）') break;
    const closers = [];
    let i = text.length;
    do {
      const ch = text[--i];
      if (ch === ')' || ch === '）') closers.push(ch);
      else if (pairs[ch]) {
        if (pairs[ch] !== closers.at(-1)) break;
        closers.pop();
      }
    } while (i > 0 && closers.length);
    if (closers.length) break;
    text = text.slice(0, i).trimEnd();
  }
  return text;
}

function normalizeTitle(title) {
  return String(title || '')
    .replace(/\u3000/g, ' ')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)/g, ')')
    .trim()
    .toLowerCase();
}

function extractVersion(title) {
  const base = stripTrailingParens(title);
  const m = /(?:^|[\s_-])(v[0-9]+(?:\.[0-9]+)*)$/i.exec(base);
  return m ? m[1].toLowerCase() : '';
}

function hasExplicitTargetSpec(title) {
  const raw = String(title || '').trim();
  const base = lineOf(raw);
  if (!raw || !base) return false;
  return normalizeTitle(raw) !== normalizeTitle(base);
}

function isMachineSender(from) {
  return /[（(]机器|codex-run|gemini-app-run|持续故障看门|信箱看门/i.test(String(from || ''));
}

function formatTime(ms) {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '-';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isVoiceNoiseTitle(title) {
  const s = String(title || '').trim();
  return !s || s.startsWith('🎙') || s === 'New voice chat';
}

function isPlausibleUnnamedTitle(rawTitle, source = '') {
  const first = String(rawTitle || '').split(/\r?\n/)[0].trim();
  if (!first || first === '(untitled)' || isVoiceNoiseTitle(first)) return false;
  if (first.endsWith('…') || first.length > UNNAMED_TITLE_CAP) return false;
  if (WORKER_PROMPT_HEAD.test(first) || /[。！？；;]/.test(first)) return false;
  if (/\bv\d+(?:\.\d+)*\b/i.test(first)) return true;
  if (source === 'exec' || /[:：]/.test(first)) return false;
  return first.length <= 32;
}

function resolveRoutingFile(opts = {}) {
  if (opts.routingFile) return opts.routingFile;
  if (process.env.LINE_REGISTRY_ROUTING_FILE) return process.env.LINE_REGISTRY_ROUTING_FILE;
  const sibling = path.resolve(__dirname, '..', 'reference', 'rules-ondemand', 'line-routing.md');
  if (fs.existsSync(sibling)) return sibling;
  return path.join(os.homedir(), '.claude', 'reference', 'rules-ondemand', 'line-routing.md');
}

function splitMarkdownRow(rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorCells(cells) {
  return Array.isArray(cells) && cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function summarizeScope(ownsText, cap = SCOPE_SUMMARY_CAP) {
  const clean = String(ownsText || '')
    .replace(/^⭐\s*/u, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!clean) return '';
  if (clean.length <= cap) return clean;
  return `${clean.slice(0, cap - 1).trimEnd()}…`;
}

function splitTopLevel(str, delimiters) {
  const s = String(str || '');
  const delimSet = new Set(delimiters);
  const parts = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '（') {
      depth += 1;
      cur += ch;
    } else if (ch === ')' || ch === '）') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (depth === 0 && delimSet.has(ch)) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function findTopLevelArrow(str) {
  const s = String(str || '');
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '（') {
      depth += 1;
    } else if (ch === ')' || ch === '）') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      if (ch === '→') return { index: i, length: 1 };
      if (ch === '-' && s[i + 1] === '>') return { index: i, length: 2 };
    }
  }
  return null;
}

function extractTopLevelParens(str) {
  const s = String(str || '');
  const groups = [];
  let outside = '';
  let depth = 0;
  let curGroup = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '（') {
      if (depth === 0) {
        curGroup = '';
      } else {
        curGroup += ch;
      }
      depth += 1;
    } else if ((ch === ')' || ch === '）') && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        groups.push(curGroup.trim());
        curGroup = '';
      } else {
        curGroup += ch;
      }
    } else if (depth > 0) {
      curGroup += ch;
    } else {
      outside += ch;
    }
  }
  if (depth > 0 && curGroup) {
    outside += `(${curGroup}`;
  }
  return { outside: outside.trim(), groups };
}

function cleanTargetText(text) {
  return String(text || '').replace(/\*\*/g, '').replace(/`/g, '').trim();
}

function isRepoGuideTarget(text) {
  return /(?:仓(?:里|内|中)?.*分工|分工表|各(?:自)?仓.*分工)/.test(String(text || ''));
}

function parsePointerBulletLine(rawLine) {
  const m = /^\s*[-*]\s+(.+?)\s*$/.exec(String(rawLine || ''));
  if (!m) return [];
  const body = m[1].replace(/[。.]\s*$/, '').trim();
  if (!body) return [];

  const results = [];
  for (const rawSeg of splitTopLevel(body, ';；')) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const arrow = findTopLevelArrow(seg);
    if (!arrow) continue;
    const topic = seg.slice(0, arrow.index).trim();
    const rhs = seg.slice(arrow.index + arrow.length).trim();
    if (!topic || !rhs) continue;

    const { outside, groups } = extractTopLevelParens(rhs);
    const mainTarget = cleanTargetText(outside.split(/[,，。；;]/)[0]);
    if (mainTarget) {
      const repoGuide = isRepoGuideTarget(mainTarget);
      const line = repoGuide ? null : (lineOf(mainTarget) || mainTarget);
      results.push({
        source: 'pointer',
        isSubPointer: false,
        repoGuide,
        line,
        rawLine: mainTarget,
        owns: topic,
        parentTopic: '',
        excludes: '',
        lastConfirmed: '',
        rawText: seg,
        summary: summarizeScope(seg),
      });
    }

    for (const inner of groups) {
      for (const rawPart of splitTopLevel(inner, ';；,，')) {
        const part = rawPart.trim();
        if (!part) continue;
        const subArrow = findTopLevelArrow(part);
        if (!subArrow) continue;
        const subTopic = part.slice(0, subArrow.index).trim();
        const subRhs = part.slice(subArrow.index + subArrow.length).trim();
        if (!subTopic || !subRhs) continue;
        const { outside: subOutside } = extractTopLevelParens(subRhs);
        const subTarget = cleanTargetText(subOutside.split(/[,，。；;]/)[0]);
        if (!subTarget) continue;
        const subRepoGuide = isRepoGuideTarget(subTarget);
        const subLine = subRepoGuide ? null : (lineOf(subTarget) || subTarget);
        results.push({
          source: 'pointer',
          isSubPointer: true,
          repoGuide: subRepoGuide,
          line: subLine,
          rawLine: subTarget,
          owns: subTopic,
          parentTopic: topic,
          excludes: '',
          lastConfirmed: '',
          rawText: `${topic} → ${part}`,
          summary: summarizeScope(`${topic}（${part}）`),
        });
      }
    }
  }
  return results;
}

function parseAliasBulletLine(rawLine) {
  const m = /^\s*[-*]\s*明确别名[^:：]*[:：]\s*(.+?)\s*$/.exec(String(rawLine || ''));
  if (!m) return [];
  const body = m[1].replace(/[。.]\s*$/, '').trim();
  if (!body) return [];
  const results = [];
  for (const rawSeg of splitTopLevel(body, ';；,，')) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const arrow = findTopLevelArrow(seg);
    if (!arrow) continue;
    const lhs = cleanTargetText(extractTopLevelParens(seg.slice(0, arrow.index)).outside);
    const rhsRaw = seg.slice(arrow.index + arrow.length).trim();
    const rhsParsed = extractTopLevelParens(rhsRaw);
    const rhs = cleanTargetText(rhsParsed.outside.split(/[,，。；;]/)[0]);
    const alias = lineOf(lhs) || lhs;
    const targetLine = lineOf(rhs) || rhs;
    const neverMatch = [];
    for (const grp of rhsParsed.groups) {
      for (const nm of grp.matchAll(/(?:绝不|不)匹配\s*[`「"']?([^`」"',，；;()（）\s]+)[`」"']?/g)) {
        const cleaned = cleanTargetText(nm[1]);
        if (cleaned && !neverMatch.includes(cleaned)) neverMatch.push(cleaned);
      }
    }
    if (alias && targetLine && normalizeTitle(alias) !== normalizeTitle(targetLine)) {
      results.push({ alias, targetLine, neverMatch, rawText: seg });
    }
  }
  return results;
}

function extractDomainTokens(rawText) {
  const cleaned = String(rawText || '')
    .replace(/⛔/gu, ' ')
    .replace(/(?:机器上的一切|上的一切|的一切|机器|相关|一切|所有|全部)/g, ' ')
    .trim();
  const tokens = [];
  const add = (t) => {
    const s = String(t || '').trim().toLowerCase();
    if (s.length >= 2 && !tokens.includes(s)) tokens.push(s);
  };
  for (const m of cleaned.matchAll(/[a-z0-9][a-z0-9._-]{1,}/gi)) add(m[0]);
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) add(m[0]);
  return tokens;
}

function parseExclusionRedirects(excludesText) {
  const redirects = [];
  for (const rawClause of splitTopLevel(String(excludesText || ''), ';；')) {
    const clause = rawClause.trim();
    if (!clause) continue;
    const arrow = findTopLevelArrow(clause);
    if (!arrow) continue;
    const lhsRaw = clause.slice(0, arrow.index).trim();
    const rhsRaw = clause.slice(arrow.index + arrow.length).trim();
    if (!lhsRaw || !rhsRaw) continue;
    const lhsParsed = extractTopLevelParens(lhsRaw);
    const rhsParsed = extractTopLevelParens(rhsRaw);
    const targetLine = cleanTargetText(rhsParsed.outside.split(/[,，。；;]/)[0]);
    const canonicalTarget = lineOf(targetLine) || targetLine;
    if (!canonicalTarget) continue;
    const triggers = extractDomainTokens(lhsParsed.outside);
    if (!triggers.length) continue;
    const exceptions = [];
    for (const grp of rhsParsed.groups) {
      for (const em of grp.matchAll(/(?:只管|仅管|除了|唯独)\s*([^,，；;()（）]+)/g)) {
        const phrase = em[1].trim().toLowerCase();
        if (!phrase) continue;
        // 去掉与触发域重叠的前缀（如「香港续费」→「续费」），保留核心例外词
        let core = phrase;
        for (const trig of triggers) {
          if (core.startsWith(trig) && core.length > trig.length) {
            core = core.slice(trig.length).trim();
          }
        }
        if (core.length >= 2 && !exceptions.includes(core)) exceptions.push(core);
        if (phrase.length >= 2 && !exceptions.includes(phrase)) exceptions.push(phrase);
      }
    }
    redirects.push({
      triggers,
      targetLine: canonicalTarget,
      exceptions,
      rawText: clause,
    });
  }
  return redirects;
}

function resolveExplicitAlias(query, routing) {
  return lineAlias.resolveAliasRule(query, routing);
}

function parseRoutingMarkdown(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const entries = [];
  const pointers = [];
  const aliasList = [];
  let fallbackLine = DEFAULT_FALLBACK_LINE;
  let seenTable = false;

  let i = 0;
  while (i < lines.length) {
    const headerCells = splitMarkdownRow(lines[i]);
    const sepCells = i + 1 < lines.length ? splitMarkdownRow(lines[i + 1]) : null;
    if (headerCells && headerCells.length >= 2 && isSeparatorCells(sepCells)) {
      seenTable = true;
      i += 2;
      while (i < lines.length) {
        const rowCells = splitMarkdownRow(lines[i]);
        if (!rowCells || rowCells.length < 2) break;
        const rawLine = rowCells[0].replace(/\*\*/g, '').replace(/`/g, '').trim();
        const line = lineOf(rawLine) || rawLine;
        const owns = rowCells[1] || '';
        const excludes = rowCells[2] || '';
        const lastConfirmed = rowCells[3] || '';
        if (line && owns) {
          entries.push({
            source: 'table',
            isSubPointer: false,
            repoGuide: false,
            line,
            rawLine,
            owns,
            parentTopic: '',
            excludes,
            exclusionRedirects: parseExclusionRedirects(excludes),
            lastConfirmed,
            rawText: '',
            summary: summarizeScope(owns),
          });
        }
        i += 1;
      }
      continue;
    }

    const fbMatch = /^\s*[-*]?\s*找不到[^⇒→\n]*[⇒→]\s*(?:发给\s*)?([^,，。；;()（）\n]+)/.exec(lines[i]);
    if (fbMatch && fbMatch[1]) {
      const candidate = lineOf(fbMatch[1].trim()) || fbMatch[1].trim();
      if (candidate) fallbackLine = candidate;
      i += 1;
      continue;
    }

    if (seenTable) {
      const parsedAliases = parseAliasBulletLine(lines[i]);
      if (parsedAliases.length) {
        aliasList.push(...parsedAliases);
      } else {
        const parsedPointers = parsePointerBulletLine(lines[i]);
        if (parsedPointers.length) pointers.push(...parsedPointers);
      }
    }
    i += 1;
  }

  const byLine = new Map();
  for (const entry of entries) {
    if (!byLine.has(entry.line)) byLine.set(entry.line, entry);
  }
  for (const ptr of pointers) {
    if (!ptr.repoGuide && ptr.line && !byLine.has(ptr.line)) {
      byLine.set(ptr.line, ptr);
    }
  }
  const aliases = new Map();
  const aliasesByTarget = new Map();
  const neverMatchByQuery = new Map();
  for (const item of aliasList) {
    const normAlias = normalizeTitle(item.alias);
    if (!aliases.has(normAlias)) {
      aliases.set(normAlias, item);
      if (!aliasesByTarget.has(item.targetLine)) aliasesByTarget.set(item.targetLine, []);
      if (!aliasesByTarget.get(item.targetLine).includes(item.alias)) {
        aliasesByTarget.get(item.targetLine).push(item.alias);
      }
      for (const nm of item.neverMatch || []) {
        const normNm = normalizeTitle(nm);
        if (!neverMatchByQuery.has(normNm)) neverMatchByQuery.set(normNm, new Set());
        neverMatchByQuery.get(normNm).add(normalizeTitle(item.targetLine));
      }
    }
  }
  return { entries, pointers, byLine, aliases, aliasesByTarget, neverMatchByQuery, fallbackLine };
}

function loadRoutingTable(opts = {}) {
  const file = resolveRoutingFile(opts);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const defaults = lineAlias.defaultAliasMaps();
    return {
      status: e.code === 'ENOENT' ? '未找到路由表' : `读取失败(${e.code || e.message})`,
      file,
      entries: [],
      pointers: [],
      byLine: new Map(),
      aliases: defaults.aliases,
      aliasesByTarget: defaults.aliasesByTarget,
      neverMatchByQuery: defaults.neverMatchByQuery,
      fallbackLine: DEFAULT_FALLBACK_LINE,
    };
  }
  const parsed = parseRoutingMarkdown(text);
  return {
    status: 'ok',
    file,
    ...parsed,
  };
}

function readClaudeLiveMap(sessDir) {
  const live = new Map();
  let names = [];
  try { names = fs.readdirSync(sessDir); } catch { return live; }
  for (const fn of names) {
    const m = /^(\d+)\.json$/.exec(fn);
    if (!m) continue;
    const pid = Number(m[1]);
    try { process.kill(pid, 0); } catch { continue; }
    try {
      const d = JSON.parse(fs.readFileSync(path.join(sessDir, fn), 'utf8'));
      if (d && d.sessionId) {
        live.set(String(d.sessionId), d.status === 'busy' ? 'busy' : 'idle');
      }
    } catch { /* 忽略半写或坏会话文件 */ }
  }
  return live;
}

function scanClaude(opts = {}) {
  const home = os.homedir();
  const claudeDir = opts.claudeDir
    || process.env.LINE_REGISTRY_CLAUDE_DIR
    || process.env.INBOX_REGISTRY
    || path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
  const sessDir = opts.claudeSessDir
    || process.env.LINE_REGISTRY_CLAUDE_SESS_DIR
    || process.env.INBOX_SESS_DIR
    || path.join(home, '.claude', 'sessions');
  const liveMap = opts.includeLiveStatus === false ? new Map() : readClaudeLiveMap(sessDir);

  const raw = [];
  let accts = [];
  try {
    accts = fs.readdirSync(claudeDir);
  } catch (e) {
    return { status: e.code === 'ENOENT' ? '未接(目录不存在)' : `读取失败(${e.code || e.message})`, raw: [], active: [] };
  }
  for (const a of accts) {
    let orgs = [];
    try { orgs = fs.readdirSync(path.join(claudeDir, a)); } catch { continue; }
    for (const o of orgs) {
      let files = [];
      try { files = fs.readdirSync(path.join(claudeDir, a, o)); } catch { continue; }
      for (const f of files) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        try {
          const d = JSON.parse(fs.readFileSync(path.join(claudeDir, a, o, f), 'utf8'));
          raw.push({
            id: d.sessionId,
            cli: d.cliSessionId,
            title: String(d.title || ''),
            archived: !!d.isArchived,
            at: Number(d.lastActivityAt || 0),
            cwd: d.cwd || '',
            engine: 'claude',
          });
        } catch { /* 跳过损坏 JSON */ }
      }
    }
  }

  // 多账号目录下同一 sessionId(local_<uuid>)可能出现多份旧副本:有显式 sessionId 时按最新活动时间保留最新一份
  const byDesktopId = new Map();
  const withoutDesktopId = [];
  for (const item of raw) {
    if (typeof item.id === 'string' && item.id) {
      const prev = byDesktopId.get(item.id);
      if (!prev || item.at > prev.at || (item.at === prev.at && item.archived && !prev.archived)) {
        byDesktopId.set(item.id, item);
      }
    } else {
      withoutDesktopId.push(item);
    }
  }
  const deduped = [...byDesktopId.values(), ...withoutDesktopId];
  const active = [];
  for (const item of deduped) {
    if (item.archived) continue;
    const sid = String(item.cli || item.id || '').trim();
    const title = item.title.trim();
    const line = lineOf(title);
    if (!sid || !line) continue;
    const status = liveMap.get(sid) || 'idle';
    active.push({
      line,
      title,
      engine: 'claude',
      sessionId: sid,
      desktopSessionId: item.id || null,
      cwd: item.cwd || '',
      status,
      lastActivityAt: item.at,
      lastActive: formatTime(item.at),
      wake: {
        method: 'claude-unix-socket',
        target: sid,
        how: `board.py _wake_send (unix socket, sid=${sid})`,
      },
      source: claudeDir,
    });
  }
  return { status: 'ok', raw, deduped, active };
}

function resolveCodexPaths(opts = {}) {
  const home = os.homedir();
  const explicitDb = opts.codexDb || process.env.LINE_REGISTRY_CODEX_DB || '';
  const explicitHome = opts.codexHome || process.env.CODEX_HOME || '';
  // 当调用方通过 INBOX_REGISTRY 显式指定隔离注册表且未指定 CODEX_HOME/LINE_REGISTRY_CODEX_DB 时，不跨读真 ~/.codex
  if (!explicitDb && !explicitHome && process.env.INBOX_REGISTRY && !opts.includeDefaultCodex) {
    return { disabled: true, codexHome: '', dbPath: '', remote: '', socketPath: '' };
  }
  const codexHome = explicitHome || (explicitDb ? path.dirname(explicitDb) : path.join(home, '.codex'));
  const dbPath = explicitDb || path.join(codexHome, 'state_5.sqlite');
  const rawSock = opts.codexSocket
    || process.env.LINE_REGISTRY_CODEX_SOCKET
    || process.env.CODEX_DAEMON_SOCKET
    || path.join(codexHome, 'app-server-control', 'app-server-control.sock');
  let remote, socketPath;
  if (/^(?:unix|ws|wss):\/\//.test(rawSock)) {
    remote = rawSock;
    socketPath = rawSock.startsWith('unix://') ? rawSock.slice('unix://'.length) : '';
  } else {
    socketPath = rawSock;
    remote = `unix://${rawSock}`;
  }
  return { disabled: false, codexHome, dbPath, remote, socketPath };
}

function isSocketPresent(socketPath) {
  if (!socketPath) return true;
  try {
    fs.statSync(socketPath);
    return true;
  } catch {
    return false;
  }
}

function queryCodexThreadsReadOnly(dbPath) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { DatabaseSync = null; }
  if (DatabaseSync) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
      if (!cols.has('id')) return [];
      const selectCols = [
        'id',
        cols.has('name') ? 'name' : 'NULL AS name',
        cols.has('title') ? 'title' : "'' AS title",
        cols.has('cwd') ? 'cwd' : "'' AS cwd",
        cols.has('source') ? 'source' : "'' AS source",
        cols.has('archived') ? 'archived' : '0 AS archived',
        cols.has('updated_at') ? 'updated_at' : '0 AS updated_at',
        cols.has('updated_at_ms')
          ? (cols.has('updated_at') ? 'COALESCE(updated_at_ms, updated_at * 1000) AS at_ms' : 'COALESCE(updated_at_ms, 0) AS at_ms')
          : (cols.has('updated_at') ? '(updated_at * 1000) AS at_ms' : '0 AS at_ms'),
        cols.has('attached_thread_parent_id') ? 'attached_thread_parent_id' : 'NULL AS attached_thread_parent_id',
      ];
      return db.prepare(`SELECT ${selectCols.join(', ')} FROM threads ORDER BY at_ms DESC, id DESC`).all();
    } finally {
      db.close();
    }
  }
  const p = cp.spawnSync('sqlite3', [
    '-readonly', '-json', dbPath,
    'SELECT id, name, title, cwd, source, archived, updated_at, COALESCE(updated_at_ms, updated_at * 1000) AS at_ms, attached_thread_parent_id FROM threads ORDER BY at_ms DESC, id DESC;',
  ], { encoding: 'utf8', timeout: SQLITE_CLI_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (p.status !== 0) throw new Error((p.stderr || 'sqlite3 查询失败').trim());
  return JSON.parse(p.stdout || '[]');
}

function scanCodex(opts = {}) {
  const paths = resolveCodexPaths(opts);
  if (paths.disabled) return { status: '隔离跳过', raw: [], active: [], paths };
  if (!fs.existsSync(paths.dbPath)) {
    return { status: `未接(缺少 ${paths.dbPath})`, raw: [], active: [], paths };
  }
  let rows = [];
  try {
    rows = queryCodexThreadsReadOnly(paths.dbPath);
  } catch (e) {
    return { status: `读取失败(${String(e.message || e).slice(0, 80)})`, raw: [], active: [], paths };
  }
  const daemonOnline = isSocketPresent(paths.socketPath);
  const locksDir = path.join(paths.codexHome, 'thread-writer-locks');
  const raw = [];
  const active = [];
  for (const row of rows) {
    if (row.attached_thread_parent_id) continue;
    const source = String(row.source || '');
    if (source.startsWith('{"subagent"')) continue;
    const id = String(row.id || '').trim();
    if (!id) continue;
    const explicitName = row.name != null ? String(row.name).trim() : '';
    let displayTitle = '';
    if (explicitName) {
      if (isVoiceNoiseTitle(explicitName)) continue;
      displayTitle = explicitName;
    } else if (isPlausibleUnnamedTitle(row.title, source)) {
      displayTitle = String(row.title || '').split(/\r?\n/)[0].trim();
    } else {
      continue;
    }
    const archived = Number(row.archived || 0) !== 0;
    const at = Number(row.at_ms || (row.updated_at ? Number(row.updated_at) * 1000 : 0) || 0);
    raw.push({ id, cli: id, title: displayTitle, archived, at, cwd: row.cwd || '', engine: 'codex' });
    if (archived) continue;
    const line = lineOf(displayTitle);
    if (!line) continue;
    const busy = fs.existsSync(path.join(locksDir, id)) || fs.existsSync(path.join(locksDir, `${id}.lock`));
    const status = busy ? 'busy' : (daemonOnline ? 'idle' : 'daemon-offline');
    active.push({
      line,
      title: displayTitle,
      engine: 'codex',
      sessionId: id,
      cwd: row.cwd || '',
      status,
      lastActivityAt: at,
      lastActive: formatTime(at),
      wake: {
        method: 'codex-queue',
        target: id,
        remote: paths.remote,
        socketPath: paths.socketPath,
        daemonOnline,
        how: `codex queue --thread ${id} --message "<消息>" --resume --remote ${paths.remote}`,
      },
      source: paths.dbPath,
    });
  }
  return { status: 'ok', raw, active, paths };
}

function findAgyBin() {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* 继续找 */ }
  }
  return 'agy';
}

function parseAgyListOutput(stdout, sourceLabel) {
  const raw = [];
  const active = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const lineText = rawLine.trim();
    if (!lineText || /^Saved conversations:/i.test(lineText) || /^ID\s+SIZE\s+/i.test(lineText) || /^Showing\s+\d+/i.test(lineText)) {
      continue;
    }
    const m = /^(\S+)\s+\d+(?:\.\d+)?\s*[KMGTP]?B\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.+)$/i.exec(lineText);
    if (!m) continue;
    const [, id, modified, stRaw, titleRaw] = m;
    const title = titleRaw.trim();
    if (!isPlausibleUnnamedTitle(title, 'agy')) continue;
    const parsedMs = Date.parse(modified.replace(' ', 'T'));
    const at = Number.isFinite(parsedMs) ? parsedMs : 0;
    const line = lineOf(title);
    if (!line) continue;
    raw.push({ id, cli: id, title, archived: false, at, cwd: '', engine: 'agy' });
    active.push({
      line,
      title,
      engine: 'agy',
      sessionId: id,
      cwd: '',
      status: stRaw.toLowerCase() === 'running' ? 'busy' : 'idle',
      lastActivityAt: at,
      lastActive: formatTime(at),
      wake: {
        method: 'agy-resume',
        target: id,
        how: `agy --conversation ${id} --print "<消息>"`,
      },
      source: sourceLabel,
    });
  }
  return { raw, active };
}

function scanAgy(opts = {}) {
  if (opts.includeAgy === false) return { status: '跳过', raw: [], active: [] };
  const customCmd = opts.agyCmd !== undefined ? opts.agyCmd : process.env.LINE_REGISTRY_AGY_CMD;
  if (customCmd === 'none' || customCmd === 'off') {
    return { status: '未接', raw: [], active: [] };
  }
  if (!customCmd && process.env.INBOX_REGISTRY && !opts.includeDefaultAgy) {
    return { status: '隔离跳过', raw: [], active: [] };
  }
  let p;
  let sourceLabel;
  if (customCmd) {
    sourceLabel = customCmd;
    p = cp.spawnSync(customCmd, { shell: true, encoding: 'utf8', timeout: AGY_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } else {
    const bin = findAgyBin();
    sourceLabel = `${bin} conversations list`;
    p = cp.spawnSync(bin, ['conversations', 'list', '--limit', String(AGY_LIST_LIMIT), '--sort', 'age'], {
      encoding: 'utf8',
      timeout: AGY_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  }
  if (p.error || p.status !== 0) {
    return { status: '未接', raw: [], active: [] };
  }
  const { raw, active } = parseAgyListOutput(p.stdout, sourceLabel);
  return { status: active.length ? 'ok' : '未接(无命名常驻线)', raw, active };
}

function statusRank(st) {
  if (st === 'busy') return 2;
  if (st === 'idle') return 1;
  return 0;
}

function dualActiveWindowMs(opts = {}) {
  const raw = opts.dualActiveWindowMs ?? process.env.LINE_REGISTRY_DUAL_ACTIVE_MS;
  if (raw != null && /^\d+$/.test(String(raw).trim())) return Number(String(raw).trim());
  return DUAL_ACTIVE_WINDOW_MS;
}

function loadRegistry(opts = {}) {
  const claude = scanClaude(opts);
  const codex = scanCodex(opts);
  const agy = scanAgy(opts);
  const routing = opts.routing || loadRoutingTable(opts);

  const allRaw = [...claude.raw, ...codex.raw, ...agy.raw];
  const allActive = [...claude.active, ...codex.active, ...agy.active].map((entry) => {
    const rawLine = entry.rawLine || entry.line;
    const canonical = lineAlias.canonicalizeLine(rawLine, routing) || rawLine;
    return { ...entry, rawLine, line: canonical };
  });

  // 按 (line, engine) 聚合:保留同引擎内全部候选 sessionId，并选出该引擎最新代表条目
  const byLine = new Map();
  for (const entry of allActive) {
    let group = byLine.get(entry.line);
    if (!group) {
      group = { byEngine: new Map() };
      byLine.set(entry.line, group);
    }
    let list = group.byEngine.get(entry.engine);
    if (!list) {
      list = [];
      group.byEngine.set(entry.engine, list);
    }
    list.push(entry);
  }

  const lines = [];
  const warnings = [];
  const winMs = dualActiveWindowMs(opts);

  for (const [line, group] of byLine.entries()) {
    const reps = [];
    const candidatesByEngine = {};
    for (const [engine, entries] of group.byEngine.entries()) {
      entries.sort((a, b) => (b.lastActivityAt - a.lastActivityAt) || (statusRank(b.status) - statusRank(a.status)));
      const seenSid = new Set();
      const uniqueEntries = [];
      for (const e of entries) {
        if (seenSid.has(e.sessionId)) continue;
        seenSid.add(e.sessionId);
        uniqueEntries.push(e);
      }
      candidatesByEngine[engine] = uniqueEntries.map((e) => e.sessionId);
      // 保留同引擎内所有独立活跃会话（含跨版本、别名重叠与重复同版本），避免按引擎只取最近一条把已签收者丢掉
      reps.push(...uniqueEntries);
    }
    // 跨引擎、同引擎跨版本或别名迁移选默认主条目:最近活跃时间最新者优先(同时间按在线状态优先)
    reps.sort((a, b) => (b.lastActivityAt - a.lastActivityAt) || (statusRank(b.status) - statusRank(a.status)));
    const primary = reps[0];
    const activePeers = reps.filter((r) => Math.abs((primary.lastActivityAt || 0) - (r.lastActivityAt || 0)) <= winMs);
    const dualActive = activePeers.length >= 2;
    const hasAliasOverlap = new Set(activePeers.map((r) => normalizeTitle(r.rawLine || r.line))).size >= 2;
    let warning = null;
    if (dualActive) {
      const peerDesc = activePeers.map((r) => `${r.engine}:${r.sessionId}(${r.title})`).join(' 与 ');
      warning = `双活告警: 线「${line}」同时在 ${peerDesc} 活跃，当前按最近活跃路由至 ${primary.engine}:${primary.sessionId}`;
      warnings.push(warning);
    }
    const route = routing.byLine.get(primary.line);
    lines.push({
      line: primary.line,
      engine: primary.engine,
      sessionId: primary.sessionId,
      title: primary.title,
      status: primary.status,
      lastActivityAt: primary.lastActivityAt,
      lastActive: primary.lastActive,
      wake: primary.wake,
      scope: '',
      scopeStatus: 'unloaded',
      scopeSource: 'none',
      scopeReason: 'not-loaded',
      routingHint: route ? route.summary : '',
      dualActive,
      ...(hasAliasOverlap ? { hasAliasOverlap: true } : {}),
      ...(dualActive ? {
        conflict: true,
        activeEngines: activePeers.map((r) => ({
          engine: r.engine,
          sessionId: r.sessionId,
          title: r.title,
          rawLine: r.rawLine || r.line,
          lastActivityAt: r.lastActivityAt,
          wake: r.wake,
        })),
        warning,
      } : {}),
      candidates: candidatesByEngine,
    });
  }

  lines.sort((a, b) => (b.lastActivityAt - a.lastActivityAt) || a.line.localeCompare(b.line, 'zh-CN'));

  return {
    sources: {
      claude: claude.status,
      codex: codex.status,
      agy: agy.status,
      routing: routing.status,
    },
    warnings,
    lines,
    allRaw,
    allActive,
    codexPaths: codex.paths,
    routing,
  };
}

function collectLineSessions(targetLine, snap) {
  const bySid = new Map();
  const canonTarget = lineAlias.canonicalizeLine(targetLine, snap?.routing) || targetLine;
  const normTarget = normalizeTitle(canonTarget);
  const exactActive = (snap.allActive || []).filter((entry) => entry.line === canonTarget);
  const matchedActive = exactActive.length
    ? exactActive
    : (snap.allActive || []).filter((entry) => normalizeTitle(entry.line) === normTarget);
  for (const entry of matchedActive) {
    const prev = bySid.get(entry.sessionId);
    if (!prev || (entry.lastActivityAt || 0) > (prev.lastActivityAt || 0)
      || ((entry.lastActivityAt || 0) === (prev.lastActivityAt || 0) && statusRank(entry.status) > statusRank(prev.status))) {
      bySid.set(entry.sessionId, entry);
    }
  }
  return [...bySid.values()].sort(
    (a, b) => ((b.lastActivityAt || 0) - (a.lastActivityAt || 0)) || (statusRank(b.status) - statusRank(a.status)),
  );
}

function formatCandidateDesc(entries) {
  return entries.map((e) => `「${e.title}」(${e.engine}:${String(e.sessionId || '').slice(0, 8)})`).join(' / ');
}

function formatDutyScopeText(scope, scopeStatus, scopeReason) {
  if (scope) return scope;
  if (scopeStatus === 'temporary') return '未核明（板头为临时进展，非长期职责）';
  if (scopeStatus === 'unverified' || scopeStatus === 'missing') return '未核明（板头未声明长期职责）';
  if (scopeStatus === 'board-conflict') return '未核明（板绑定冲突）';
  if (scopeStatus === 'board-unknown') return '未核明（未绑定已核状态板）';
  if (scopeStatus === 'unavailable') return '未核明（板目录不可用）';
  return scopeReason ? `未核明（${scopeReason}）` : '未核明';
}

function enrichRegistryScopes(snap, opts = {}) {
  if (!snap || !Array.isArray(snap.lines)) return null;
  const dutyMap = lineCatalog.resolveDutyScopeMap(snap, {
    ...opts,
    boardData: opts.boardData || snap._boardData,
    helpers: { lineOf, normalizeTitle, collectLineSessions },
  });
  for (const item of snap.lines) {
    const duty = dutyMap.byLine.get(item.line);
    if (!duty) continue;
    item.scope = duty.scope;
    item.scopeStatus = duty.scopeStatus;
    item.scopeSource = duty.scopeSource;
    item.scopeReason = duty.scopeReason;
    item.board = duty.board;
    item.boardStatus = duty.boardStatus;
    const lineSessions = collectLineSessions(item.line, snap);
    if (duty.boardStatus === 'verified' && duty.board && (item.dualActive || lineSessions.length >= 2)) {
      const activePeers = item.activeEngines
        ? item.activeEngines.map((ae) => lineSessions.find((s) => s.sessionId === ae.sessionId) || ae)
        : lineSessions;
      const pickOpts = {
        confirmedPrimary: opts.confirmedPrimary,
        boardData: dutyMap.boardData,
        verifiedBoard: duty.board,
        extractVersion,
        normalizeTitle,
      };
      let pick = lineCatalog.pickIncumbentSession(item.line, item.dualActive ? activePeers : lineSessions, pickOpts);
      if (item.dualActive && !pick.handoffConfirmed && lineSessions.length > activePeers.length) {
        const fallbackPick = lineCatalog.pickIncumbentSession(item.line, lineSessions, pickOpts);
        if (fallbackPick.handoffConfirmed && fallbackPick.incumbent) pick = fallbackPick;
      }
      if (pick.handoffConfirmed && pick.incumbent) {
        const inc = pick.incumbent;
        if (item.warning && Array.isArray(snap.warnings)) {
          const idx = snap.warnings.indexOf(item.warning);
          if (idx >= 0) snap.warnings.splice(idx, 1);
        }
        item.engine = inc.engine;
        item.sessionId = inc.sessionId;
        item.title = inc.title;
        item.status = inc.status || item.status;
        item.lastActivityAt = inc.lastActivityAt;
        item.lastActive = inc.lastActive || formatTime(inc.lastActivityAt);
        if (inc.wake) item.wake = inc.wake;
        if (item.dualActive) {
          item.conflict = false;
          item.handoffConfirmed = true;
          item.warning = null;
        }
      }
    }
  }
  if (snap.sources) snap.sources.boards = dutyMap.boardsStatus;
  snap._dutyMap = dutyMap;
  snap._boardData = dutyMap.boardData;
  return dutyMap;
}

function buildResolvedEntry(entry, lineSummary, lineSessions, matchedBy) {
  const dualActive = Boolean(lineSummary?.dualActive);
  const exactMatch = matchedBy === 'exact-title' || matchedBy === 'normalized-title';
  const confirmedHandoff = matchedBy === 'dual-confirmed-primary';
  const baseCandidates = lineSummary?.candidates || (() => {
    const map = {};
    for (const s of lineSessions) {
      if (!map[s.engine]) map[s.engine] = [];
      if (!map[s.engine].includes(s.sessionId)) map[s.engine].push(s.sessionId);
    }
    return map;
  })();
  const activeEngines = lineSummary?.activeEngines;
  const warning = (exactMatch || confirmedHandoff) ? null : (lineSummary?.warning || null);
  return {
    line: entry.line,
    engine: entry.engine,
    sessionId: entry.sessionId,
    ...(entry.desktopSessionId ? { desktopSessionId: entry.desktopSessionId } : {}),
    title: entry.title,
    status: entry.status,
    lastActivityAt: entry.lastActivityAt,
    lastActive: entry.lastActive,
    wake: entry.wake,
    scope: lineSummary?.scope || '',
    scopeStatus: lineSummary?.scopeStatus || 'unloaded',
    scopeSource: lineSummary?.scopeSource || 'none',
    scopeReason: lineSummary?.scopeReason || 'not-loaded',
    ...(lineSummary?.board !== undefined ? { board: lineSummary.board, boardStatus: lineSummary.boardStatus } : {}),
    routingHint: lineSummary?.routingHint || '',
    dualActive,
    ...(dualActive ? {
      conflict: !(exactMatch || confirmedHandoff),
      handoffConfirmed: confirmedHandoff,
      activeEngines,
      ...(warning ? { warning } : {}),
    } : (confirmedHandoff ? { handoffConfirmed: true } : {})),
    candidates: baseCandidates,
    matchedBy,
  };
}

function resolveTarget(query, snapshot = null, opts = {}) {
  const rawQuery = String(query || '').trim();
  const rawTargetLine = lineOf(rawQuery);
  if (!rawTargetLine) {
    return {
      ok: false,
      target: null,
      errorCode: 'NOT_FOUND',
      query: rawQuery,
      line: '',
      error: '⛔ 目标线名为空',
      candidates: [],
      near: [],
    };
  }
  const snap = snapshot || loadRegistry(opts);
  const routing = opts.routing || snap.routing || null;
  const aliasHit = resolveExplicitAlias(rawQuery, routing);
  const targetLine = aliasHit ? aliasHit.targetLine : rawTargetLine;
  const lineSessions = collectLineSessions(targetLine, snap);
  const usedAlias = aliasHit || null;

  if (!lineSessions.length) {
    const near = nearLines(rawQuery, snap);
    return {
      ok: false,
      target: null,
      errorCode: 'NOT_FOUND',
      query: rawQuery,
      line: rawTargetLine,
      error: `⛔ 找不到线「${rawTargetLine}」${near.length ? '（近似:' + near.join(' / ') + '）' : ''}`,
      candidates: [],
      near,
    };
  }

  const canonicalLine = lineSessions[0].line || targetLine;
  const lineSummary = (snap.lines || []).find((item) => item.line === canonicalLine) || null;
  const isMultiActive = lineSessions.length >= 2;
  const senderSid = String(opts.fromSessionId || '').trim();
  const senderTitle = String(opts.fromTitle || (senderSid ? titleOfSession(senderSid, snap) : '')).trim();
  const senderLine = lineAlias.canonicalizeLine(opts.fromLine || lineOf(senderTitle) || '', routing);
  const machine = Boolean(opts.isMachine || isMachineSender(opts.fromTitle || senderTitle));
  const allowSelf = Boolean(opts.allowSelf || machine);
  const senderInLine = Boolean(
    (senderSid && lineSessions.some((s) => s.sessionId === senderSid))
    || (!senderSid && senderLine && normalizeTitle(senderLine) === normalizeTitle(canonicalLine)),
  );

  const normQuery = normalizeTitle(rawQuery);
  const normLine = normalizeTitle(canonicalLine);
  const queryVer = extractVersion(rawQuery);
  const normQueryNoParen = normalizeTitle(stripTrailingParens(rawQuery));
  const explicitSpec = usedAlias ? hasExplicitTargetSpec(rawQuery) : (normQuery !== normLine);
  const withAliasMeta = (resObj) => {
    if (!usedAlias || !resObj || !resObj.ok || !resObj.target) return resObj;
    const finalMatchedBy = resObj.matchedBy === 'line' ? 'explicit-alias' : resObj.matchedBy;
    resObj.matchedBy = finalMatchedBy;
    resObj.target.matchedBy = finalMatchedBy;
    resObj.target.aliasUsed = usedAlias.alias;
    resObj.target.canonicalLine = usedAlias.targetLine;
    return resObj;
  };

  const makeCandidates = (list) => list.map((s) => ({
    engine: s.engine,
    sessionId: s.sessionId,
    title: s.title,
    status: s.status,
    lastActivityAt: s.lastActivityAt,
  }));

  // 1. 完整标题精确匹配（优先于最近活跃，解决同名双活反向活跃误投自己）
  let matchedList = [];
  let matchedBy = '';
  const exactHits = lineSessions.filter((s) => normalizeTitle(s.title) === normQuery);
  if (exactHits.length) {
    matchedList = exactHits;
    matchedBy = 'exact-title';
  } else if (queryVer) {
    const normHits = lineSessions.filter((s) => normalizeTitle(stripTrailingParens(s.title)) === normQueryNoParen);
    if (normHits.length) {
      matchedList = normHits;
      matchedBy = 'normalized-title';
    }
  }

  if (matchedList.length) {
    let pool = matchedList;
    const winMs = dualActiveWindowMs(opts);
    const activePool = pool.filter((s) => Math.abs((pool[0].lastActivityAt || 0) - (s.lastActivityAt || 0)) <= winMs);
    if (activePool.length > 0 && activePool.length < pool.length) {
      pool = activePool;
    }
    if (pool.length > 1) {
      if (senderSid && !allowSelf) {
        const others = pool.filter((s) => s.sessionId !== senderSid);
        if (others.length === 1) {
          pool = others;
        } else if (others.length > 1) {
          return {
            ok: false,
            target: null,
            errorCode: 'AMBIGUOUS_TARGET',
            query: rawQuery,
            line: targetLine,
            error: `⛔ 目标「${rawQuery}」匹配到多个活跃会话，存在歧义：${formatCandidateDesc(others)}`,
            candidates: makeCandidates(others),
            near: [],
          };
        } else {
          const otherPeers = lineSessions.filter((s) => s.sessionId !== senderSid);
          return {
            ok: false,
            target: null,
            errorCode: 'SELF_TARGET',
            query: rawQuery,
            line: targetLine,
            error: `⛔ 目标「${rawQuery}」指向当前会话自己(${senderSid.slice(0, 8)})，禁止自投${otherPeers.length ? `；同线其他活跃会话：${formatCandidateDesc(otherPeers)}` : ''}`,
            candidates: makeCandidates(otherPeers),
            near: [],
          };
        }
      } else {
        return {
          ok: false,
          target: null,
          errorCode: 'AMBIGUOUS_TARGET',
          query: rawQuery,
          line: targetLine,
          error: `⛔ 目标「${rawQuery}」匹配到多个活跃会话，存在歧义：${formatCandidateDesc(pool)}`,
          candidates: makeCandidates(pool),
          near: [],
        };
      }
    }
    const chosen = pool[0];
    if (senderSid && chosen.sessionId === senderSid && !allowSelf && (isMultiActive || opts.forbidSelfOnSingle)) {
      const otherPeers = lineSessions.filter((s) => s.sessionId !== senderSid);
      return {
        ok: false,
        target: null,
        errorCode: 'SELF_TARGET',
        query: rawQuery,
        line: targetLine,
        error: `⛔ 目标「${rawQuery}」指向当前会话自己(${chosen.engine}:${chosen.sessionId.slice(0, 8)})，禁止自投${otherPeers.length ? `；若要发给同线另一侧请指定：${formatCandidateDesc(otherPeers)}` : ''}`,
        candidates: makeCandidates(otherPeers),
        near: [],
      };
    }
    return withAliasMeta({
      ok: true,
      target: buildResolvedEntry(chosen, lineSummary, lineSessions, matchedBy),
      matchedBy,
      ambiguous: false,
      selfBlocked: false,
    });
  }

  // 2. 带显式版本号但未精确命中任何活跃会话
  if (queryVer) {
    const isDualActive = Boolean(lineSummary?.dualActive);
    if (isDualActive || (isMultiActive && senderInLine && !allowSelf)) {
      return {
        ok: false,
        target: null,
        errorCode: 'VERSION_NOT_FOUND',
        query: rawQuery,
        line: targetLine,
        error: `⛔ 找不到「${rawQuery}」对应的活跃会话（线「${targetLine}」当前双活/多活：${formatCandidateDesc(lineSessions)}）`,
        candidates: makeCandidates(lineSessions),
        near: [],
      };
    }
    const only = lineSessions[0];
    const onlyVer = extractVersion(only.title);
    const archivedOtherMatch = (snap.allRaw || []).some((raw) => {
      if (!raw || !raw.archived) return false;
      const rawSid = String(raw.cli || raw.id || '').trim();
      if (!rawSid || rawSid === senderSid) return false;
      if (lineAlias.canonicalizeLine(raw.title, routing) !== canonicalLine) return false;
      return normalizeTitle(raw.title) === normQuery
        || normalizeTitle(stripTrailingParens(raw.title)) === normQueryNoParen;
    });
    if (senderSid && only.sessionId === senderSid && !allowSelf && onlyVer !== queryVer && archivedOtherMatch) {
      return {
        ok: false,
        target: null,
        errorCode: 'VERSION_NOT_FOUND',
        query: rawQuery,
        line: targetLine,
        error: `⛔ 找不到「${rawQuery}」对应的活跃会话（该版本会话已归档），线「${targetLine}」当前仅剩你自己「${only.title}」(${only.engine}:${only.sessionId.slice(0, 8)})，禁止回退自投`,
        candidates: [],
        near: [],
      };
    }
    // 单活/单引擎换棒兼容：按线名落到当前最新活跃会话
    return {
      ok: true,
      target: buildResolvedEntry(only, lineSummary, lineSessions, 'line-fallback-handoff'),
      matchedBy: 'line-fallback-handoff',
      ambiguous: false,
      selfBlocked: false,
    };
  }

  // 3. 无版本纯线名（或仅带未命中括注的无版本查询）
  if (isMultiActive) {
    if (senderInLine && !allowSelf) {
      const otherPeers = lineSessions.filter((s) => s.sessionId !== senderSid);
      return {
        ok: false,
        target: null,
        errorCode: 'AMBIGUOUS_TARGET',
        query: rawQuery,
        line: targetLine,
        error: `⛔ 线「${targetLine}」当前双活/多活，同线无版本发送禁止自投且目标有歧义，请用完整标题指定对方：${formatCandidateDesc(otherPeers.length ? otherPeers : lineSessions)}`,
        candidates: makeCandidates(otherPeers.length ? otherPeers : lineSessions),
        near: [],
      };
    }
    const isDualActive = Boolean(lineSummary?.dualActive);
    const shouldCheckHandoff = isDualActive || !opts.disableBoardHandoff;
    if (shouldCheckHandoff) {
      // 无论严格还是默认模式，先核对已确认交接证据：已确认交班时与目录保持一致，防止旧棒收尾刷新 lastActivityAt 导致路由反跳
      const activePeers = lineSummary?.activeEngines
        ? lineSummary.activeEngines.map((ae) => lineSessions.find((s) => s.sessionId === ae.sessionId) || ae)
        : lineSessions;
      const boardData = opts.boardData || snap._boardData || (opts.disableBoardHandoff ? null : lineCatalog.loadBoardBindings(opts));
      let verifiedBoard = opts.verifiedBoard;
      let boardStatus = 'unknown';
      if (verifiedBoard === undefined && boardData && boardData.verifiedBoards && boardData.verifiedBoards.size > 0) {
        const boundAll = (snap._dutyMap && snap._dutyMap.bound) || lineCatalog.bindBoardsForLines(snap, boardData, { lineOf, normalizeTitle, collectLineSessions });
        const rec = boundAll.byLine.get(canonicalLine);
        const bind = rec ? rec.boardBind : lineCatalog.bindBoardForLine(canonicalLine, lineSessions, boardData, { lineOf, normalizeTitle });
        boardStatus = bind.boardStatus || 'unknown';
        verifiedBoard = bind.boardStatus === 'verified' ? bind.board : null;
      } else if (verifiedBoard) {
        boardStatus = 'verified';
      }
      let normalizedConfirmedPrimary = opts.confirmedPrimary;
      if (opts.confirmedPrimary && typeof opts.confirmedPrimary === 'object') {
        normalizedConfirmedPrimary = { ...opts.confirmedPrimary };
        for (const [k, v] of Object.entries(opts.confirmedPrimary)) {
          const ck = lineAlias.canonicalizeLine(k, routing);
          if (ck && !(ck in normalizedConfirmedPrimary)) normalizedConfirmedPrimary[ck] = v;
        }
      }
      const pickOpts = {
        confirmedPrimary: normalizedConfirmedPrimary,
        boardData,
        verifiedBoard: verifiedBoard || null,
        extractVersion,
        normalizeTitle,
      };
      let pick = lineCatalog.pickIncumbentSession(canonicalLine, isDualActive ? activePeers : lineSessions, pickOpts);
      if (isDualActive && !pick.handoffConfirmed && lineSessions.length > activePeers.length) {
        const fallbackPick = lineCatalog.pickIncumbentSession(canonicalLine, lineSessions, pickOpts);
        if (fallbackPick.handoffConfirmed && fallbackPick.incumbent) {
          pick = fallbackPick;
        }
      }
      if (pick.handoffConfirmed && pick.incumbent) {
        const useConfirmedMatch = isDualActive || pick.incumbent.sessionId !== lineSummary?.sessionId;
        const mBy = useConfirmedMatch ? 'dual-confirmed-primary' : (explicitSpec ? 'line-fallback' : 'line');
        return withAliasMeta({
          ok: true,
          target: buildResolvedEntry(pick.incumbent, lineSummary, lineSessions, mBy),
          matchedBy: mBy,
          handoffReason: pick.reason,
          ambiguous: false,
          selfBlocked: false,
        });
      }
      if (isDualActive && (opts.strictDualActive || opts.holdPrimaryOnDualActive)) {
        const isAliasConflict = Boolean(usedAlias && lineSummary?.hasAliasOverlap);
        return {
          ok: false,
          target: null,
          errorCode: isAliasConflict ? 'ALIAS_MIGRATION_CONFLICT' : 'DUAL_ACTIVE_CONFLICT',
          query: rawQuery,
          line: canonicalLine,
          handoffReason: pick.reason,
          boardStatus,
          verifiedBoard: verifiedBoard || null,
          error: isAliasConflict
            ? `⛔ 别名「${rawTargetLine}」已有独立活跃会话，但原主线「${canonicalLine}」仍未归档且无明确交接证据(${pick.reason})，禁止提前换主；请用完整标题指定或确认交棒：${formatCandidateDesc(lineSessions)}`
            : `⛔ 线「${canonicalLine}」当前双活且无明确交接证据(${pick.reason})，拒绝按低版本或最后活跃猜主；请用完整标题指定或确认交棒：${formatCandidateDesc(lineSessions)}`,
          candidates: makeCandidates(lineSessions),
          near: [],
        };
      }
    }
    // 单引擎多副本或非严格模式：保持原默认快路径与兼容行为，不额外扫板
    const primary = (lineSummary && lineSessions.find((s) => s.sessionId === lineSummary.sessionId)) || lineSessions[0];
    return withAliasMeta({
      ok: true,
      target: buildResolvedEntry(primary, lineSummary, lineSessions, explicitSpec ? 'line-fallback' : 'line'),
      matchedBy: explicitSpec ? 'line-fallback' : 'line',
      ambiguous: false,
      selfBlocked: false,
    });
  }

  // 4. 普通单活线：不受双活拦截影响
  return withAliasMeta({
    ok: true,
    target: buildResolvedEntry(lineSessions[0], lineSummary, lineSessions, 'line'),
    matchedBy: 'line',
    ambiguous: false,
    selfBlocked: false,
  });
}

function resolveLine(query, snapshot = null, opts = {}) {
  const res = resolveTarget(query, snapshot, opts);
  return res.ok ? res.target : null;
}

function isSessionExplicitlyArchived(sessionId, snapshot) {
  const sid = String(sessionId || '').trim();
  if (!sid || !snapshot) return false;
  if ((snapshot.allActive || []).some((s) => s.sessionId === sid)) return false;
  const rawHits = (snapshot.allRaw || []).filter((s) => s.cli === sid || s.id === sid);
  if (!rawHits.length) return false;
  rawHits.sort((a, b) => (b.at || 0) - (a.at || 0));
  return Boolean(rawHits[0].archived);
}

/**
 * 判断共用信箱中的一封信是否允许被指定会话读取 / 标已读。
 * - 无定向字段（toSessionId / toTitle）的历史信件或普通单线信件：同线可读。
 * - 带定向字段的双活信件：仅目标会话可读；明确证实原目标已归档（换棒完成）时，非发件人的接班会话可继承读取。
 */
function isMessageForSession(msg, reader = {}, snapshot = null) {
  if (!msg || (!msg.toSessionId && !msg.toTitle)) return true;
  const rSid = String(reader?.sessionId || '').trim();
  const rTitle = String(reader?.title || '').trim();
  const targetSid = String(msg.toSessionId || '').trim();
  const fromSid = String(msg.fromSessionId || '').trim();

  if (targetSid) {
    if (rSid && rSid === targetSid) return true;
    if (rSid && fromSid && rSid === fromSid && rSid !== targetSid) return false;
    if (rSid && rSid !== targetSid) {
      if (snapshot && isSessionExplicitlyArchived(targetSid, snapshot)) return true;
      return false;
    }
    if (rTitle && msg.toTitle) {
      return normalizeTitle(rTitle) === normalizeTitle(msg.toTitle);
    }
    return false;
  }

  if (msg.toTitle) {
    if (!rTitle) return false;
    if (normalizeTitle(rTitle) === normalizeTitle(msg.toTitle)) return true;
    const msgVer = extractVersion(msg.toTitle);
    if (msgVer && normalizeTitle(stripTrailingParens(rTitle)) === normalizeTitle(stripTrailingParens(msg.toTitle))) {
      return true;
    }
    return false;
  }
  return true;
}

function nearLines(query, snapshot = null, opts = {}) {
  const target = lineOf(query);
  if (!target) return [];
  const snap = snapshot || loadRegistry(opts);
  const prefix = target.slice(0, NEAR_PREFIX_LEN);
  if (!prefix) return [];
  return [...new Set(
    snap.allActive
      .filter((item) => item.title.includes(prefix) || item.line.includes(prefix))
      .map((item) => item.title)
  )].slice(0, NEAR_CANDIDATES_CAP);
}

function titleOfSession(sessionId, snapshot = null, opts = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return '';
  const snap = snapshot || loadRegistry({ ...opts, includeAgy: false, includeLiveStatus: false });
  const hits = snap.allRaw
    .filter((s) => s.cli === sid || s.id === sid)
    .sort((x, y) => (Number(x.archived) - Number(y.archived)) || (y.at - x.at));
  return hits[0]?.title || '';
}

function inboxSendCommand(line) {
  const safeLine = String(line || '').replace(/"/g, '\\"');
  return `node ~/.claude/scripts/inbox.js send --to "${safeLine}" --from "<本线>" --tag 知会 --text "<正文>"`;
}

function scoreTextAgainstEntry(lineText, ownsText, excludesText, query, skipExcludePenalty = false) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { score: 0, matchedTerms: [], coverage: 0, ownsMatched: false, segMasks: [] };

  let score = 0;
  let ownsMatched = false;
  const matchedTerms = [];
  const record = (term) => {
    if (term && !matchedTerms.includes(term)) matchedTerms.push(term);
  };

  const segments = q
    .split(/[\s/、，,。；;：:()（）【】[\]「」"'|?？!！]+/)
    .filter(Boolean);
  const segMasks = segments.map((s) => new Array(s.length).fill(false));
  const markAll = () => {
    for (const mask of segMasks) mask.fill(true);
  };

  if (q.length >= 2) {
    if (lineText.includes(q)) {
      score += 100;
      markAll();
      record(q);
    }
    if (ownsText.includes(q)) {
      score += 60;
      ownsMatched = true;
      markAll();
      record(q);
    }
  }

  for (let si = 0; si < segments.length; si += 1) {
    const seg = segments[si];
    const mask = segMasks[si];
    if (seg.length >= 2) {
      if (lineText.includes(seg)) {
        score += 30;
        mask.fill(true);
        record(seg);
      } else if (ownsText.includes(seg)) {
        score += 20;
        ownsMatched = true;
        mask.fill(true);
        record(seg);
      }
    }

    for (const m of seg.matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
      const tok = m[0];
      if (tok === seg) continue;
      const start = m.index;
      if (lineText.includes(tok)) {
        score += 24;
        for (let k = start; k < start + tok.length; k += 1) mask[k] = true;
        record(tok);
      } else if (ownsText.includes(tok)) {
        score += 18;
        ownsMatched = true;
        for (let k = start; k < start + tok.length; k += 1) mask[k] = true;
        record(tok);
      }
    }

    for (const m of seg.matchAll(/[\u4e00-\u9fff]+/g)) {
      const run = m[0];
      const start = m.index;
      if (run.length === 1) {
        if (q.length === 1 && (lineText.includes(run) || ownsText.includes(run))) {
          if (lineText.includes(run)) {
            score += 16;
          } else {
            score += 10;
            ownsMatched = true;
          }
          mask[start] = true;
          record(run);
        }
        continue;
      }
      const covered = new Array(run.length).fill(false);
      for (let i = 0; i <= run.length - 2; i += 1) {
        const bg = run.slice(i, i + 2);
        if (lineText.includes(bg)) {
          score += 12;
          covered[i] = true;
          covered[i + 1] = true;
          mask[start + i] = true;
          mask[start + i + 1] = true;
          record(bg);
        } else if (ownsText.includes(bg)) {
          score += 8;
          ownsMatched = true;
          covered[i] = true;
          covered[i + 1] = true;
          mask[start + i] = true;
          mask[start + i + 1] = true;
          record(bg);
        }
      }
      for (let i = 0; i <= run.length - 3; i += 1) {
        const tg = run.slice(i, i + 3);
        if (lineText.includes(tg)) {
          score += 18;
          covered[i] = true;
          covered[i + 1] = true;
          covered[i + 2] = true;
          mask[start + i] = true;
          mask[start + i + 1] = true;
          mask[start + i + 2] = true;
          record(tg);
        } else if (ownsText.includes(tg)) {
          score += 12;
          ownsMatched = true;
          covered[i] = true;
          covered[i + 1] = true;
          covered[i + 2] = true;
          mask[start + i] = true;
          mask[start + i + 1] = true;
          mask[start + i + 2] = true;
          record(tg);
        }
      }
      const covCount = covered.filter(Boolean).length;
      if (covCount > 0 && covCount / run.length >= 0.5) {
        score += Math.round((covCount / run.length) * 20);
      }
    }
  }

  if (!skipExcludePenalty && score > 0 && q.length >= 2 && excludesText.includes(q) && !lineText.includes(q) && !ownsText.includes(q)) {
    score = Math.max(0, score - 25);
  }

  const totalChars = segMasks.reduce((sum, m) => sum + m.length, 0);
  const coveredChars = segMasks.reduce((sum, m) => sum + m.filter(Boolean).length, 0);
  const coverage = totalChars > 0 ? coveredChars / totalChars : 0;

  return { score, matchedTerms: matchedTerms.slice(0, 6), coverage, ownsMatched, segMasks };
}

function scoreRoutingEntry(entry, query) {
  const lineText = String(entry.line || '').toLowerCase();
  const ownsText = String(entry.owns || '').toLowerCase();
  const excludesText = String(entry.excludes || '').toLowerCase();
  const qLower = String(query || '').trim().toLowerCase();
  const hitExcludeException = (entry.exclusionRedirects || []).some(
    (r) => (r.exceptions || []).some((ex) => qLower.includes(ex)),
  );
  const base = scoreTextAgainstEntry(lineText, ownsText, excludesText, query, hitExcludeException);
  let { score, matchedTerms, coverage } = base;

  let parentMatched = false;
  if (base.ownsMatched && entry.parentTopic) {
    const parentText = String(entry.parentTopic).toLowerCase();
    const parentRes = scoreTextAgainstEntry('', parentText, '', query);
    if (parentRes.score > 0) {
      parentMatched = true;
      score += Math.round(parentRes.score * 0.5);
      const mergedTerms = [...matchedTerms];
      for (const t of parentRes.matchedTerms) {
        if (!mergedTerms.includes(t)) mergedTerms.push(t);
      }
      matchedTerms = mergedTerms.slice(0, 6);
      const totalChars = base.segMasks.reduce((sum, m) => sum + m.length, 0);
      let coveredChars = 0;
      for (let i = 0; i < base.segMasks.length; i += 1) {
        for (let j = 0; j < base.segMasks[i].length; j += 1) {
          if (base.segMasks[i][j] || (parentRes.segMasks[i] && parentRes.segMasks[i][j])) {
            coveredChars += 1;
          }
        }
      }
      coverage = totalChars > 0 ? coveredChars / totalChars : coverage;
    }
  }

  if (entry.isSubPointer && score > 0) {
    const parentHit = parentMatched || (entry.parentTopic
      ? scoreTextAgainstEntry('', String(entry.parentTopic).toLowerCase(), '', query).score > 0
      : false);
    if (!parentHit) {
      // 未命中父项目（如查「AI平台-运维」未提 客户项目甲/物流商）时，若仅命中 2 字符以内纯字母泛词（如 ai），不误挂无关子线
      const hasStrongOwnTerm = matchedTerms.some((t) => {
        const s = String(t || '').trim();
        return s.length >= 3 || /[\u4e00-\u9fff]{2,}/.test(s);
      });
      if (!hasStrongOwnTerm) {
        score = 0;
        matchedTerms = [];
        coverage = 0;
      }
    } else if (!base.ownsMatched) {
      // 命中父项目但未命中自身专职词（如「给客户项目甲 Session发消息」未提 AI/入口）时降权，确保总控线严格排前
      score = Math.max(1, Math.floor(score * 0.5));
    }
  }

  return { score, matchedTerms, coverage, ownsMatched: base.ownsMatched };
}

function splitCompoundLineName(raw) {
  const s = String(raw || '').trim();
  const m = /^([^\s\-·/]+)[\-·]([^\s\-·/]+)$/.exec(s);
  if (!m) return null;
  return { prefix: m[1].toLowerCase(), suffix: m[2].toLowerCase() };
}

function isBlockedByCompoundBoundary(rawQuery, entry, routing) {
  const qNorm = normalizeTitle(lineOf(rawQuery) || rawQuery);
  const entryNorm = normalizeTitle(entry.line);
  // 1. 显式「绝不匹配」声明（如 运维 → 示例-运维 绝不匹配 AI平台-运维）
  const neverSet = routing.neverMatchByQuery && routing.neverMatchByQuery.get(qNorm);
  if (neverSet && neverSet.has(entryNorm)) return true;

  // 2. 泛化复合线名边界：查询是「A-角色」（如 AI平台-运维 / 示例业务-运维），候选是「B-角色」（如 示例-运维）且前缀不同
  const qComp = splitCompoundLineName(lineOf(rawQuery) || rawQuery);
  const eComp = splitCompoundLineName(entry.line);
  if (qComp && eComp && qComp.suffix === eComp.suffix && qComp.prefix !== eComp.prefix) {
    return true;
  }
  return false;
}

function hasDistinctProjectAnchor(pointerItem, tableItem) {
  if (!pointerItem || !tableItem) return false;
  // 若表格条目的覆盖度已几乎覆盖全查询（如「服务器部署」100% 命中 示例-运维），表格优先
  if (tableItem.coverage >= 0.85) return false;
  const tableTerms = new Set((tableItem.matchedTerms || []).map((t) => t.toLowerCase()));
  const tableLine = String(tableItem.entry.line || '').toLowerCase();
  const tableOwns = String(tableItem.entry.owns || '').toLowerCase();
  const genericTerms = new Set(['项目', '内部', '相关', '分工', '总控', '入口', '消息', '部署', '测试', '问题']);
  for (const term of pointerItem.matchedTerms || []) {
    const t = String(term || '').toLowerCase();
    if (t.length < 2 || genericTerms.has(t)) continue;
    if (tableTerms.has(t)) continue;
    // 该项目锚点词既不在表格命中词里，也不在表格线名/职责文本里 ⇒ 查询明确指向该项目
    if (!tableLine.includes(t) && !tableOwns.includes(t)) {
      return true;
    }
  }
  return false;
}

function whoHandles(query, snapshot = null, opts = {}) {
  const rawQuery = String(query || '').trim();
  const queryLower = rawQuery.toLowerCase();
  const snap = snapshot || loadRegistry(opts);
  const routing = opts.routing || snap.routing || loadRoutingTable(opts);
  const includeBoardScope = opts.includeBoardScope !== false;
  let dutyMapCache = snap._dutyMap || null;
  if (includeBoardScope && !opts.boardData && !snap._boardData && !opts.disableBoardHandoff) {
    snap._boardData = (dutyMapCache && dutyMapCache.boardData) || lineCatalog.loadBoardBindings(opts);
  }
  const sharedResolveOpts = {
    ...opts,
    boardData: opts.boardData || snap._boardData || (dutyMapCache && dutyMapCache.boardData),
  };
  const lookupDuty = (lineName) => {
    if (!includeBoardScope || !lineName) return null;
    if (!dutyMapCache || !dutyMapCache.byLine.has(lineName)) {
      dutyMapCache = lineCatalog.resolveDutyScopeMap(snap, {
        ...opts,
        boardData: opts.boardData || snap._boardData || (dutyMapCache && dutyMapCache.boardData),
        extraLines: [lineName],
        helpers: { lineOf, normalizeTitle, collectLineSessions },
      });
      snap._dutyMap = dutyMapCache;
      snap._boardData = dutyMapCache.boardData;
    }
    return dutyMapCache.byLine.get(lineName) || null;
  };

  const buildMatch = (entry, rank, score, matchedTerms, fallback) => {
    if (entry.repoGuide) {
      return {
        rank,
        line: null,
        source: entry.source || 'pointer',
        repoGuide: true,
        label: '看仓内分工',
        rawText: entry.rawText || entry.summary || '',
        score,
        matchedTerms,
        fallback: false,
        scope: '',
        scopeStatus: 'repo-guide',
        scopeSource: 'routing-pointer',
        scopeReason: 'repo-guide',
        routingHint: entry.rawText || entry.summary || '',
        registered: false,
        engine: null,
        sessionId: null,
        title: null,
        status: 'repo-guide',
        lastActive: '-',
        dualActive: false,
        warning: null,
        contact: null,
        wake: null,
      };
    }
    const duty = lookupDuty(entry.line);
    const queryBaseLine = lineOf(rawQuery);
    const queryCanonLine = lineAlias.canonicalizeLine(queryBaseLine, routing) || queryBaseLine;
    const explicitQueryForEntry = hasExplicitTargetSpec(rawQuery)
      && Boolean(queryCanonLine)
      && normalizeTitle(queryCanonLine) === normalizeTitle(entry.line);
    const resolveQuery = explicitQueryForEntry ? rawQuery : entry.line;
    const reg = resolveLine(resolveQuery, snap, { ...opts, boardData: opts.boardData || snap._boardData });
    const routingHint = entry.summary || (reg ? reg.routingHint : '') || '';
    return {
      rank,
      line: entry.line,
      source: entry.source || (fallback ? 'fallback' : 'table'),
      repoGuide: false,
      score,
      matchedTerms,
      fallback,
      scope: duty ? duty.scope : '',
      scopeStatus: duty ? duty.scopeStatus : 'unloaded',
      scopeSource: duty ? duty.scopeSource : 'none',
      scopeReason: duty ? duty.scopeReason : 'not-loaded',
      ...(duty ? { board: duty.board, boardStatus: duty.boardStatus } : {}),
      routingHint,
      registered: !!reg,
      engine: reg ? reg.engine : null,
      sessionId: reg ? reg.sessionId : null,
      title: reg ? reg.title : null,
      status: reg ? reg.status : 'unregistered',
      lastActive: reg ? reg.lastActive : '-',
      dualActive: reg ? !!reg.dualActive : false,
      warning: reg && reg.warning ? reg.warning : null,
      contact: inboxSendCommand(entry.line),
      wake: reg ? reg.wake : null,
    };
  };

  // 0. 精确活跃复合线名或明确别名直接命中（例：活跃中的「AI平台-运维」直接命中自身；「运维」精确命中 示例-运维）
  const qLine = lineOf(rawQuery) || rawQuery;
  const qNorm = normalizeTitle(qLine);
  const exactActiveLine = (snap.lines || []).find((l) => normalizeTitle(l.line) === qNorm);
  if (exactActiveLine && splitCompoundLineName(qLine) && !routing.byLine.has(exactActiveLine.line)) {
    const exactEntry = {
      line: exactActiveLine.line,
      source: 'registry-exact',
      repoGuide: false,
      summary: exactActiveLine.scope || '',
      owns: '',
    };
    return {
      query: rawQuery,
      matched: true,
      fallback: false,
      fallbackReason: null,
      routingFile: routing.file,
      matches: [buildMatch(exactEntry, 1, 200, [qLine], false)],
    };
  }

  const aliasHit = resolveExplicitAlias(rawQuery, routing);
  if (aliasHit && qNorm === normalizeTitle(aliasHit.alias)) {
    const targetEntry = routing.byLine.get(aliasHit.targetLine) || {
      line: aliasHit.targetLine,
      source: 'alias',
      repoGuide: false,
      summary: '',
      owns: '',
    };
    return {
      query: rawQuery,
      matched: true,
      fallback: false,
      fallbackReason: null,
      routingFile: routing.file,
      matches: [buildMatch({ ...targetEntry, source: 'alias' }, 1, 150, [aliasHit.alias], false)],
    };
  }

  // 1. 检查「不归它」结构化除外跳转（例：香港/status-board-hk 非续费 → 排除 示例-运维 并转 AI平台）
  const excludedLines = new Set();
  const redirectScored = [];
  for (const entry of routing.entries || []) {
    for (const redir of entry.exclusionRedirects || []) {
      const matchedTrig = redir.triggers.find((t) => queryLower.includes(t));
      if (!matchedTrig) continue;
      const hitException = (redir.exceptions || []).some((ex) => queryLower.includes(ex));
      if (hitException) continue;
      excludedLines.add(entry.line);
      const existing = redirectScored.find((r) => normalizeTitle(r.entry.line) === normalizeTitle(redir.targetLine));
      if (!existing) {
        const reg = resolveLine(redir.targetLine, snap, sharedResolveOpts);
        const targetMeta = routing.byLine.get(redir.targetLine);
        redirectScored.push({
          entry: {
            line: redir.targetLine,
            source: 'exclude-redirect',
            repoGuide: false,
            summary: (targetMeta && targetMeta.summary) || (reg ? reg.scope : '') || summarizeScope(redir.rawText),
            owns: '',
          },
          score: 140,
          matchedTerms: [matchedTrig],
          coverage: 1,
          registered: !!reg,
        });
      }
    }
  }

  const tableScored = [];
  for (const entry of routing.entries || []) {
    if (excludedLines.has(entry.line)) continue;
    if (isBlockedByCompoundBoundary(rawQuery, entry, routing)) continue;
    const { score, matchedTerms, coverage } = scoreRoutingEntry(entry, rawQuery);
    if (score > 0) {
      const reg = resolveLine(entry.line, snap, sharedResolveOpts);
      tableScored.push({ entry, score, matchedTerms, coverage, registered: !!reg });
    }
  }
  tableScored.sort((a, b) => (
    (b.score - a.score)
    || (Number(b.registered) - Number(a.registered))
    || a.entry.line.localeCompare(b.entry.line, 'zh-CN')
  ));

  const pointerScored = [];
  for (const entry of routing.pointers || []) {
    if (entry.line && excludedLines.has(entry.line)) continue;
    if (entry.line && isBlockedByCompoundBoundary(rawQuery, entry, routing)) continue;
    const { score, matchedTerms, coverage } = scoreRoutingEntry(entry, rawQuery);
    if (score > 0) {
      const reg = entry.repoGuide ? null : resolveLine(entry.line, snap, sharedResolveOpts);
      pointerScored.push({ entry, score, matchedTerms, coverage, registered: !!reg });
    }
  }
  pointerScored.sort((a, b) => (
    (b.score - a.score)
    || (Number(a.entry.isSubPointer) - Number(b.entry.isSubPointer))
    || (Number(b.registered) - Number(a.registered))
    || String(a.entry.line || a.entry.rawText).localeCompare(String(b.entry.line || b.entry.rawText), 'zh-CN')
  ));

  // 合并顺序：除外跳转优先；其次若项目指路命中独立项目锚点（且表格未高覆盖命中），项目指路优先于通用动作词表格命中
  let chosen = [];
  if (redirectScored.length > 0) {
    redirectScored.sort((a, b) => (b.score - a.score) || (Number(b.registered) - Number(a.registered)));
    chosen = [...redirectScored, ...tableScored];
  } else if (tableScored.length > 0) {
    const pointerOverridesWeakTable = pointerScored.length > 0 && (
      hasDistinctProjectAnchor(pointerScored[0], tableScored[0])
      || (pointerScored[0].coverage > tableScored[0].coverage && pointerScored[0].score >= tableScored[0].score * 2)
    );
    chosen = pointerOverridesWeakTable ? pointerScored : tableScored;
  } else if (pointerScored.length > 0) {
    chosen = pointerScored;
  }

  if (chosen.length > 0) {
    const matches = chosen
      .slice(0, WHO_TOP_K)
      .map((item, idx) => buildMatch(item.entry, idx + 1, item.score, item.matchedTerms, false));
    return {
      query: rawQuery,
      matched: true,
      fallback: false,
      fallbackReason: null,
      routingFile: routing.file,
      matches,
    };
  }

  const fbName = routing.fallbackLine || DEFAULT_FALLBACK_LINE;
  const fbEntry = routing.byLine.get(fbName) || {
    line: fbName,
    source: 'fallback',
    repoGuide: false,
    summary: '未命中路由表时兜底转交并由其转派',
    owns: '',
  };
  return {
    query: rawQuery,
    matched: false,
    fallback: true,
    fallbackReason: '未命中、按兜底',
    routingFile: routing.file,
    matches: [buildMatch(fbEntry, 1, 0, [], true)],
  };
}

function formatListJson(snap) {
  const rowLines = snap.lines.map((item) => `    ${JSON.stringify(item)}`);
  return [
    '{',
    `  "sources": ${JSON.stringify(snap.sources)},`,
    `  "warnings": ${JSON.stringify(snap.warnings)},`,
    rowLines.length ? `  "lines": [\n${rowLines.join(',\n')}\n  ]` : '  "lines": []',
    '}',
  ].join('\n');
}

function printTextList(snap) {
  const boardsPart = snap.sources.boards ? ` | boards=${snap.sources.boards}` : '';
  console.log(`数据源: claude=${snap.sources.claude} | codex=${snap.sources.codex} | agy=${snap.sources.agy} | routing=${snap.sources.routing}${boardsPart}`);
  if (!snap.lines.length) {
    console.log('(无活跃线路)');
    return;
  }
  console.log('线名\t住哪家\t会话号\t最近活跃\t怎么叫醒\t是否双活\t它管什么');
  for (const item of snap.lines) {
    const dualLabel = item.dualActive
      ? `双活(${item.activeEngines.map((e) => e.engine).join('+')})`
      : '否';
    console.log(`${item.line}\t${item.engine}\t${item.sessionId}\t${item.lastActive}\t${item.wake.method}(${item.wake.target})\t${dualLabel}\t${item.scope || '-'}`);
  }
}

function printWhoText(res) {
  console.log(`查询: ${res.query}`);
  if (res.fallback) {
    console.log(`结果: ${res.fallbackReason} → ${res.matches[0].line}`);
  }
  for (const m of res.matches) {
    if (m.repoGuide) {
      console.log([
        `${m.rank}. 看仓内分工: ${m.rawText}`,
        `   说明: 无单一固定线，按仓内分工表查找负责线`,
      ].join('\n'));
      continue;
    }
    const tag = m.fallback ? `（${res.fallbackReason}）` : (m.source === 'pointer' ? '（项目指路）' : '');
    const where = m.registered ? m.engine : '未在活跃登记中找到';
    const sid = m.sessionId || '-';
    const dutyText = formatDutyScopeText(m.scope, m.scopeStatus, m.scopeReason);
    console.log([
      `${m.rank}. 负责线: ${m.line}${tag}`,
      `   住哪家: ${where}`,
      `   会话号: ${sid}`,
      `   怎么联系: ${m.contact}`,
      `   它管什么: ${dutyText}`,
      ...(m.routingHint && m.routingHint !== m.scope ? [`   路由规则: ${m.routingHint}`] : []),
      ...(m.dualActive && m.warning ? [`   ⚠ ${m.warning}`] : []),
    ].join('\n'));
  }
}

function buildCatalog(snapshot = null, opts = {}) {
  const snap = snapshot || loadRegistry(opts);
  return lineCatalog.buildCatalog(snap, {
    ...opts,
    helpers: {
      lineOf,
      normalizeTitle,
      extractVersion,
      formatTime,
      collectLineSessions,
    },
  });
}

function main(argv = process.argv.slice(2)) {
  const jsonFlag = argv.includes('--json');
  const allowSelfFlag = argv.includes('--allow-self');
  const strictDualFlag = argv.includes('--strict-dual');
  const holdPrimaryFlag = argv.includes('--hold-primary');
  const activeOnlyFlag = argv.includes('--active-only');
  let fromSessionId = '';
  let fromTitle = '';
  let lineFilter = '';
  let boardFilter = '';
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--allow-self' || a === '--strict-dual' || a === '--hold-primary' || a === '--active-only') continue;
    if (a === '--from-session') {
      fromSessionId = String(argv[++i] || '').trim();
      continue;
    }
    if (a.startsWith('--from-session=')) {
      fromSessionId = a.slice('--from-session='.length).trim();
      continue;
    }
    if (a === '--from') {
      fromTitle = String(argv[++i] || '').trim();
      continue;
    }
    if (a.startsWith('--from=')) {
      fromTitle = a.slice('--from='.length).trim();
      continue;
    }
    if (a === '--line') {
      lineFilter = String(argv[++i] || '').trim();
      continue;
    }
    if (a.startsWith('--line=')) {
      lineFilter = a.slice('--line='.length).trim();
      continue;
    }
    if (a === '--board') {
      boardFilter = String(argv[++i] || '').trim();
      continue;
    }
    if (a.startsWith('--board=')) {
      boardFilter = a.slice('--board='.length).trim();
      continue;
    }
    positional.push(a);
  }
  const sub = positional[0] || 'list';

  if (sub === 'list') {
    const snap = loadRegistry();
    enrichRegistryScopes(snap);
    for (const w of snap.warnings) console.error(`⚠ ${w}`);
    if (jsonFlag) console.log(formatListJson(snap));
    else printTextList(snap);
    return;
  }

  if (sub === 'resolve' || sub === 'lookup') {
    const rawQuery = positional.slice(1).join(' ').trim();
    if (!rawQuery) {
      console.error('用法: line-registry.js resolve <线名或完整标题> [--from-session <sid>] [--from <发件标题>] [--allow-self] [--json]');
      process.exit(2);
    }
    const snap = loadRegistry();
    enrichRegistryScopes(snap);
    const res = resolveTarget(rawQuery, snap, {
      fromSessionId,
      fromTitle,
      allowSelf: allowSelfFlag,
      strictDualActive: strictDualFlag,
      holdPrimaryOnDualActive: holdPrimaryFlag,
      boardData: snap._boardData,
    });
    if (!res.ok || !res.target) {
      if (jsonFlag) {
        console.log(JSON.stringify({
          ok: false,
          errorCode: res.errorCode,
          query: rawQuery,
          line: res.line,
          error: res.error,
          candidates: res.candidates || [],
          near: res.near || [],
        }));
      }
      console.error(res.error);
      process.exit(1);
    }
    const hit = res.target;
    if (hit.dualActive && hit.warning) console.error(`⚠ ${hit.warning}`);
    if (jsonFlag) {
      console.log(JSON.stringify(hit));
    } else {
      console.log([
        `线名: ${hit.line}`,
        `标题: ${hit.title}`,
        `住哪家: ${hit.engine}`,
        `会话号: ${hit.sessionId}`,
        `最近活跃: ${hit.lastActive}`,
        `怎么叫醒: ${hit.wake.how}`,
        `是否双活: ${hit.dualActive ? `是 (${(hit.activeEngines || []).map((e) => `${e.engine}:${e.sessionId}`).join(', ')})` : '否'}`,
        `匹配方式: ${hit.matchedBy || 'line'}`,
        `它管什么: ${formatDutyScopeText(hit.scope, hit.scopeStatus, hit.scopeReason)}`,
        ...(hit.routingHint && hit.routingHint !== hit.scope ? [`路由规则: ${hit.routingHint}`] : []),
      ].join('\n'));
    }
    return;
  }

  if (sub === 'who') {
    const rawQuery = positional.slice(1).join(' ').trim();
    if (!rawQuery) {
      console.error('用法: line-registry.js who <事由关键词> [--json]');
      process.exit(2);
    }
    const snap = loadRegistry();
    const res = whoHandles(rawQuery, snap);
    for (const m of res.matches) {
      if (m.dualActive && m.warning) console.error(`⚠ ${m.warning}`);
    }
    if (jsonFlag) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      printWhoText(res);
    }
    return;
  }

  if (sub === 'catalog' || sub === 'directory') {
    const snap = loadRegistry();
    const cat = buildCatalog(snap, {
      lineFilter: lineFilter || positional.slice(1).join(' ').trim(),
      boardFilter,
      activeOnly: activeOnlyFlag,
    });
    for (const w of cat.warnings) console.error(`⚠ ${w}`);
    if (jsonFlag) {
      console.log(JSON.stringify(cat, null, 2));
    } else {
      console.log(lineCatalog.formatCatalogText(cat));
    }
    return;
  }

  console.error('用法: line-registry.js list [--json] | resolve <线名> [--strict-dual] [--hold-primary] [--json] | who <事由关键词> [--json] | catalog [--json] [--line <线名>] [--board <板名>] [--active-only]');
  process.exit(2);
}

if (require.main === module) {
  main();
}

module.exports = {
  lineOf,
  stripTrailingParens,
  normalizeTitle,
  extractVersion,
  hasExplicitTargetSpec,
  isMachineSender,
  loadRegistry,
  resolveTarget,
  resolveLine,
  isMessageForSession,
  nearLines,
  titleOfSession,
  resolveCodexPaths,
  isSocketPresent,
  resolveRoutingFile,
  parseRoutingMarkdown,
  loadRoutingTable,
  resolveExplicitAlias,
  canonicalizeLine: lineAlias.canonicalizeLine,
  aliasesOf: lineAlias.aliasesOf,
  equivalentLineNames: lineAlias.equivalentLineNames,
  isSameCanonicalLine: lineAlias.isSameCanonicalLine,
  collectLineSessions,
  enrichRegistryScopes,
  formatDutyScopeText,
  buildCatalog,
  loadBoardBindings: lineCatalog.loadBoardBindings,
  whoHandles,
};
