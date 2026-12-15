'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const kitSource = fs.readFileSync(path.join(__dirname,'kit.js'),'utf8');
function extractFunction(src, name) {
  const sig = `function ${name}(`;
  const start = src.indexOf(sig);
  assert.notEqual(start, -1, `missing ${sig}`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escape = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inSingle || inDouble) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (inSingle && ch === "'") inSingle = false;
      if (inDouble && ch === '"') inDouble = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function makeClassList() {
  const set = new Set();
  return {
    add(...cls) { cls.forEach((c) => { if (c) set.add(c); }); },
    remove(...cls) { cls.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toArray() { return Array.from(set); },
  };
}

function makeEl() {
  const attrs = Object.create(null);
  return {
    textContent: '',
    value: '',
    title: '',
    hidden: false,
    classList: makeClassList(),
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    querySelector() { return null; },
  };
}

function makeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _raw: map,
  };
}

function createHarness(fetchImpl, opts = {}) {
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const postCalls = [];
  const refreshCalls = [];

  const fnNames = [
    'ansAdoptLateFollowups',
    'ansGetLateFollowup',
    'ansAdoptSingleLateFollowup',
    'ansLateFollowupReceipt',
    'ansBumpWriteEpoch',
    'ansAdopt',
    'ansAdoptDrafts',
    'ansPost',
    'ansSig',
    'draftPageId',
    'draftKey',
    'draftNormText',
    'draftVersionsMatch',
    'draftAll',
    'draftPut',
    'draftSet',
    'draftDrop',
    'ansHint',
    'ansCurSig',
    'ansHasContent',
    'ansIsExactSent',
    'ansIsQueuedReady',
    'ansPaintCard',
    'ansSubbed',
    'ansCounted',
    'ansSave',
  ];

  const ctx = {
    console,
    Date,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    localStorage,
    sessionStorage,
    navigator: { onLine: true },
    document: { activeElement: null },
    window: { sessionStorage },
    HTTP: true,
    ANS_PAGE: opts.page || 'board-test.html',
    DRAFT_KEY: 'status-board-ans-draft:' + (opts.page || 'board-test.html'),
    DRAFT_DAYS: 14,
    ANS: {},
    ANS_OWN: {},
    ANS_P: {},
    ANS_DRAFTS: {},
    ANS_DRAFTS_OWN: {},
    ANS_DRAFTS_P: {},
    ANS_PROP: {},
    ANS_LAST_RESP: Object.create(null),
    ANS_FETCH_SEQ: Object.create(null),
    ANS_WRITE_EPOCH: Object.create(null),
    ANS_LATE_FOLLOWUPS: Object.create(null),
    ANS_SESSION_SENT: Object.create(null),
    ANS_CHAIN: Promise.resolve(),
    ANS_JUST: null,
    PROJ_IDS: {},
    fetch: (url, init) => {
      if (String(url).startsWith('/_answer') && init && init.method === 'POST') {
        postCalls.push({ url, body: JSON.parse(init.body) });
      }
      return fetchImpl(url, init);
    },
    ansNow: () => '2026-12-15T01:00:00Z',
    ansWhen: (ts) => ts ? '01:00' : '',
    ansEff: (rec) => {
      const a = ctx.ANS && ctx.ANS[rec.id];
      return a ? { a, via: '' } : null;
    },
    ansPaintOpts: () => {},
    ansPaintButtons: () => {},
    ansPaintConflict: () => {},
    ansPaintConflictRecovery: () => {},
    ansRefresh: () => { refreshCalls.push(1); },
    ansSaysSend: () => false,
    ansBaseSync: (rec, a) => {
      rec.baseLoaded = true;
      rec.baseTsRaw = (a && (a.sub || a.ts)) ? String(a.sub || a.ts) : '';
    },
    ansStampMs: (o) => {
      const ms = o ? Date.parse(o.sub || o.ts || '') : NaN;
      return isNaN(ms) ? 0 : ms;
    },
    ansSubmitState: (rec, restore) => {
      if (!restore && !rec.submitError && !rec.linkDraft) {
        sessionStorage.removeItem('submit:' + rec.id);
      }
    },
    draftMarkSaved: () => {},
    paintOnBoardDraftDiff: () => {},
  };

  vm.createContext(ctx);
  const bundle = fnNames.map((n) => extractFunction(kitSource, n)).join('\n\n');
  vm.runInContext(bundle, ctx);

  function makeRec(id = 'q-1', noteText = '补充说明 [file:proof.png]', choice = '') {
    const noteEl = makeEl();
    noteEl.value = noteText;
    const rec = {
      id,
      q: '原卡问题',
      page: '',
      pick: choice,
      note: noteEl,
      lastNoteVal: noteText,
      cd: makeEl(),
      head: makeEl(),
      mark: makeEl(),
      copied: makeEl(),
      hint: makeEl(),
      undo: makeEl(),
      opts: [],
      lab: {},
      localEdit: true,
      localRev: 1,
      draftGen: 0,
      draftTsRaw: '',
      sent: null,
      subSig: null,
      skip: null,
      queued: false,
      queuedSig: null,
      saving: null,
      savingSig: null,
      savingIntent: null,
      submitting: false,
      lastSaveFailed: false,
      retryInput: null,
      submitError: '',
      submitRetry: null,
      conflict: null,
      lateFollowup: null,
    };
    return rec;
  }

  return { ctx, makeRec, postCalls, refreshCalls, localStorage };
}

function jsonResp(status, body) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
}

test('same-request singular late_followup success with empty answers shows 已送到原行 with no failure or retry', async () => {
  const { ctx, makeRec, postCalls } = createHarness((url, init) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    return jsonResp(200, {
      ok: true,
      duplicate: false,
      late_followup: {
        handled: true,
        ok: true,
        duplicate: false,
        status: 'submitted_followup',
        delivery_status: 'delivered',
        recovery_id: 'lfu-1234567890',
        row_ack: '42',
        owner_line: 'dev-line',
        destination: '已投进 dev-line 信箱 · 挂原行 #42',
      },
      answers: {},
      drafts: {},
    });
  });

  const rec = makeRec('q-late-1', '补一张截图 [file:evidence.png]');
  ctx.draftSet(rec);
  rec.submitError = '旧失败';
  rec.lastSaveFailed = true;

  const res = await ctx.ansSave(rec, true, 'send');
  assert.equal(res, true);
  assert.equal(postCalls.length, 1);
  assert.equal(rec.lastSaveFailed, false);
  assert.equal(rec.retryInput, null);
  assert.equal(rec.submitError, '');
  assert.equal(rec.hint.classList.contains('ans-fail'), false);
  assert.equal(rec.hint.classList.contains('ans-hint-sent'), true);
  assert.match(rec.hint.textContent, /补充已送达/);
  assert.equal(rec.mark.classList.contains('ans-mark-fail'), false);
  assert.equal(rec.mark.classList.contains('ans-mark-sent'), true);
  assert.ok(rec.mark.textContent); assert.equal(rec.lateFollowup.receipt.row_ack,'42');
  assert.equal(rec.cd.classList.contains('ans-done'), true);
  assert.equal(rec.localEdit, false);
  assert.equal(ctx.draftAll('')[rec.id], undefined);
});

test('duplicate receipt succeeds cleanly and repeat send does not submit again', async () => {
  const { ctx, makeRec, postCalls } = createHarness((url) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    return jsonResp(200, {
      ok: true,
      duplicate: true,
      late_followup: {
        handled: true,
        ok: true,
        duplicate: true,
        already_received: true,
        status: 'confirmed_same',
        delivery_status: 'already_received',
        row_ack: '18',
      },
      answers: {},
      drafts: {},
    });
  });

  const rec = makeRec('q-dup-1', '同一条补充内容');
  const first = await ctx.ansSave(rec, true, 'send');
  assert.equal(first, true);
  assert.equal(postCalls.length, 1);
  assert.equal(rec.lastSaveFailed, false);
  assert.equal(rec.hint.classList.contains('ans-fail'), false);
  assert.match(rec.hint.textContent, /补充已送达/);
  assert.match(rec.hint.textContent, /未重复提交/);

  // Clicking send again with unchanged content must NOT fire another POST
  const second = await ctx.ansSave(rec, true, 'send');
  assert.equal(second, true);
  assert.equal(postCalls.length, 1);
  assert.equal(rec.lastSaveFailed, false);
  assert.equal(rec.hint.classList.contains('ans-fail'), false);
  assert.equal(ctx.ansIsExactSent(rec), true);
});

test('HTTP 503 preserves original draft and reports failure', async () => {
  const { ctx, makeRec } = createHarness((url) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    return jsonResp(503, {
      ok: false,
      error: '收卡后追补投递失败，草稿已保留',
      late_followup: {
        handled: true,
        ok: false,
        delivery_status: 'failed',
        error: '收卡后追补投递失败，草稿已保留',
      },
      answers: {},
      drafts: {},
    });
  });

  const rec = makeRec('q-503', '重要补充不能丢');
  ctx.draftSet(rec);

  const res = await ctx.ansSave(rec, true, 'send');
  assert.equal(res, false);
  assert.equal(rec.lastSaveFailed, true);
  assert.equal(rec.localEdit, true);
  assert.equal(rec.note.value, '重要补充不能丢');
  assert.equal(rec.hint.classList.contains('ans-fail'), true);
  assert.match(rec.hint.textContent, /草稿已保留/);
  assert.equal(ctx.draftAll('')[rec.id].note, '重要补充不能丢');
});

test('HTTP 409 stale_rejected preserves original draft and returns conflict', async () => {
  const { ctx, makeRec } = createHarness((url) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    return jsonResp(409, {
      ok: false,
      conflict: true,
      stale_rejected: true,
      reason: 'late_followup_stale',
      late_followup: {
        handled: true,
        ok: false,
        stale_rejected: true,
        conflict: true,
        delivery_status: 'stale_rejected',
      },
      answers: {},
      drafts: {},
    });
  });

  const rec = makeRec('q-409', '旧页面里的草稿');
  ctx.draftSet(rec);

  const res = await ctx.ansSave(rec, true, 'send');
  assert.equal(res, 'conflict');
  assert.equal(rec.localEdit, true);
  assert.equal(rec.note.value, '旧页面里的草稿');
  assert.equal(rec.hint.classList.contains('ans-fail'), true);
  assert.equal(ctx.draftAll('')[rec.id].note, '旧页面里的草稿');
});

test('delivery_status unknown (503 or 200) never counts as success and preserves draft', async () => {
  for (const [status, payload] of [
    [503, {
      ok: false,
      error: '上次投递超时，送达状态未知；已保留原草稿',
      late_followup: { handled: true, ok: false, delivery_status: 'unknown' },
      answers: {},
    }],
    [200, {
      ok: true,
      late_followup: { handled: true, ok: true, delivery_status: 'unknown' },
      answers: {},
    }],
  ]) {
    const { ctx, makeRec } = createHarness((url) => {
      if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
      return jsonResp(status, payload);
    });
    const rec = makeRec('q-unk-' + status, '超时未知的草稿');
    ctx.draftSet(rec);

    const res = await ctx.ansSave(rec, true, 'send');
    assert.equal(res, false, `status ${status} with unknown delivery_status must fail`);
    assert.equal(rec.lastSaveFailed, true);
    assert.equal(rec.localEdit, true);
    assert.equal(rec.note.value, '超时未知的草稿');
    assert.equal(rec.hint.classList.contains('ans-fail'), true);
    assert.equal(ctx.draftAll('')[rec.id].note, '超时未知的草稿');
  }
});

test('forbids judging success from old cached late_followups or stale ANS_LAST_RESP with identical text', async () => {
  const { ctx, makeRec } = createHarness((url) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    // This request returns NO late_followup receipt (only old collected answer with different note)
    return jsonResp(200, {
      ok: true,
      answers: {
        'q-cache-1': {
          copied: true,
          choice: '',
          note: '更早收卡时的原回答',
          ts: '2026-12-14T10:00:00Z',
          sub: '2026-12-14T10:00:00Z',
        },
      },
      drafts: {},
    });
  });

  const rec = makeRec('q-cache-1', '完全相同的缓存文案');
  // Seed old page-level caches with the exact same note text and a prior success response
  ctx.ANS_LATE_FOLLOWUPS['board-test.html'] = {
    'q-cache-1': {
      handled: true,
      ok: true,
      delivery_status: 'delivered',
      note: '完全相同的缓存文案',
      row_ack: '99',
    },
  };
  ctx.ANS_LAST_RESP['board-test.html'] = {
    _httpStatus: 200,
    ok: true,
    late_followup: { handled: true, ok: true, delivery_status: 'delivered', row_ack: '99' },
  };
  ctx.draftSet(rec);

  const res = await ctx.ansSave(rec, true, 'send');
  assert.equal(res, false);
  assert.equal(rec.lastSaveFailed, true);
  assert.equal(rec.localEdit, true);
  assert.equal(rec.note.value, '完全相同的缓存文案');
  assert.equal(rec.hint.classList.contains('ans-fail'), true);
  assert.equal(ctx.draftAll('')[rec.id].note, '完全相同的缓存文案');
});

test('continuing to type while late_followup send is in flight is not wiped out by receipt', async () => {
  let resolvePost;
  const { ctx, makeRec, postCalls } = createHarness((url, init) => {
    if (String(url).startsWith('/_answers')) return jsonResp(200, { answers: {}, drafts: {} });
    return new Promise((resolve) => {
      resolvePost = () => resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ok: true,
          duplicate: false,
          late_followup: {
            handled: true,
            ok: true,
            status: 'submitted_followup',
            delivery_status: 'delivered',
            row_ack: '55',
          },
          answers: {},
          drafts: {},
        }),
      });
    });
  });

  const rec = makeRec('q-typing-1', '第一句补充');
  ctx.draftSet(rec);

  const sendPromise = ctx.ansSave(rec, true, 'send');
  // Wait a microtask tick for POST to start
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(postCalls.length, 1);

  // User keeps typing while request is in flight
  rec.note.value = '第一句补充，发出后我又继续打了一段新字';
  rec.lastNoteVal = rec.note.value;
  rec.localEdit = true;
  rec.localRev = (rec.localRev || 0) + 1;
  ctx.draftSet(rec);

  resolvePost();
  const res = await sendPromise;
  assert.equal(res, true);
  assert.equal(rec.lastSaveFailed, false);
  assert.equal(rec.note.value, '第一句补充，发出后我又继续打了一段新字');
  assert.equal(rec.localEdit, true);
  assert.equal(ctx.draftAll('')[rec.id].note, '第一句补充，发出后我又继续打了一段新字');
  assert.equal(rec.hint.classList.contains('ans-fail'), false);
  assert.match(rec.hint.textContent, /补充已送达/);
  assert.equal(rec.copied.textContent, '有未发新稿');

  // Even a subsequent repaint must NOT wipe out the new typing
  ctx.ansPaintCard(rec, false);
  assert.equal(rec.note.value, '第一句补充，发出后我又继续打了一段新字');
  assert.equal(rec.localEdit, true);
});

// 已收卡的单条回执必须按本次请求核对，不能使用上一版的已发送状态。
