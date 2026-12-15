const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const KIT_SRC = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');

function extractFn(src, name) {
  const re = new RegExp(`function ${name}\\s*\\(`);
  const m = re.exec(src);
  assert.ok(m, `missing function in kit.js: ${name}`);
  let i = src.indexOf('{', m.index);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  throw new Error(`unterminated function: ${name}`);
}

function makeEnv(extra = {}) {
  const store = new Map();
  const ctx = {
    console,
    Date,
    Math,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    HTTP: true,
    ANS_PAGE: 'local.html',
    ANS: {},
    ANS_OWN: {},
    ANS_P: {},
    ANS_DRAFTS: {},
    ANS_DRAFTS_OWN: {},
    ANS_DRAFTS_P: {},
    PROJ_IDS: {},
    ANS_CARDS: [],
    ANS_CHAIN: Promise.resolve(),
    ANS_LAST_RESP: {},
    ANS_FETCH_SEQ: Object.create(null),
    ANS_WRITE_EPOCH: Object.create(null),
    ANS_LATE_FOLLOWUPS: Object.create(null),
    ANS_SESSION_SENT: Object.create(null),
    ANS_JUST: null,
    ANS_FAIL: '保存失败',
    DRAFT_KEY: 'status-board-ans-draft:local.html',
    DRAFT_DAYS: 14,
    DRAFT_WATCH_PREFIX: 'status-board-ans-watch:',
    DRAFT_SETTLED_PREFIX: 'status-board-ans-settled:',
    document: { activeElement: null },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    ansHint: () => {},
    ansRefresh: () => {},
    ansPaintCard: () => {},
    ansPaintOpts: () => {},
    ansPaintButtons: () => {},
    ansPaintConflict: () => {},
    paintOnBoardDraftDiff: () => {},
    ansWhen: (ts) => String(ts || ''),
    ansSaysSend: () => false,
    ansEff: (rec) => ({ a: ctx.ANS[rec.id] || null, via: '' }),
    ...extra,
  };
  vm.createContext(ctx);
  const fns = [
    'ansNow', 'ansSig', 'ansStampMs', 'ansSubbed', 'ansBumpWriteEpoch',
    'ansAdopt', 'ansAdoptDrafts', 'ansAdoptLateFollowups', 'ansGetLateFollowup',
    'ansPost', 'ansBaseSync', 'ansIsRemoteConflict',
    'ansRecordOwnDraft', 'ansSyncDraftTs', 'ansIsOwnDraft', 'ansIsDraftConflict',
    'ansConflictMsg', 'ansMarkConflict', 'ansApplyRemoteMap', 'ansSave',
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey',
    'draftReadJsonMap', 'draftWriteJsonMap', 'draftNormText', 'draftExtractAtts',
    'draftNormExc', 'draftVersionsMatch', 'draftNormalizeEntry', 'draftAll', 'draftPut', 'draftSet', 'draftDrop',
  ];
  for (const name of fns) {
    vm.runInContext(extractFn(KIT_SRC, name), ctx, { filename: `kit.js:${name}` });
  }
  return { ctx, store };
}

function makeRec(id = 'ask-1') {
  return {
    id,
    q: '测试问题',
    page: '',
    cd: { getAttribute: () => '', querySelector: () => null },
    opts: [{ title: '通过' }, { title: '不通过' }],
    pick: '通过',
    note: { value: '' },
    localEdit: false,
    localRev: 0,
    draftGen: 0,
    draftTsRaw: '',
    baseLoaded: true,
    baseTs: 0,
    baseTsRaw: '',
    baseChoice: '',
    baseNote: '',
    baseSig: '',
    conflict: null,
  };
}

test('unit-1: 单页连续输入途中 Save#1 晚回包仍同步 draftTsRaw，后续 Save#2 不发旧 draft_ts 且不误报', async () => {
  const posts = [];
  let serverDraft = null;
  let releaseFirstPost;
  const firstPostStarted = new Promise((r) => { releaseFirstPost = r; });
  let resolveFirstFetch;
  const { ctx } = makeEnv({
    fetch(url, opts) {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, json: async () => ({ answers: {}, drafts: serverDraft ? { 'ask-1': serverDraft } : {} }) });
      }
      const body = JSON.parse(opts.body);
      posts.push(body);
      if (posts.length === 1) {
        releaseFirstPost();
        return new Promise((res) => {
          resolveFirstFetch = () => {
            serverDraft = { choice: body.choice, note: body.note, ts: body.ts };
            res({ ok: true, json: async () => ({ ok: true, answers: {}, drafts: { 'ask-1': serverDraft } }) });
          };
        });
      }
      if (serverDraft && body.draft_ts !== serverDraft.ts) {
        return Promise.resolve({
          ok: false,
          status: 409,
          json: async () => ({ ok: false, conflict: true, current: serverDraft, answers: {}, drafts: { 'ask-1': serverDraft } }),
        });
      }
      serverDraft = { choice: body.choice, note: body.note, ts: body.ts };
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, answers: {}, drafts: { 'ask-1': serverDraft } }) });
    },
  });

  const rec = makeRec('ask-1');
  ctx.ANS_CARDS.push(rec);

  // Save #1 starts with first segment
  rec.note.value = '第一句';
  rec.localEdit = true;
  rec.localRev = 1;
  const p1 = ctx.ansSave(rec, false, 'draft');
  await firstPostStarted;

  // User keeps typing while Save #1 is in flight
  rec.note.value = '第一句第二句';
  rec.localRev = 2;
  resolveFirstFetch();
  await p1;

  assert.equal(rec.draftTsRaw, posts[0].ts, 'Save#1 虽因 localRev 变化提前返回，但必须同步 draftTsRaw');
  assert.equal(rec.note.value, '第一句第二句', '不得覆盖正在输入的内容');
  assert.equal(rec.conflict, null, '不得误报冲突');

  // Save #2 runs with updated draft_ts
  const r2 = await ctx.ansSave(rec, false, 'draft');
  assert.equal(r2, true);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].draft_ts, posts[0].ts, 'Save#2 必须携带 Save#1 的 draft_ts');
  assert.equal(rec.conflict, null);
});

test('unit-2: 轮询返回自身保存回显（含服务端改写时间戳）或更旧草稿不误报、不覆盖', () => {
  const { ctx } = makeEnv();
  const rec = makeRec('ask-1');
  ctx.ANS_CARDS.push(rec);

  const t1 = '2026-12-15T15:19:01+08:00';
  const t2 = '2026-12-15T15:19:05+08:00';
  const tSrvRewritten = '2026-12-15T15:19:02+08:00';
  ctx.ansRecordOwnDraft(rec, t1, ctx.ansSig('通过', '第一段'));
  ctx.ansRecordOwnDraft(rec, t2, ctx.ansSig('通过', '第一段第二段'));
  ctx.ansSyncDraftTs(rec, t2);
  ctx.ANS_DRAFTS['ask-1'] = { choice: '通过', note: '第一段第二段', ts: t2 };
  rec.note.value = '第一段第二段第三段';
  rec.localEdit = true;

  // 1) Stale poll returning T1
  ctx.ansApplyRemoteMap({}, '', { 'ask-1': { choice: '通过', note: '第一段', ts: t1 } });
  assert.equal(rec.conflict, null, '旧草稿轮询不应误报冲突');
  assert.equal(ctx.ANS_DRAFTS['ask-1'].ts, t2, 'ANS_DRAFTS 不得被旧轮询倒退');
  assert.equal(rec.note.value, '第一段第二段第三段');

  // 2) Server-rewritten timestamp echoing our own draft text
  ctx.ansApplyRemoteMap({}, '', { 'ask-1': { choice: '通过', note: '第一段', ts: tSrvRewritten } });
  assert.equal(rec.conflict, null, '自身保存内容回显（即使服务端改写 ts）不应误报冲突');
});

test('unit-3: 真正双页草稿冲突（非本页写入且内容不同）准确标冲突并保留本地内容', () => {
  const { ctx } = makeEnv();
  const rec = makeRec('ask-1');
  ctx.ANS_CARDS.push(rec);

  const tA = '2026-12-15T15:19:01+08:00';
  const tB = '2026-12-15T15:19:09+08:00';
  ctx.ansRecordOwnDraft(rec, tA, ctx.ansSig('通过', 'A页第一版'));
  ctx.ansSyncDraftTs(rec, tA);
  rec.note.value = 'A页第二版';
  rec.localEdit = true;

  ctx.ansApplyRemoteMap({}, '', { 'ask-1': { choice: '通过', note: 'B页另存的草稿', ts: tB } });
  assert.ok(rec.conflict, '真正双页不同草稿必须标冲突');
  assert.equal(rec.conflict.srv.note, 'B页另存的草稿');
  assert.equal(rec.note.value, 'A页第二版', '本地版本不得被覆盖');
});
