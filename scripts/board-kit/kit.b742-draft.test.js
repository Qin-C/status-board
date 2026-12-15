'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const kitPath = process.env.KIT_TEST_SOURCE || path.resolve(__dirname, 'kit.js');
const kit = fs.readFileSync(kitPath, 'utf8');

function extractFn(src, name) {
  const re = new RegExp('\\n  function ' + name + '\\(.*?\\n  \\}\\n', 's');
  const m = src.match(re);
  assert.ok(m, 'missing function in kit.js: ' + name);
  return m[0];
}

function loadKitFns(context, names) {
  vm.createContext(context);
  for (const name of names) {
    vm.runInContext(extractFn(kit, name), context, { filename: 'kit.js' });
  }
  return context;
}

function makeClassList() {
  const set = new Set();
  return {
    add(...xs) { xs.forEach(x => set.add(x)); },
    remove(...xs) { xs.forEach(x => set.delete(x)); },
    contains(x) { return set.has(x); },
    toArray() { return Array.from(set); },
  };
}

function makeEl(tag = 'div', text = '') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    value: '',
    hidden: false,
    disabled: false,
    open: false,
    children: [],
    parentNode: null,
    classList: makeClassList(),
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    appendChild(child) {
      if (child.parentNode && child.parentNode.children) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode.children) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = el;
      const i = ref ? el.children.indexOf(ref) : -1;
      if (i >= 0) el.children.splice(i, 0, child);
      else el.children.push(child);
      return child;
    },
    remove() {
      if (el.parentNode && el.parentNode.children) {
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
      }
      el.parentNode = null;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click() {
      (listeners.get('click') || []).forEach(fn => fn());
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const matchOne = (node) => {
        if (sel === '.ans-draft-diff[data-conflict-panel]') {
          return node.classList.contains('ans-draft-diff') && node.hasAttribute('data-conflict-panel');
        }
        if (sel === '.ans-draft-diff:not([data-conflict-panel])') {
          return node.classList.contains('ans-draft-diff') && !node.hasAttribute('data-conflict-panel');
        }
        if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
        if (sel.startsWith('[') && sel.endsWith(']')) {
          const inner = sel.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq < 0) return node.hasAttribute(inner);
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^"|"$/g, '');
          return node.getAttribute(k) === v;
        }
        return false;
      };
      const walk = (n) => {
        for (const c of n.children || []) {
          if (matchOne(c)) out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    get nextSibling() {
      if (!el.parentNode) return null;
      const i = el.parentNode.children.indexOf(el);
      return i >= 0 ? el.parentNode.children[i + 1] || null : null;
    },
    get lastChild() {
      return el.children[el.children.length - 1] || null;
    },
    get allText() {
      return [el.textContent, ...(el.children || []).map(c => c.allText || c.textContent || '')].filter(Boolean).join('\n');
    },
  };
  return el;
}

function makeStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeBaseContext(overrides = {}) {
  const ls = makeStorage();
  const root = makeEl('div');
  const zy = makeEl('div');
  zy.setAttribute('id', 'zone-要你的');
  root.appendChild(zy);

  const ctx = {
    HTTP: true,
    ANS_PAGE: 'demo.html',
    DRAFT_KEY: 'status-board-ans-draft:demo.html',
    DRAFT_DAYS: 14,
    DRAFT_WATCH_PREFIX: 'status-board-ans-watch:',
    DRAFT_SETTLED_PREFIX: 'status-board-ans-settled:',
    ORPHAN_STATE: Object.create(null),
    ORPHAN_RECHECK_TM: null,
    ORPHAN_EVENTS_BOUND: false,
    DRAFT_LEFT: Object.create(null),
    ANS_FETCH_SEQ: Object.create(null),
    ANS_WRITE_EPOCH: Object.create(null),
    ANS_CHAIN: Promise.resolve(),
    ANS_CARDS: [],
    ANS_OWN: {},
    ANS_P: {},
    PROJ_IDS: {},
    ANS: {},
    ANS_LINK: {},
    ANS_PROP: {},
    ANS_PROP_PEND: {},
    ANS_JUST: null,
    ANS_FAB: { busy: false, hidden: true, textContent: '' },
    ANS_FAIL: '没存上',
    ANS_SUB_CHOICE_MS: 60e3,
    ANS_SUB_NOTE_MS: 600e3,
    localStorage: ls,
    navigator: { onLine: true },
    window: {
      addEventListener() {},
      sessionStorage: makeStorage(),
    },
    document: {
      hidden: false,
      activeElement: null,
      addEventListener() {},
      createElement(t) { return makeEl(t); },
      getElementById(id) { return id === 'zone-要你的' ? zy : null; },
      querySelector(sel) { return root.querySelector(sel); },
      querySelectorAll(sel) { return root.querySelectorAll(sel); },
    },
    ansEl(t, text) { return makeEl(t, text || ''); },
    ansWhen(ts) { return String(ts || '').slice(11, 16) || '13:00'; },
    ansNow(minMs) {
      const ms = Math.max(Date.now(), minMs || 0);
      return new Date(ms).toISOString();
    },
    ansIsAccept: () => false,
    ansPaintOpts() {},
    ansPaintCard(rec, keepInput) {
      const a = ctx.ANS[rec.id];
      if (!keepInput && !rec.localEdit && !rec.conflict) {
        rec.pick = a ? (a.choice || '') : undefined;
        rec.note.value = a ? (a.note || '') : '';
      }
    },
    ansHint(rec, text, fail) { rec.lastHint = text; rec.lastHintFail = !!fail; },
    ansRefresh() {},
    ansFab() {},
    ansPropFetch() {},
    ansPropPend: () => 0,
    ansSubmitState() {},
    clearTimeout() {},
    setTimeout() { return 1; },
    Date,
    Promise,
    Object,
    Array,
    Map,
    Set,
    JSON,
    Math,
    String,
    Number,
    Boolean,
    RegExp,
    encodeURIComponent,
    ...overrides,
  };
  ctx._root = root;
  ctx._zy = zy;
  ctx._ls = ls;
  return ctx;
}

function makeCard(id, q = '测试问题') {
  const cd = makeEl('article');
  cd.setAttribute('data-ack', id);
  const note = makeEl('textarea');
  cd.appendChild(note);
  const hint = makeEl('span');
  cd.appendChild(hint);
  return {
    id,
    q,
    cd,
    note,
    hint,
    opts: [{ title: '选项A' }, { title: '选项B' }],
    pick: undefined,
    localEdit: false,
    localRev: 0,
    sent: null,
    skip: null,
    tm: null,
    baseLoaded: false,
    baseTs: 0,
    baseSig: '',
    baseChoice: '',
    baseNote: '',
    baseCopied: false,
  };
}

test('b742-1: 启动刷新旧响应迟到不得清空已输入/已保存内容', async () => {
  let resolveSlowGet;
  const ctx = makeBaseContext({
    fetch(url) {
      if (String(url).startsWith('/_answers')) {
        return new Promise(r => { resolveSlowGet = r; });
      }
      return Promise.resolve({ ok: true, json: async () => ({ answers: {} }) });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansBumpWriteEpoch', 'ansFetchRemote', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansPaintConflict', 'ansMarkConflict', 'ansApplyRemoteMap',
  ]);
  const rec = makeCard('ask-1');
  ctx.ANS_CARDS.push(rec);

  // 启动 GET 在途
  let applied = false;
  const p = ctx.ansFetchRemote('demo.html', (res) => {
    if (res && res.stale) return;
    applied = true;
    ctx.ansApplyRemoteMap(res.j.answers);
  });

  // 在启动 GET 返回前，用户打字并触发本地写 epoch
  rec.pick = '选项A';
  rec.note.value = '刚写好的164字内容不能被启动旧响应清空';
  rec.localEdit = false;
  ctx.ANS['ask-1'] = { choice: '选项A', note: rec.note.value, ts: '2026-12-15T12:59:48+08:00' };
  ctx.ansBaseSync(rec, ctx.ANS['ask-1']);
  ctx.ansBumpWriteEpoch('demo.html');

  // 旧启动 GET 返回空映射
  resolveSlowGet({ ok: true, json: async () => ({ answers: {} }) });
  const res = await p;

  assert.equal(res.stale, true, '写操作后到达的旧 GET 必须标为 stale');
  assert.equal(applied, false, 'stale 响应不得覆盖当前状态');
  assert.equal(rec.note.value, '刚写好的164字内容不能被启动旧响应清空');
  assert.equal(rec.pick, '选项A');
});

test('b742-2: 旧页覆盖拦截且真冲突双版可见，提供显式选择按钮', async () => {
  const posts = [];
  const serverAns = {
    'ask-conflict': {
      choice: '选项B',
      note: '服务器最新版本：同事在另一页刚确认的方案',
      ts: '2026-12-15T13:05:00+08:00',
      sub: '2026-12-15T13:05:00+08:00',
    },
  };
  const ctx = makeBaseContext({
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, json: async () => ({ answers: serverAns }) });
      }
      posts.push(JSON.parse(opts.body));
      const body = JSON.parse(opts.body);
      const next = { ...serverAns, [body.id]: { choice: body.choice, note: body.note, ts: body.ts, keep: body.keep } };
      return Promise.resolve({ ok: true, json: async () => ({ answers: next }) });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansMountInFlow', 'ansPaintConflict', 'ansMarkConflict', 'ansApplyRemoteMap', 'ansSave',
  ]);
  const rec = makeCard('ask-conflict');
  ctx.ANS_CARDS.push(rec);
  ctx.ansBaseSync(rec, { choice: '选项A', note: '旧基准内容', ts: '2026-12-15T12:50:00+08:00' });

  // 旧页在后台切走(hidden=true)时修改并尝试自动保存 -> 不得静默覆盖服务器新版
  ctx.document.hidden = true;
  rec.pick = '选项A';
  rec.note.value = '旧页本地编辑内容：需要人工核对';
  rec.localEdit = true;

  const r1 = await ctx.ansSave(rec, false);
  assert.equal(r1, 'conflict', '旧页保存遇到服务器新版必须拦截为 conflict');
  assert.equal(posts.length, 0, '冲突时绝不静默 POST 覆盖服务器');

  const panel = rec.cd.querySelector('.ans-draft-diff[data-conflict-panel]');
  assert.ok(panel, '真冲突必须渲染双版可见面板');
  const localBlock = panel.querySelector('[data-conflict-local="1"]');
  const serverBlock = panel.querySelector('[data-conflict-server="1"]');
  assert.ok(localBlock && localBlock.textContent.includes('旧页本地编辑内容：需要人工核对'), '必须完整展示本地版本');
  assert.ok(serverBlock && serverBlock.textContent.includes('服务器最新版本：同事在另一页刚确认的方案'), '必须完整展示服务器版本');
  const storedDraft = JSON.parse(ctx._ls.getItem('status-board-ans-draft:demo.html'));
  assert.equal(storedDraft['ask-conflict'].note, '旧页本地编辑内容：需要人工核对', '冲突时本地草稿必须留在 localStorage');

  // 显式点击「采用服务器这版」
  const useSrvBtn = panel.querySelector('[data-conflict-use-server="1"]');
  assert.ok(useSrvBtn);
  useSrvBtn.click();
  assert.equal(rec.note.value, '服务器最新版本：同事在另一页刚确认的方案');
  assert.equal(rec.pick, '选项B');
  assert.equal(rec.conflict, null);
  assert.equal(rec.cd.querySelector('.ans-draft-diff[data-conflict-panel]'), null);
});

test('b742-3: 同版已收不复投（ansSave 与 ansSubmitAll 均不重复 POST）', async () => {
  const posts = [];
  const receivedAns = {
    choice: '选项A',
    note: '164字已定稿并已被收卡',
    ts: '2026-12-15T12:59:48+08:00',
    sub: '2026-12-15T12:59:48+08:00',
    copied: '2026-12-15T13:00:12+08:00',
  };
  const ctx = makeBaseContext({
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, json: async () => ({ answers: { 'ask-same': receivedAns } }) });
      }
      posts.push(JSON.parse(opts.body));
      return Promise.resolve({ ok: true, json: async () => ({ answers: { 'ask-same': receivedAns } }) });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt', 'projSubmitPages',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansMountInFlow', 'ansPaintConflict', 'ansMarkConflict', 'ansUnsub', 'ansSave', 'ansSubmitAll',
  ]);
  const rec = makeCard('ask-same');
  rec.pick = '选项A';
  rec.note.value = '164字已定稿并已被收卡';
  ctx.ANS_CARDS.push(rec);
  ctx.ANS['ask-same'] = receivedAns;

  const rSave = await ctx.ansSave(rec, true);
  assert.equal(rSave, true);
  assert.equal(posts.length, 0, '同版已收时 ansSave 不得复投 POST');
  assert.match(rec.lastHint, /不重复提交/);

  await ctx.ansSubmitAll();
  assert.equal(posts.length, 0, '同版已收时 ansSubmitAll 不得复投 submit');
});

test('b742-4: 断网保存草稿不丢且未明确提交不自动执行', async () => {
  const posts = [];
  const ctx = makeBaseContext({
    navigator: { onLine: false },
    fetch(url, opts) {
      posts.push({ url, body: opts && opts.body });
      return Promise.reject(new Error('offline'));
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansPaintConflict', 'ansMarkConflict', 'ansSave',
  ]);
  const rec = makeCard('ask-off');
  rec.pick = '选项A';
  rec.note.value = '断网时写下的关键草稿绝对不能丢';
  rec.localEdit = true;
  ctx.ANS_CARDS.push(rec);

  const ok = await ctx.ansSave(rec, true);
  assert.equal(ok, false);
  assert.equal(posts.length, 0);
  assert.equal(rec.note.value, '断网时写下的关键草稿绝对不能丢');
  assert.equal(rec.localEdit, true);
  const savedDraft = JSON.parse(ctx._ls.getItem('status-board-ans-draft:demo.html'));
  assert.equal(savedDraft['ask-off'].note, '断网时写下的关键草稿绝对不能丢');
  assert.equal(savedDraft['ask-off'].choice, '选项A');

  // 重载恢复草稿（draftNeedsClick=true）后，非显式自动保存不得自动执行
  ctx.navigator.onLine = true;
  rec.draftNeedsClick = true;
  const autoRes = ctx.ansSave(rec, false);
  assert.equal(autoRes, undefined, '未明确点击时恢复草稿不得自动执行保存/提交');
  assert.equal(posts.length, 0);
});

test('b742-5: 同卡提交与自动保存竞态 + 提交途中语音尾句迟到不自动提交新版', async () => {
  const posts = [];
  let releaseFirstSave;
  const ctx = makeBaseContext({
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, json: async () => ({ answers: {} }) });
      }
      const body = JSON.parse(opts.body);
      posts.push(body);
      if (body.id === 'ask-race' && posts.length === 1) {
        return new Promise(resolve => {
          releaseFirstSave = () => resolve({
            ok: true,
            json: async () => ({ answers: { 'ask-race': { choice: body.choice, note: body.note, ts: body.ts } } }),
          });
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ answers: { 'ask-race': { choice: '选项A', note: body.note || '164字定稿', ts: '2026-12-15T12:59:48+08:00', sub: '2026-12-15T12:59:48+08:00' } } }),
      });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt', 'projSubmitPages',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansMountInFlow', 'ansPaintConflict', 'ansMarkConflict', 'ansUnsub', 'ansSave', 'ansSubmitAll',
  ]);
  const rec = makeCard('ask-race');
  rec.pick = '选项A';
  rec.note.value = '164字定稿';
  rec.localEdit = true;
  rec.localRev = 1;
  rec.queued = true;
  ctx.ANS_CARDS.push(rec);

  // 点击「交给这条线」开始提交已入批的旧版
  const submitPromise = ctx.ansSubmitAll();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  // 提交进行中，语音尾句迟到（230字）且尝试触发自动保存
  rec.note.value = '164字定稿' + '，语音尾句迟到补充的66字内容';
  rec.localEdit = true;
  rec.localRev = 2;
  ctx.draftSet(rec);
  const autoSaveDuringSubmit = ctx.ansSave(rec, false); // 非显式自动保存必须避让 rec.submitting

  releaseFirstSave();
  await Promise.all([submitPromise, autoSaveDuringSubmit]);

  assert.equal(posts.length, 1, '提交途中语音尾句迟到时不得再自动发送 submit 覆盖或误交新版');
  assert.equal(posts[0].intent, 'send', '显式提交仅发送点击前已入批的旧版');
  assert.equal(posts[0].note, '164字定稿', '未自动把迟到新版标为 sub 或送出');
  assert.equal(rec.note.value, '164字定稿，语音尾句迟到补充的66字内容', '迟到尾句完整保留在框内');
  assert.equal(rec.localEdit, true, '迟到尾句保持未交编辑态');
  assert.equal(rec.queued, false, '提交途中改动后自动退出批次，不自动补交');
  const draftNow = JSON.parse(ctx._ls.getItem('status-board-ans-draft:demo.html'));
  assert.equal(draftNow['ask-race'].note, '164字定稿，语音尾句迟到补充的66字内容');
});

test('b742-6: orphan_check submitted_followup 显示已交补充不要求重复操作、不误判普通不同稿、原题下显式保存并发送', async () => {
  const sendPosts = [];
  const ctx = makeBaseContext({
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, json: async () => ({ answers: {} }) });
      }
      const body = JSON.parse(opts.body);
      if (body.orphan_check) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            orphan_support: true,
            items: [
              {
                id: 'ask-fu',
                status: 'submitted_followup',
                row_ack: 'row-b742',
                progress: 'received',
                q: '原卡已收后新增补充的题',
              },
              {
                id: 'ask-diff',
                status: 'different_after_collect',
                q: '普通不同稿的题',
                owner_line: '运维线',
                context: '本地与已收版本不同',
              },
            ],
            server_unpicked: [],
          }),
        });
      }
      if (body.intent === 'send') {
        sendPosts.push(body);
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            answers: { [body.id]: { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub } },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts', 'draftExtractOpts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut',
    'draftWatchDrop', 'draftSettledUpsert', 'orphanEnsureState', 'orphanBindAutoRecheck',
    'orphanScheduleRecheck', 'orphanCollectOffboard', 'orphanRunCheck',
    'offboardSrvAnswer', 'offboardIsConfirmedSame', 'offboardSendDraft', 'ansSubbed',
    'settledProgressText', 'paintSettledDrafts', 'orphanRenderAll', 'ansOrphans',
  ]);

  ctx._ls.setItem('status-board-ans-draft:demo.html', JSON.stringify({
    'ask-fu': { choice: '选项A', note: '230字定稿补充内容', q: '原卡已收后新增补充的题', t: Date.now() },
    'ask-diff': { choice: '选项A', note: '本地普通不同稿尚未提交', q: '普通不同稿的题', t: Date.now() },
  }));
  ctx.DRAFT_LEFT['demo.html'] = [
    { id: 'ask-fu', page: 'demo.html', d: { choice: '选项A', note: '230字定稿补充内容', q: '原卡已收后新增补充的题', t: Date.now() } },
    { id: 'ask-diff', page: 'demo.html', d: { choice: '选项A', note: '本地普通不同稿尚未提交', q: '普通不同稿的题', t: Date.now() } },
  ];

  await ctx.orphanRunCheck('demo.html');

  // 1) submitted_followup 进入已核对区，显示已交补充、row_ack、progress、q，不要求重复操作（且已取消旧补交入口）
  const settledFold = ctx._root.querySelector('.ans-settled-fold');
  assert.ok(settledFold, '应渲染已核对区');
  assert.match(settledFold.allText, /已交补充 1 条/);
  assert.match(settledFold.allText, /原卡已收后新增补充的题/);
  assert.match(settledFold.allText, /row-b742/);
  assert.match(settledFold.allText, /已接手·处理中/);
  assert.match(settledFold.allText, /已交补充，无需重复操作/);
  assert.equal(settledFold.querySelector('[data-followup-recover="1"]'), null, '已取消旧补交入口');

  // 2) 普通不同稿留在原题中性草稿区 [data-offboard-drafts]（无旧大黄框 .ans-orphans），绝不误称为已交/已交补充，且有显式保存并发送按钮
  assert.equal(ctx._root.querySelector('.ans-orphans'), null, '已取消旧大黄框补交区');
  const orphanBox = ctx._root.querySelector('[data-offboard-drafts]');
  assert.ok(orphanBox, '普通不同稿必须保留在原题中性草稿区');
  const orphanRows = orphanBox.querySelectorAll('.ans-orphan');
  assert.equal(orphanRows.length, 1, 'submitted_followup 不得算作未发草稿');
  assert.match(orphanBox.allText, /普通不同稿的题/);
  assert.match(orphanBox.allText, /与已收版本不同（保留本地版）/);
  assert.doesNotMatch(orphanBox.allText, /已交补充/);
  const sendBtn = orphanBox.querySelector('[data-offboard-send="1"]');
  assert.ok(sendBtn, '普通不同稿保留原题下显式保存并发送入口');
  assert.equal(sendPosts.length, 0, '未点击保存并发送前不得自动发送');

  // 3) 显式点击「保存并发送」才走 intent=send 发给原行
  sendBtn.click();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(sendPosts.length, 1);
  assert.equal(sendPosts[0].id, 'ask-diff');
  assert.equal(sendPosts[0].intent, 'send');
  assert.equal(sendPosts[0].explicit_submit, true);
});

test('b742-7: GET /_answers 失败按同卡 watch 无损恢复并标待核不误交；GET 成功为空不复活撤回', async () => {
  const posts = [];
  const ctx = makeBaseContext({
    fetch(url, opts) {
      posts.push({ url, body: opts && opts.body });
      return Promise.reject(new Error('network_fail'));
    },
    ansEff(rec) { return { a: ctx.ANS[rec.id] || null }; },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'draftCardContext', 'draftMarkSaved', 'draftWatchDrop', 'paintOnBoardDraftDiff',
    'orphanEnsureState', 'orphanBindAutoRecheck', 'orphanScheduleRecheck', 'orphanCollectOffboard', 'orphanRunCheck',
    'orphanRenderAll', 'ansOrphans', 'paintSettledDrafts', 'settledProgressText',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansPaintConflict', 'ansMarkConflict', 'ansApplyRemoteMap',
    'ansSave', 'ansDraftRestore',
  ]);
  const rec = makeCard('ask-watch');
  ctx.ANS_CARDS.push(rec);

  // 1) 模拟已成功记下并清掉 draft，仅 watch 保留最后保存版本
  ctx.draftMarkSaved(rec, '选项A', '第一句输入中，语音补充的尾句。', [], '2026-12-15T13:20:00+08:00');
  assert.equal(ctx._ls.getItem('status-board-ans-draft:demo.html'), null);

  // 2) 刷新时 GET /_answers 失败 -> fetchFailed=true，从 watch 无损恢复且标待核不自动交
  ctx.ansDraftRestore('demo.html', true);
  assert.equal(rec.note.value, '第一句输入中，语音补充的尾句。');
  assert.equal(rec.pick, '选项A');
  assert.equal(rec.localEdit, true);
  assert.equal(rec.draftNeedsClick, true);
  assert.equal(rec.watchRestored, true);
  assert.match(rec.lastHint, /待核对/);

  // 恢复后非显式自动保存必须拦截（不得自动提交）
  const autoSaveRes = ctx.ansSave(rec, false);
  assert.equal(autoSaveRes, undefined);
  assert.equal(posts.length, 0);

  // 3) 模拟服务器恢复且返回空（该卡已在别处撤回） -> watchRestored 且未编辑时自动清空，不复活撤回
  ctx.ansApplyRemoteMap({});
  assert.equal(rec.note.value, '');
  assert.equal(rec.localEdit, false);
  assert.equal(rec.watchRestored, false);
  assert.equal(ctx._ls.getItem('status-board-ans-watch:demo.html'), null, 'GET 成功为空后清理该卡过期 watch');

  // 4) 再次 GET 失败也不会复活已撤回内容
  ctx.ansDraftRestore('demo.html', true);
  assert.equal(rec.note.value, '');
});

test('b742-8: 同服务器基准断网追加尾句刷新直接恢复新版；异基准真冲突走双版对比不静默覆盖', () => {
  const ctx = makeBaseContext({
    fetch() { return Promise.resolve({ ok: true, json: async () => ({ ok: true, items: [], server_unpicked: [] }) }); },
    ansEff(rec) { return { a: ctx.ANS[rec.id] || null }; },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'ansMountInFlow', 'paintOnBoardDraftDiff', 'orphanEnsureState', 'orphanBindAutoRecheck', 'orphanScheduleRecheck',
    'orphanCollectOffboard', 'orphanRunCheck', 'orphanRenderAll', 'ansOrphans', 'paintSettledDrafts', 'settledProgressText',
    'ansSig', 'ansStampMs', 'ansSubbed', 'ansBaseSync', 'ansDraftRestore',
  ]);
  const rec = makeCard('ask-newer');
  ctx.ANS_CARDS.push(rec);

  // 先同步服务器版本 T1
  const srvV1 = { choice: '', note: '第一句输入中，语音补充的尾句。', ts: '2026-12-15T13:20:00+08:00' };
  ctx.ANS['ask-newer'] = srvV1;
  ctx.ansBaseSync(rec, srvV1);

  // 断网追加尾句 -> draftSet 记下 baseSig / baseTs
  rec.note.value = '第一句输入中，语音补充的尾句。后来追加的尾句。';
  ctx.draftSet(rec);

  // 场景 A：刷新后服务器仍是 srvV1 -> 属于同基准更新稿，直接回填输入框且标 draftNeedsClick
  rec.localEdit = false;
  rec.note.value = srvV1.note;
  ctx.ansDraftRestore('demo.html');
  assert.equal(rec.note.value, '第一句输入中，语音补充的尾句。后来追加的尾句。');
  assert.equal(rec.draftNeedsClick, true);

  // 场景 B：刷新后服务器已被另一页改为 srvV2 -> baseSig 不匹配，不覆盖输入框，展示双版对比条
  const srvV2 = { choice: '', note: '另一页改写的新服务器版本', ts: '2026-12-15T13:25:00+08:00' };
  ctx.ANS['ask-newer'] = srvV2;
  ctx.ansBaseSync(rec, srvV2);
  rec.localEdit = false;
  rec.note.value = srvV2.note;
  ctx.ansDraftRestore('demo.html');
  assert.equal(rec.note.value, '另一页改写的新服务器版本', '异基准冲突不得静默覆盖输入框');
  const diffBar = rec.cd.querySelector('[data-draft-diff="1"]');
  assert.ok(diffBar, '异基准冲突必须显示双版对比条');
  assert.match(diffBar.allText, /后来追加的尾句/);
  assert.match(diffBar.allText, /另一页改写的新服务器版本/);
});

test('b742-9: ansSave 自动保存不带 explicit_submit（不可当授权）、明确点击带 explicit_submit:true 与 base_ts，且区分单数 late_followup 确认与历史 late_followups', async () => {
  const posts = [];
  let mode = 'normal';
  const ctx = makeBaseContext({
    ansIsAccept: () => true,
    ansAcceptHint: () => '验收已交',
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        if (mode === 'copied_fu' || mode === 'copied_hist_only') {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              answers: { 'ask-acc': { choice: '通过', note: '原164字定稿', ts: '2026-12-15T12:59:48+08:00', sub: '2026-12-15T12:59:48+08:00', copied: '2026-12-15T13:00:12+08:00' } },
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ answers: {} }) });
      }
      const body = JSON.parse(opts.body);
      posts.push(body);
      if (mode === 'copied_hist_only') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            answers: { 'ask-acc': { choice: '通过', note: '原164字定稿', ts: '2026-12-15T12:59:48+08:00', sub: '2026-12-15T12:59:48+08:00', copied: '2026-12-15T13:00:12+08:00' } },
            late_followups: { 'ask-acc': [{ note: '历史旧补充', ts: '2026-12-15T13:01:00+08:00' }] },
          }),
        });
      }
      if (mode === 'copied_fu') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            answers: { 'ask-acc': { choice: '通过', note: '原164字定稿', ts: '2026-12-15T12:59:48+08:00', sub: '2026-12-15T12:59:48+08:00', copied: '2026-12-15T13:00:12+08:00' } },
            late_followup: {
              ok: true,
              handled: true,
              status: 'submitted_followup',
              delivery_status: 'delivered',
              note: body.note,
              ts: body.ts,
            },
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          answers: { [body.id]: { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub } },
        }),
      });
    },
  });
  loadKitFns(ctx, [
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
    'draftCardContext', 'draftMarkSaved', 'paintOnBoardDraftDiff',
    'ansAdoptLateFollowups', 'ansGetLateFollowup', 'ansAdoptSingleLateFollowup', 'ansLateFollowupReceipt',
    'ansBumpWriteEpoch', 'ansPost', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansAdopt',
    'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansMountInFlow', 'ansPaintConflict', 'ansMarkConflict', 'ansSave',
  ]);
  ctx.ANS_LATE_FOLLOWUPS = Object.create(null);
  const rec = makeCard('ask-acc');
  ctx.ANS_CARDS.push(rec);
  ctx.ansBaseSync(rec, null);

  // 1) 自动保存（explicit=false）：仅 intent='draft'，绝不带 explicit_submit 或 sub，且传 base_ts: ''
  rec.pick = '不通过';
  rec.note.value = '自动保存的草稿意见';
  rec.localEdit = true;
  const rAuto = await ctx.ansSave(rec, false);
  assert.equal(rAuto, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].intent, 'draft', '自动保存只能走 draft 意图');
  assert.equal(posts[0].explicit_submit, undefined, '自动保存不可带 explicit_submit');
  assert.equal(posts[0].sub, undefined, '自动保存不可带 sub');
  assert.equal(posts[0].base_ts, '', '无旧基准时应传空字符串 base_ts');

  // 2) 明确点击发送（explicit=true, mode='send'）：带 intent='send'、explicit_submit: true，且承接草稿 draft_ts（草稿未污染正式 base_ts）
  rec.note.value = '明确点击提交的意见';
  rec.localEdit = true;
  const rExp = await ctx.ansSave(rec, true, 'send');
  assert.equal(rExp, true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].intent, 'send', '明确点击提交必须带 intent: send');
  assert.equal(posts[1].explicit_submit, true, '明确点击提交必须带 explicit_submit: true');
  assert.ok(posts[1].draft_ts && posts[1].draft_ts.length > 0, '从草稿转正式发送应带 draft_ts');
  assert.equal(posts[1].base_ts, '', '草稿保存不得污染正式 base_ts');

  // 3a) 原卡已收后后端仅返回历史 late_followups（无同次单数 late_followup 回执）：不能当本次送达，且框内补充与草稿内容保留
  mode = 'copied_hist_only';
  const copiedSrv = { choice: '通过', note: '原164字定稿', ts: '2026-12-15T12:59:48+08:00', sub: '2026-12-15T12:59:48+08:00', copied: '2026-12-15T13:00:12+08:00' };
  ctx.ANS['ask-acc'] = copiedSrv;
  ctx.ansBaseSync(rec, copiedSrv);
  rec.pick = '通过';
  rec.note.value = '原164字定稿，追加补充文字';
  rec.localEdit = true;
  const rHist = await ctx.ansSave(rec, true, 'send');
  assert.equal(rHist, false, '仅有历史 late_followups 时不能当成本次送达成功');
  assert.equal(posts[2].base_ts, '2026-12-15T12:59:48+08:00', '已有正式基准时应传 base_ts');
  assert.equal(rec.note.value, '原164字定稿，追加补充文字', '未确认送达时补充文字必须完整保留');
  assert.equal(rec.localEdit, true, '未确认送达时应保持未交编辑态');
  assert.equal(rec.lastSaveFailed, true, '未确认送达时应标记发送失败待重试');
  const histDraft = JSON.parse(ctx._ls.getItem('status-board-ans-draft:demo.html'));
  assert.equal(histDraft['ask-acc'].note, '原164字定稿，追加补充文字', '未确认送达时本地草稿必须保留');

  // 3b) 原卡已收后后端返回真实同一次单数 late_followup 回执：确认可成功，不回盖框内补充文字
  mode = 'copied_fu';
  const rFu = await ctx.ansSave(rec, true, 'send');
  assert.equal(rFu, true, '后端返回同一次单数 late_followup 回执时应确认送达成功');
  assert.equal(posts[3].base_ts, '2026-12-15T12:59:48+08:00', '已有正式基准时应传 base_ts');
  assert.equal(rec.note.value, '原164字定稿，追加补充文字', '补充文字不得被原164字回盖');
  assert.match(rec.lastHint, /补充已送达/);
  const adoptedFu = ctx.ansGetLateFollowup('ask-acc');
  assert.equal(adoptedFu && adoptedFu.note, '原164字定稿，追加补充文字');
  assert.equal(adoptedFu && adoptedFu.delivery_status, 'delivered');
});
