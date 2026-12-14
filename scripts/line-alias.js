#!/usr/bin/env node
'use strict';
/**
 * 共享明确线名别名与稳定线名归一化模块（零外部文件依赖，隔离 HOME 可用）。
 * - 仅按归一化完整线名精确匹配，绝不模糊匹配；
 * - 显式排除近似名（如 AI平台-运维、ops-repo）；
 * - 路由表（reference/rules-ondemand/line-routing.md）可用时以其声明为准，缺失时回落内置明确别名。
 */

const DEFAULT_EXPLICIT_ALIASES = Object.freeze([
  Object.freeze({
    alias: '运维',
    targetLine: '示例-运维',
    neverMatch: Object.freeze(['AI平台-运维', 'ops-repo']),
    rawText: '运维 → 示例-运维（绝不匹配 AI平台-运维、ops-repo）',
  }),
]);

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

function buildAliasMaps(aliasList) {
  const aliases = new Map();
  const aliasesByTarget = new Map();
  const neverMatchByQuery = new Map();
  for (const item of aliasList || []) {
    if (!item || !item.alias || !item.targetLine) continue;
    const normAlias = normalizeTitle(item.alias);
    const normTarget = normalizeTitle(item.targetLine);
    if (!normAlias || !normTarget || normAlias === normTarget) continue;
    if (!aliases.has(normAlias)) {
      const neverMatch = Array.isArray(item.neverMatch) ? [...item.neverMatch] : [];
      aliases.set(normAlias, {
        alias: item.alias,
        targetLine: item.targetLine,
        neverMatch,
        rawText: item.rawText || `${item.alias} → ${item.targetLine}`,
      });
      if (!aliasesByTarget.has(item.targetLine)) aliasesByTarget.set(item.targetLine, []);
      if (!aliasesByTarget.get(item.targetLine).includes(item.alias)) {
        aliasesByTarget.get(item.targetLine).push(item.alias);
      }
      for (const nm of neverMatch) {
        const normNm = normalizeTitle(nm);
        if (!normNm) continue;
        if (!neverMatchByQuery.has(normNm)) neverMatchByQuery.set(normNm, new Set());
        neverMatchByQuery.get(normNm).add(normTarget);
      }
    }
  }
  return { aliases, aliasesByTarget, neverMatchByQuery };
}

let cachedDefaults = null;
function defaultAliasMaps() {
  if (!cachedDefaults) {
    cachedDefaults = buildAliasMaps(DEFAULT_EXPLICIT_ALIASES);
  }
  return cachedDefaults;
}

function getActiveAliasMaps(routing = null) {
  if (routing && routing.status === 'ok' && routing.aliases instanceof Map) {
    return routing;
  }
  if (routing && routing.aliases instanceof Map && routing.aliases.size > 0) {
    return routing;
  }
  return defaultAliasMaps();
}

function resolveAliasRule(rawLineOrTitle, routing = null) {
  const base = lineOf(rawLineOrTitle);
  if (!base) return null;
  const norm = normalizeTitle(base);
  const maps = getActiveAliasMaps(routing);
  const hit = maps.aliases.get(norm) || null;
  if (!hit) return null;
  const neverSet = maps.neverMatchByQuery && maps.neverMatchByQuery.get(norm);
  if (neverSet && neverSet.has(normalizeTitle(hit.targetLine))) return null;
  return hit;
}

function canonicalizeLine(rawLineOrTitle, routing = null) {
  const base = lineOf(rawLineOrTitle);
  if (!base) return '';
  const hit = resolveAliasRule(base, routing);
  return hit ? hit.targetLine : base;
}

function aliasesOf(lineName, routing = null) {
  const canon = canonicalizeLine(lineName, routing);
  if (!canon) return [];
  const maps = getActiveAliasMaps(routing);
  const exact = maps.aliasesByTarget && maps.aliasesByTarget.get(canon);
  if (exact && exact.length) return [...exact];
  const normCanon = normalizeTitle(canon);
  if (maps.aliasesByTarget) {
    for (const [target, list] of maps.aliasesByTarget.entries()) {
      if (normalizeTitle(target) === normCanon) return [...list];
    }
  }
  return [];
}

function equivalentLineNames(lineName, routing = null) {
  const canon = canonicalizeLine(lineName, routing);
  if (!canon) return [];
  const out = [canon];
  for (const al of aliasesOf(canon, routing)) {
    if (!out.includes(al)) out.push(al);
  }
  return out;
}

function isSameCanonicalLine(a, b, routing = null) {
  const ca = canonicalizeLine(a, routing);
  const cb = canonicalizeLine(b, routing);
  return Boolean(ca && cb && normalizeTitle(ca) === normalizeTitle(cb));
}

module.exports = {
  DEFAULT_EXPLICIT_ALIASES,
  lineOf,
  normalizeTitle,
  buildAliasMaps,
  defaultAliasMaps,
  resolveAliasRule,
  canonicalizeLine,
  aliasesOf,
  equivalentLineNames,
  isSameCanonicalLine,
};
