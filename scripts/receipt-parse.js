#!/usr/bin/env node
'use strict';
/**
 * receipt-parse.js —— inbox.js 与 mail-boundary.js 共用的回执编号解析模块。
 *
 * 规则：
 * 1. 只认回执标签本身（回执#xxxx ...）、正文开头连续的回执头行（含旧格式与同头多编号联合回执，
 *    以及直发多行逐条回执头），以及回执正文里显式「#xxxx 同一件 / 一起」合并声明。
 * 2. 正文句中、后续说明段、引用块（>）或知会转述里出现的【回执#xxxx】一律不计入本信回执编号，
 *    绝不吞改原始正文。
 * 3. 知会消息仅当首个非空行以回执头开头时才按旧格式回执处理；行中或后文转述【回执#xxxx】不认回执。
 */

const RECEIPT_TAG = /^回执(?:[ \t]*#[0-9a-f]{4})*$/i;
// 保留给外部兼容判断（如 peer-ask-receipt.js 粗判 SendMessage 是否含回执头）；实际取号一律走 RECEIPT_HEAD_LINE。
const RECEIPT_HEAD = /【回执(?:[ \t]*#[0-9a-f]{4}\b[^】\r\n]*)?】/i;
// 仅匹配行首（允许可选「发给 <收件方>:」前缀）的回执头，避免匹配正文句中或引用块中的【回执#xxxx】。
const RECEIPT_HEAD_LINE = /^[ \t]*(?:发给[^:：\r\n]{0,40}[:：][ \t]*)?(【回执(?:[ \t]*#[0-9a-f]{4}\b[^】\r\n]*)?】)/i;
const RECEIPT_SAME_TASK_RE = /#([0-9a-f]{4})\b[ \t]*(?:同一件|一起)/gi;

function extractHashCodes(text) {
  return [...new Set([...String(text || '').matchAll(/#([0-9a-f]{4})\b/gi)].map((m) => m[1].toLowerCase()))];
}

function firstNonEmptyLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    if (line.trim()) return line;
  }
  return '';
}

function isReceiptTag(tag) {
  return typeof tag === 'string' && RECEIPT_TAG.test(tag);
}

function hasLeadingReceiptHead(text) {
  return RECEIPT_HEAD_LINE.test(firstNonEmptyLine(text));
}

function isReceiptMessage(tag, text = '') {
  if (isReceiptTag(tag)) return true;
  return tag === '知会' && hasLeadingReceiptHead(text);
}

function extractLeadingHeaderCodes(text) {
  const ids = [];
  const lines = String(text || '').split(/\r?\n/);
  let started = false;
  for (const line of lines) {
    if (!line.trim()) {
      if (started) break;
      continue;
    }
    const m = RECEIPT_HEAD_LINE.exec(line);
    if (!m) break;
    started = true;
    for (const id of extractHashCodes(m[1])) ids.push(id);
  }
  return ids;
}

function receiptIds(tag, text = '') {
  const rawText = String(text || '');
  const tagIsReceipt = isReceiptTag(tag);
  const hasLeading = hasLeadingReceiptHead(rawText);
  const ids = new Set(tagIsReceipt ? extractHashCodes(tag) : []);
  if (tagIsReceipt || hasLeading) {
    for (const id of extractLeadingHeaderCodes(rawText)) ids.add(id);
    for (const [, id] of rawText.matchAll(RECEIPT_SAME_TASK_RE)) {
      ids.add(id.toLowerCase());
    }
  }
  return ids;
}

function inboxReceiptIds(tag, text = '') {
  if (isReceiptTag(tag)) return [...receiptIds(tag, text)];
  if (tag !== '知会') return [];
  return hasLeadingReceiptHead(text) ? [...receiptIds('', text)] : [];
}

function extractReceiptCodes(msg) {
  if (!msg) return [];
  return inboxReceiptIds(String(msg.tag || ''), String(msg.text || ''));
}

function isValidPendingReceiptCode(msg, code) {
  if (!msg) return false;
  const rawCode = String(code || '').trim();
  if (!rawCode) return false;
  const validCodes = extractReceiptCodes(msg);
  if (validCodes.length > 0) {
    return validCodes.includes(rawCode.toLowerCase());
  }
  // 兼容无编号回执 --wake 回落到 msg.id 的合法场景；非回执消息一律拒绝。
  return isReceiptMessage(String(msg.tag || ''), String(msg.text || '')) && rawCode === String(msg.id || '');
}

module.exports = {
  RECEIPT_TAG,
  RECEIPT_HEAD,
  RECEIPT_HEAD_LINE,
  extractHashCodes,
  firstNonEmptyLine,
  isReceiptTag,
  hasLeadingReceiptHead,
  isReceiptMessage,
  receiptIds,
  inboxReceiptIds,
  extractReceiptCodes,
  isValidPendingReceiptCode,
};
