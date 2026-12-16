#!/usr/bin/env node
'use strict';
/**
 * wake-action-bridge.js —— `inbox.js wake` 行动件桥接模块（独立可集成件）
 *
 * 根因：
 *   外部脚本调用 `inbox.js wake --to <线> --text "【要你做#xxxx】..."` 或 `"【急】..."`（且未传 --steer）时，
 *   旧路径直接走裸 `wake()` / `codex queue`，既未落信箱，也未传 line/msg/box 合并短指针，
 *   在 Codex 桌面独占（active writer）导致 turn/steer 失败时也未登记 mailBoundary.queueUrgentFallback，
 *   造成行动件与急件撤销滞留桌面队列长达一小时、当前轮 PostToolUse 零注入。
 *
 * 设计：
 *   1. 严格识别带规范行动件标记的文本（【要你做#xxxx】、【急】/【急#xxxx】）；
 *   2. 严格保留 --probe、普通无标签机器唤醒、已有机器指针（【信箱投递/待读/指路/到点/直发】【回执到了】）原路径；
 *   3. 跨线保护：若正文显式声明 `发给 <X>:` 且归一化后与目标线不一致，绝不写入目标线信箱；
 *   4. 行动件统一落信箱（含幂等去重与同号未读 viaWake 撤销覆盖）→ 复用现有 1 档发送（Codex 走 wakeCodex+单条短指针+保留人工首位；Claude 走直发）→ 未直达时登记 mailBoundary.queueUrgentFallback，当前轮 PostToolUse / PostToolBatch 立即按「撤销/急优先 → 要你做按序」注入；
 *   5. 保留原有 wake JSON 契约，异常 fail-open 回退原 wake()。
 */

const MACHINE_POINTER_HEAD_RE = /^【(?:信箱投递|信箱指路|信箱待读|信箱到点|信箱直发|回执到了)】/;
const ASK_HEAD_RE = /^【(要你做#([0-9a-f]{4}))】/i;
const URGENT_HEAD_RE = /^【(急(?:#([0-9a-f]{4}))?)】/i;
const DECLARED_TARGET_RE = /^\s*发给\s+([^:：\n(（\[]+?)(?=\s*[:：\n(（\[]|$)/;
function defaultCanonicalLine(name) {
  return String(name || '')
    .replace(/\s*[(\uff08][^()\uff08\uff09]*[)\uff09]\s*$/g, '')
    .replace(/\s*v\d+(?:\.\d+)*\s*$/i, '')
    .trim();
}

// 只认明确撤回，不从讨论、假设或后文另一编号推断撤回。
function extractRevokeCodes(text, headCode = '') {
  const body = String(text).replace(/^【急(?:#[a-f0-9]{4})?】/i, '').replace(DECLARED_TARGET_RE, '').replace(/^[：:\s]+/, '');
  const codes = new Set();
  for (const part of body.split(/[。！？；;\n]/)) {
    const code = part.match(/^\s*#([a-f0-9]{4})(?![a-f0-9])/i);
    const clause = code ? part.slice(code[0].length) : part;
    const id = code ? code[1] : headCode;
    if (!id || /不要撤|勿撤|不撤|别撤|是否|如果|能否|[?？]|#/.test(clause)) continue;
    if (/^\s*(?:最新)?(?:已|请)?(?:撤销|撤下|撤回|取消|作废)/.test(clause) ||
        /[，,]\s*请撤(?:销|下|回)此前停单请求/.test(clause)) codes.add(id.toLowerCase());
  }
  return [...codes];
}

/**
 * 分类 wake --text 是否为带规范标记的本线行动件。
 * 返回：
 * - { isAction: false, reason, ... }：保持原 wake() 路径
 * - { isAction: true, kind: 'ask'|'urgent', tag, askId, isUrgent, revokes, declaredLine }
 */
function classifyWakeText(text, targetLine = '', opts = {}) {
  if (opts.probe) return { isAction: false, reason: 'probe' };
  const raw = String(text || '').trim();
  if (!raw) return { isAction: false, reason: 'empty' };
  if (MACHINE_POINTER_HEAD_RE.test(raw)) {
    return { isAction: false, reason: 'machine-pointer' };
  }

  let kind = '';
  let tag = '';
  let askId = '';
  let headCode = '';
  let isUrgent = false;
  let headLen = 0;

  const askMatch = ASK_HEAD_RE.exec(raw);
  if (askMatch) {
    kind = 'ask';
    askId = askMatch[2].toLowerCase();
    tag = `要你做#${askId}`;
    headLen = askMatch[0].length;
  } else {
    const urgMatch = URGENT_HEAD_RE.exec(raw);
    if (!urgMatch) {
      return { isAction: false, reason: 'plain-wake' };
    }
    kind = 'urgent';
    headCode = urgMatch[2] ? urgMatch[2].toLowerCase() : '';
    tag = headCode ? `急#${headCode}` : '急';
    isUrgent = true;
    headLen = urgMatch[0].length;
  }

  const canon = typeof opts.canonicalLine === 'function' ? opts.canonicalLine : defaultCanonicalLine;
  const rest = raw.slice(headLen);
  const declMatch = DECLARED_TARGET_RE.exec(rest);
  const declaredLine = declMatch ? declMatch[1].trim() : '';
  const canonTarget = canon(targetLine);
  if (declaredLine && canonTarget) {
    const canonDeclared = canon(declaredLine);
    if (canonDeclared && canonDeclared !== canonTarget) {
      return {
        isAction: false,
        crossLineMismatch: true,
        declaredLine,
        targetLine: canonTarget,
        reason: 'cross-line-mismatch',
      };
    }
  }

  const revokes = isUrgent ? extractRevokeCodes(raw, headCode) : [];
  return {
    isAction: true,
    kind,
    tag,
    askId,
    isUrgent,
    revokes,
    declaredLine,
  };
}

function makeMsgId(t) {
  return `${Number(t).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 将带规范标记的行动件落入目标线信箱，走现有 1 档发送与工具边界保底路径，
 * 并返回向后兼容原 `inbox.js wake` JSON 契约的结果对象。
 */
function deliverWakeAction({
  text,
  target,
  snap = null,
  from = '',
  senderSid = '',
  explicitSteer = false,
  now: nowOverride,
  canonicalLine = defaultCanonicalLine,
  readBox,
  writeBox,
  updateBoxMessage,
  withBoxLock,
  rowOf,
  wake,
  wakeCodex,
  mailBoundary,
  log = null,
}) {
  if (!target || !target.line) {
    return null;
  }
  const line = canonicalLine(target.line);
  const cls = classifyWakeText(text, line, { canonicalLine });
  if (!cls.isAction) return null;

  const t = Number.isFinite(nowOverride) ? nowOverride : Date.now();
  const safeFrom = String(from || '').trim() || '(wake)';
  const lockBox = typeof withBoxLock === 'function' ? withBoxLock : (_line, fn) => fn();

  let box = [];
  let m = null;
  let deduped = false;
  const revokedIds = [];

  lockBox(line, () => {
    box = readBox(line);
    if (!Array.isArray(box)) throw new Error('invalid inbox data');
    // 历史巡检会先投详情、再唤醒同号。已有投递回执时不得再发或另建第二封信。
    if (cls.askId && text.includes('详情已投信箱')) {
      const original = box.findLast(x => x && !x.withdrawnAt && x.ask === cls.askId &&
        x.toSessionId === target.sessionId && (x.from === 'pr-wait 后台(机器)' ||
          (senderSid && x.fromSessionId === senderSid)));
      if (original) {
        m = original;
        deduped = true;
        return;
      }
    }
    const existing = box.find((x) => {
      if (!x || !x.viaWake || x.readAt || x.withdrawnAt) return false;
      if (target.sessionId && x.toSessionId && x.toSessionId !== target.sessionId) return false;
      if ((x.fromSessionId || '') !== senderSid || x.from !== safeFrom) return false;
      if (cls.askId && x.ask === cls.askId && x.text === text) return true;
      if (!cls.askId && x.tag === cls.tag && x.text === text) return true;
      return false;
    });

    if (existing) {
      m = existing;
      deduped = true;
    } else {
      m = {
        id: makeMsgId(t),
        at: t,
        from: safeFrom,
        tag: cls.tag,
        text: String(text),
        deliveryLevel: 1,
        deliveryState: 'enqueued',
        viaWake: true,
        ...(cls.isUrgent || explicitSteer ? { steer: true } : {}),
        ...(cls.askId ? { ask: cls.askId, by: t } : {}),
        ...(cls.revokes.length ? { revokes: cls.revokes } : {}),
        ...(target.sessionId ? { toSessionId: target.sessionId, toTitle: target.title, toEngine: target.engine } : {}),
        ...(senderSid ? { fromSessionId: senderSid } : {}),
      };
    }

    let dirty = false;
    if (cls.revokes.length > 0) {
      const revokeSet = new Set(cls.revokes);
      for (const x of box) {
        if (!x || x.id === m.id || !x.viaWake || x.readAt || x.withdrawnAt) continue;
        if (target.sessionId && x.toSessionId && x.toSessionId !== target.sessionId) continue;
        if (!senderSid || senderSid !== x.fromSessionId || !target.sessionId || x.toSessionId !== target.sessionId) continue;
        if (x.ask && revokeSet.has(String(x.ask).toLowerCase())) {
          x.withdrawnAt = t;
          x.withdrawnReason = 'wake-revoked';
          x.withdrawnBy = m.id;
          revokedIds.push(x.id);
          dirty = true;
        }
      }
    }

    if (!deduped) {
      box.push(m);
      dirty = true;
    }
    if (dirty) {
      writeBox(line, box);
    }
  });

  if (deduped && m.readAt && m.deliveryState === 'delivered') {
    return {status:'sent', sid:target.sessionId, deduped:true, delivered:true, bridgedToInbox:true};
  }
  if (deduped && !m.viaWake) return {status:'busy', sid:target.sessionId, deduped:true, bridgedToInbox:true};
  const applyPatch = (patch) => {
    Object.assign(m, patch);
    if (typeof updateBoxMessage === 'function') {
      box = updateBoxMessage(line, m.id, patch);
    } else {
      lockBox(line, () => {
        const latest = Array.isArray(readBox(line)) ? readBox(line) : [];
        for (const x of latest) {
          if (x && x.id === m.id && !x.withdrawnAt) Object.assign(x, patch);
        }
        writeBox(line, latest);
        box = latest;
      });
    }
  };

  const renderRow = typeof rowOf === 'function' ? rowOf : (msg, body) => `[${msg.tag}] ${body}`;
  let wr = null;
  let boundaryRegistered = false;

  if (target.engine === 'codex') {
    const codexMsg = `【信箱投递】发给 ${line}:\n${renderRow(m, m.text)}`;
    const tKey = mailBoundary?.targetKey ? mailBoundary.targetKey(line, 'codex', target.sessionId) : '';
    const runCodex = () => wakeCodex(target, codexMsg, false, snap?.codexPaths || null, {
      steer: true,
      tier: 1,
      line,
      msg: m,
      box,
    });
    wr = (tKey && mailBoundary?.withTargetLock)
      ? mailBoundary.withTargetLock(tKey, runCodex)
      : runCodex();

    if (wr && wr.status === 'sent') {
      const deferred = Boolean(wr.queuedForTurnEnd || wr.mergedPointerOnly);
      const patch = {
        wakeAt: t,
        wakeSid: wr.sid || target.sessionId,
        wakeEngine: 'codex',
        deliveryLevel: 1,
        deliveryState: deferred ? 'enqueued' : 'delivered',
        ...(deferred ? {} : { readAt: t, deliveredAt: t }),
        ...(wr.queueItemId ? { codexQueueItemId: wr.queueItemId } : {}),
        ...(wr.steered ? { wakeSteered: true, ...(wr.turnId ? { wakeTurnId: wr.turnId } : {}) } : {}),
      };
      applyPatch(patch);
      if (deferred && mailBoundary?.queueUrgentFallback) {
        try {
          mailBoundary.queueUrgentFallback({
            line,
            engine: 'codex',
            sessionId: wr.sid || target.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackQueueItemId: wr.queueItemId || null,
          });
          boundaryRegistered = true;
        } catch (_) { /* fail-open */ }
      }
    } else {
      const patch = {
        wakeErr: wr?.err || 'codex-wake-failed',
        deliveryLevel: 1,
        deliveryState: 'enqueued',
        wakeEngine: 'codex',
        wakeSid: wr?.sid || target.sessionId,
        ...(wr?.queuedOnly ? { queuedOnly: true } : {}),
        ...(wr?.queueItemId ? { codexQueueItemId: wr.queueItemId } : {}),
      };
      applyPatch(patch);
      if (mailBoundary?.queueUrgentFallback) {
        try {
          mailBoundary.queueUrgentFallback({
            line,
            engine: 'codex',
            sessionId: wr?.sid || target.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackQueueItemId: wr?.queueItemId || null,
            fallbackFailed: !wr?.queuedOnly && !wr?.queueItemId,
            fallbackErr: wr?.err || null,
          });
          boundaryRegistered = true;
        } catch (_) { /* fail-open */ }
      }
    }
  } else {
    const claudeMsg = `【信箱直发】发给 ${line}:\n${renderRow(m, m.text)}`;
    wr = wake(line, claudeMsg, false, snap, { steer: true, resolved: target });
    if (wr && wr.status === 'sent') {
      applyPatch({
        readAt: t,
        deliveredAt: t,
        wakeAt: t,
        wakeSid: wr.sid || target.sessionId,
        wakeEngine: 'claude',
        deliveryLevel: 1,
        deliveryState: 'delivered',
      });
    } else {
      applyPatch({
        wakeErr: wr?.err || 'claude-wake-failed',
        deliveryLevel: 1,
        deliveryState: 'enqueued',
        wakeEngine: 'claude',
        wakeSid: wr?.sid || target.sessionId,
      });
      if (mailBoundary?.queueUrgentFallback) {
        try {
          mailBoundary.queueUrgentFallback({
            line,
            engine: 'claude',
            sessionId: wr?.sid || target.sessionId,
            msg: m,
            readBox,
            writeBox,
            now: t,
            fallbackFailed: true,
            fallbackErr: wr?.err || null,
          });
          boundaryRegistered = true;
        } catch (_) { /* fail-open */ }
      }
    }
  }

  if (typeof log === 'function') {
    try {
      log('wake-action-bridged', m, line, {
        sid: wr?.sid || target.sessionId || null,
        engine: target.engine || 'claude',
        status: wr?.status || 'error',
        steered: Boolean(wr?.steered),
        boundaryRegistered,
        deduped,
        revokedCount: revokedIds.length,
      });
    } catch (_) {}
  }

  return {
    ...(wr && typeof wr === 'object' ? wr : { status: 'error', err: 'wake-bridge-empty-result' }),
    bridgedToInbox: true,
    msgId: m.id,
    actionKind: cls.kind,
    boundaryRegistered,
    ...(deduped ? { deduped: true } : {}),
    ...(revokedIds.length ? { revokedMsgIds: revokedIds } : {}),
  };
}

/**
 * `inbox.js wake` 统一入口包装：
 * - --probe / 普通无标签唤醒 / 已有机器指针 / 跨线不匹配 ⇒ 原样走 fallbackWake()
 * - 规范行动件 ⇒ 走 deliverWakeAction()
 * - 任何异常 ⇒ fail-open 回退 fallbackWake()，绝不阻断唤醒
 */
function runWakeWithActionBridge(params) {
  const {
    text = '',
    probe = false,
    target = null,
    canonicalLine = defaultCanonicalLine,
    fallbackWake,
  } = params || {};

  let persisted = false;
  if (probe) return fallbackWake();
  try {
    const cls = classifyWakeText(text, target?.line || '', { canonicalLine, probe: false });
    if (cls.crossLineMismatch) return {status: 'error', err: '消息收件线与目标不一致'};
    if (!cls.isAction) return fallbackWake();
    const res = deliverWakeAction({...params, writeBox: (...args) => { params.writeBox(...args); persisted = true; }});
    return res || fallbackWake();
  } catch (_) {
    if (persisted) return {status: 'error', err: '已写入信箱，直达状态未确认，不重发'};
    return fallbackWake();
  }
}

module.exports = {
  classifyWakeText,
  deliverWakeAction,
  runWakeWithActionBridge,
  extractRevokeCodes,
};
