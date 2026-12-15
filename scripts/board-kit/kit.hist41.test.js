'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const kitPath = process.env.KIT_TEST_SOURCE || path.join(__dirname, 'kit.js');
const cssPath = path.join(path.dirname(kitPath), 'kit.css');
const serverPath = process.env.BOARDS_SERVER_SOURCE || path.resolve(path.dirname(kitPath), '..', 'boards-server.py');
const kitSource = fs.readFileSync(kitPath, 'utf8');
const cssSource = fs.readFileSync(cssPath, 'utf8');

function loadPlaywright() {
  const candidates = [
    process.env.KIT_TEST_PLAYWRIGHT,
    'playwright',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch (err) {
      if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
    }
  }
  return null;
}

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

function makeFakeCard(attrs = {}, links = []) {
  return {
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    querySelectorAll(sel) {
      if (sel === 'a[href^="#row-"]') {
        return links.map((href) => ({ getAttribute: () => href }));
      }
      return [];
    },
  };
}

test('unit: 明确同板关联、跨板拦截、草稿过滤与无证据不猜接手', () => {
  const ctx = {
    ANS_PAGE: 'board-a.html',
    ANS_OWN: {
      'ask-same1': { choice: '方案A', note: '第一版正式说明', ts: '2026-12-16T01:10:00+08:00', sub: '2026-12-16T01:10:00+08:00' },
      'ask-draft-only': { choice: '方案A', note: '只是草稿无sub', ts: '2026-12-16T01:12:00+08:00' },
    },
    ANS_P: {
      'board-b.html': {
        'ask-same-id': { choice: '跨板选择', note: '绝不能串到board-a', ts: '2026-12-16T01:15:00+08:00', sub: '2026-12-16T01:15:00+08:00' },
      },
    },
    ANS_DRAFTS: {},
    ANS_PRIOR_OWN: {
      'ask-settled': {
        choice: '通过',
        note: '原卡已结案回复原文',
        ts: '2026-12-15T20:00:00+08:00',
        sub: '2026-12-15T20:00:00+08:00',
        handoff: 'settled',
        handoff_at: '2026-12-15T20:05:00+08:00',
      },
      'ask-unknown': {
        choice: '继续查',
        note: '仅有消费流水无接手证据',
        ts: '2026-12-15T21:00:00+08:00',
        sub: '2026-12-15T21:00:00+08:00',
        handoff: 'unknown',
        handoff_at: '',
      },
    },
    ANS_PRIOR_P: {},
    ANS_REPL_OWN: { 'ask-followup-repl': 'ask-unknown' },
    ANS_REPL_P: {},
    fmtMD: (ms) => {
      const d = new Date(ms);
      return `${d.getMonth() + 1}-${d.getDate()}`;
    },
    ansIsExactSent: (rec) => !!rec._exact,
    document: { querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  for (const fn of [
    'ansFlat',
    'ansWhen',
    'ansSubbed',
    'ansSentStage',
    'ansNormPageName',
    'ansParseWorkSource',
    'ansResolveOriginCardId',
    'ansIsOfficialReplyRec',
    'ansFormatReplyText',
    'ansHandoffMeta',
    'ansResolvePriorReply',
  ]) {
    vm.runInContext(extractFunction(kitSource, fn), ctx);
  }

  // 1. 同卡已发且输入框内容一致 → 不重复堆长文
  const sameExact = ctx.ansResolvePriorReply({ id: 'ask-same1', cd: makeFakeCard(), _exact: true });
  assert.equal(sameExact, null);

  // 2. 同卡已发且有新草稿（不再 exact）→ 带出上次正式回复与未接手状态
  const sameWithDraft = ctx.ansResolvePriorReply({ id: 'ask-same1', cd: makeFakeCard(), _exact: false });
  assert.ok(sameWithDraft);
  assert.equal(sameWithDraft.kind, 'same');
  assert.equal(sameWithDraft.handoff.state, 'unclaimed');
  assert.match(sameWithDraft.full, /第一版正式说明/);

  // 3. 明确同板 data-work-source 续问 → 带出已收口接手状态
  const fuSameBoard = ctx.ansResolvePriorReply({
    id: 'ask-fu1',
    cd: makeFakeCard({ 'data-work-source': 'board-a.html#ask-settled' }),
  });
  assert.ok(fuSameBoard);
  assert.equal(fuSameBoard.kind, 'origin');
  assert.equal(fuSameBoard.sourceId, 'ask-settled');
  assert.equal(fuSameBoard.handoff.state, 'settled');
  assert.match(fuSameBoard.handoff.label, /已接手/);

  // 4. 服务端同板替换链 + 无接手证据 → 标「未见接手证据」，绝不猜已接手
  const fuUnknown = ctx.ansResolvePriorReply({
    id: 'ask-followup-repl',
    cd: makeFakeCard(),
  });
  assert.ok(fuUnknown);
  assert.equal(fuUnknown.sourceId, 'ask-unknown');
  assert.equal(fuUnknown.handoff.state, 'unknown');
  assert.equal(fuUnknown.handoff.label, '未见接手证据');

  // 5. 跨板 data-work-source 严格拦截
  const crossBoard = ctx.ansResolvePriorReply({
    id: 'ask-cross',
    cd: makeFakeCard({ 'data-work-source': 'board-b.html#ask-same-id' }),
  });
  assert.equal(crossBoard, null);

  // 6. 跨板同 id 不串线
  const sameIdOtherBoard = ctx.ansResolvePriorReply({
    id: 'ask-same-id',
    cd: makeFakeCard(),
  });
  assert.equal(sameIdOtherBoard, null);

  // 7. 仅草稿（无 sub 无 copied）绝不误作已回答
  const draftOnly = ctx.ansResolvePriorReply({
    id: 'ask-draft-only',
    cd: makeFakeCard(),
  });
  assert.equal(draftOnly, null);
});

test('browser: 真实隔离浏览器全场景验收（同卡新草稿不覆盖、续问原文时间与接手状态、负向隔离、无布局跳动）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    if (process.env.KIT_TEST_PLAYWRIGHT) throw new Error('Playwright unavailable');
    return t.skip('未检测到 Playwright');
  }
  const browser = await pw.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1120, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const longOrigNote = '这是一段很长的正式回复正文第一行：请按方案B先在灰度环境验证，重点观察超时率与队列积压。\n第二行补充：如连续两小时无异常再全量切流，切流前通知值班人。';
  const sameCardOrigNote = '同卡上次已发完整正文：先保留旧接口七天过渡期，再切新协议。\n第二行：过渡期间记录双写差异。';

  let serverAnswers = {
    'ask-same-live': {
      choice: '方案A',
      note: sameCardOrigNote,
      ts: '2026-12-16T01:20:00+08:00',
      sub: '2026-12-16T01:20:00+08:00',
    },
    'ask-same-srvdraft': {
      choice: '方案A',
      note: '已接手版本正文：先按这版上线并观察一天。',
      ts: '2026-12-16T00:50:00+08:00',
      sub: '2026-12-16T00:50:00+08:00',
      copied: '2026-12-16T00:55:00+08:00',
    },
    'ask-orig-live': {
      choice: '同意',
      note: '同板原卡仍在板且未接手',
      ts: '2026-12-16T01:05:00+08:00',
      sub: '2026-12-16T01:05:00+08:00',
    },
    // 故意放一条无 sub 无 copied 的未发送脏记录，验证前端不误作已回答
    'ask-unsent-dirty': {
      choice: '方案A',
      note: '未发送记录不能算已答',
      ts: '2026-12-16T01:00:00+08:00',
    },
  };
  let serverDrafts = {
    'ask-same-srvdraft': {
      choice: '方案B',
      note: '服务端新草稿：还没点发送',
      ts: '2026-12-16T01:30:00+08:00',
    },
    'ask-draft-only': {
      choice: '方案A',
      note: '仅草稿从未发送',
      ts: '2026-12-16T01:25:00+08:00',
    },
  };
  const serverPrior = {
    'ask-orig-settled': {
      choice: '方案B',
      note: longOrigNote,
      ts: '2026-12-15T22:10:00+08:00',
      sub: '2026-12-15T22:10:00+08:00',
      handoff: 'settled',
      handoff_at: '2026-12-15T22:18:00+08:00',
      source: 'settlement',
    },
    'ask-orig-noev': {
      choice: '先查日志',
      note: '原卡仅有消费记录无接手证据',
      ts: '2026-12-15T23:00:00+08:00',
      sub: '2026-12-15T23:00:00+08:00',
      handoff: 'unknown',
      handoff_at: '',
      source: 'consumed',
    },
  };
  const serverRepl = {
    'ask-fu-repl': 'ask-orig-live',
  };

  const posts = [];
  const cardHtml = (id, title, extraAttr = '') => `
    <article class="card" data-ack="${id}" ${extraAttr}>
      <div class="body">
        <div class="top"><h2 class="q">${title}</h2></div>
        <div class="opts">
          <div class="opt"><b>方案A</b></div>
          <div class="opt"><b>方案B</b></div>
        </div>
      </div>
    </article>`;

  const boardHtml = `<!doctype html><html lang="zh"><meta charset="utf-8">
    <title>测试状态板</title>
    <link rel="stylesheet" href="/kit.css">
    <main class="wrap">
      <p data-gen="${Math.floor(Date.now() / 1000)}">hist41</p>
      <div class="zone"><h2>要你的</h2><span class="n">9 件</span></div>
      ${cardHtml('ask-same-live', '同卡已发后编辑草稿')}
      ${cardHtml('ask-same-srvdraft', '同卡已发且已有服务端新草稿')}
      ${cardHtml('ask-fu-ws', '续问：同板 data-work-source 关联', 'data-work-source="board-a.html#ask-orig-settled"')}
      ${cardHtml('ask-fu-noev', '续问：同板 data-replaces 无接手证据', 'data-replaces="ask-orig-noev"')}
      ${cardHtml('ask-fu-repl', '续问：同板服务端替换链关联')}
      ${cardHtml('ask-same-title-unrelated', '同卡已发后编辑草稿')}
      ${cardHtml('ask-cross-board', '跨板关联不能带出', 'data-work-source="other-board.html#ask-orig-settled"')}
      ${cardHtml('ask-draft-only', '仅草稿不能算已答')}
      ${cardHtml('ask-unsent-dirty', '未发送不能算已答')}
    </main>
    <script src="/kit.js"></script></html>`;

  await page.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (u.pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: kitSource });
    if (u.pathname === '/kit.css') return route.fulfill({ contentType: 'text/css; charset=utf-8', body: cssSource });
    if (u.pathname === '/board-a.html') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: boardHtml });
    if (u.pathname === '/_answers') {
      return route.fulfill({
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          answers: serverAnswers,
          drafts: serverDrafts,
          prior_replies: serverPrior,
          card_replacements: serverRepl,
        }),
      });
    }
    if (u.pathname === '/_answer' && req.method() === 'POST') {
      const body = req.postDataJSON();
      posts.push(body);
      if (body.clear) {
        delete serverAnswers[body.id];
        delete serverDrafts[body.id];
      } else if (body.intent === 'draft') {
        serverDrafts[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts || new Date().toISOString() };
      } else if (body.intent === 'send') {
        serverAnswers[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts, sub: body.sub };
        delete serverDrafts[body.id];
      }
      return route.fulfill({
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ ok: true, answers: serverAnswers, drafts: serverDrafts }),
      });
    }
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });

  await page.goto('http://127.0.0.1/board-a.html');
  await page.locator('article[data-ack="ask-same-live"] textarea.ans-note').waitFor({ timeout: 5000 });
  await page.waitForTimeout(400);

  // 1) 同卡已发且输入框里就是已发正文：不重复堆长文（prior bar 隐藏）
  const liveCard = page.locator('article[data-ack="ask-same-live"]');
  const liveNote = liveCard.locator('textarea.ans-note');
  const liveSendBtn = liveCard.locator('button.ans-save');
  assert.equal(await liveNote.inputValue(), sameCardOrigNote);
  assert.equal(await liveCard.locator('.ans-prior-reply:visible').count(), 0);

  // 记录编辑前输入框与发送按钮位置，验证出现/展开上次正式回复时无布局跳动
  const noteBoxBefore = await liveNote.boundingBox();
  const btnBoxBefore = await liveSendBtn.boundingBox();
  const sendCountBefore = posts.filter((p) => p.intent === 'send').length;

  // 2) 普通编辑产生新草稿：不覆盖草稿、不触发发送、就地带出上次正式回复、无布局跳动
  await liveNote.fill('这是刚写的新草稿，尚未发送');
  await page.waitForTimeout(300);
  assert.equal(await liveNote.inputValue(), '这是刚写的新草稿，尚未发送');
  assert.equal(posts.filter((p) => p.intent === 'send').length, sendCountBefore);

  const livePrior = liveCard.locator('.ans-prior-reply');
  await livePrior.waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await livePrior.getAttribute('data-prior-kind'), 'same');
  assert.equal(await livePrior.getAttribute('data-prior-handoff'), 'unclaimed');
  const livePriorText = await livePrior.innerText();
  assert.match(livePriorText, /上次正式回复/);
  assert.match(livePriorText, /01:20/);
  assert.match(livePriorText, /未接手/);

  const noteBoxAfter = await liveNote.boundingBox();
  const btnBoxAfter = await liveSendBtn.boundingBox();
  assert.ok(Math.abs(noteBoxAfter.y - noteBoxBefore.y) < 1, `textarea shifted: ${noteBoxBefore.y} -> ${noteBoxAfter.y}`);
  assert.ok(Math.abs(btnBoxAfter.y - btnBoxBefore.y) < 1, `send button shifted: ${btnBoxBefore.y} -> ${btnBoxAfter.y}`);

  // 点击「看完整」就地展开完整原文，仍不覆盖草稿、不触发发送、上方无跳动
  await livePrior.locator('.ans-prior-toggle').click();
  const liveFull = livePrior.locator('.ans-prior-full');
  await liveFull.waitFor({ state: 'visible', timeout: 2000 });
  assert.match(await liveFull.innerText(), /过渡期间记录双写差异/);
  assert.equal(await liveNote.inputValue(), '这是刚写的新草稿，尚未发送');
  assert.equal(posts.filter((p) => p.intent === 'send').length, sendCountBefore);
  const btnBoxExpanded = await liveSendBtn.boundingBox();
  assert.ok(Math.abs(btnBoxExpanded.y - btnBoxBefore.y) < 1);

  // 3) 撤回后不能再显示上次正式回复
  await liveCard.locator('.ans-head button.ans-undo').click();
  await page.waitForTimeout(350);
  assert.equal(await liveCard.locator('.ans-prior-reply:visible').count(), 0);

  // 4) 同卡已发 + 服务端已有新草稿：输入框保留服务端新草稿不覆盖，且就地带出已接手的上次正式回复
  const srvDraftCard = page.locator('article[data-ack="ask-same-srvdraft"]');
  assert.equal(await srvDraftCard.locator('textarea.ans-note').inputValue(), '服务端新草稿：还没点发送');
  const srvPrior = srvDraftCard.locator('.ans-prior-reply');
  await srvPrior.waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await srvPrior.getAttribute('data-prior-handoff'), 'copied');
  const srvPriorText = await srvPrior.innerText();
  assert.match(srvPriorText, /00:50/);
  assert.match(srvPriorText, /已接手/);
  assert.match(srvPriorText, /先按这版上线/);

  // 5) 明确同板 data-work-source 续问：可见已发原文、时间、已接手（已收口）状态，且摘要紧凑可就地看完整
  const fuWsCard = page.locator('article[data-ack="ask-fu-ws"]');
  const fuWsPrior = fuWsCard.locator('.ans-prior-reply');
  await fuWsPrior.waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await fuWsPrior.getAttribute('data-prior-kind'), 'origin');
  assert.equal(await fuWsPrior.getAttribute('data-prior-handoff'), 'settled');
  const fuWsText = await fuWsPrior.innerText();
  assert.match(fuWsText, /上次正式回复（原卡）/);
  assert.match(fuWsText, /22:10/);
  assert.match(fuWsText, /已接手/);
  assert.equal(await fuWsPrior.locator('.ans-prior-full:visible').count(), 0);
  await page.setViewportSize({width:485,height:950});
  assert.ok(await fuWsPrior.evaluate(e => e.scrollWidth <= e.clientWidth && e.querySelector('button').getBoundingClientRect().right <= e.getBoundingClientRect().right));
  await fuWsPrior.locator('.ans-prior-toggle').click();
  await fuWsPrior.locator('.ans-prior-full').waitFor({ state: 'visible', timeout: 2000 });
  assert.match(await fuWsPrior.locator('.ans-prior-full').innerText(), /切流前通知值班人/);

  // 6) 明确同板 data-replaces 续问但无接手证据：必须显示「未见接手证据」，不猜已接手
  const fuNoEvCard = page.locator('article[data-ack="ask-fu-noev"]');
  const fuNoEvPrior = fuNoEvCard.locator('.ans-prior-reply');
  await fuNoEvPrior.waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await fuNoEvPrior.getAttribute('data-prior-handoff'), 'unknown');
  assert.match(await fuNoEvPrior.innerText(), /未见接手证据/);
  assert.doesNotMatch(await fuNoEvPrior.innerText(), /已接手/);

  // 7) 服务端同板替换链关联的续问：可见原卡已发原文与未接手状态
  const fuReplCard = page.locator('article[data-ack="ask-fu-repl"]');
  const fuReplPrior = fuReplCard.locator('.ans-prior-reply');
  await fuReplPrior.waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await fuReplPrior.getAttribute('data-prior-handoff'), 'unclaimed');
  assert.match(await fuReplPrior.innerText(), /同板原卡仍在板且未接手/);

  // 8) 负向断言：同名无关联、跨板关联、仅草稿、未发送均不得显示为已回答/上次正式回复
  for (const negId of ['ask-same-title-unrelated', 'ask-cross-board', 'ask-draft-only', 'ask-unsent-dirty']) {
    assert.equal(
      await page.locator(`article[data-ack="${negId}"] .ans-prior-reply:visible`).count(),
      0,
      `negative card ${negId} should not show prior reply`
    );
  }

  // 全程无未捕获异常、普通编辑零发送
  assert.deepEqual(pageErrors, []);
  assert.equal(posts.filter((p) => p.intent === 'send').length, 0);
});

test('e2e: 隔离 boards-server.py 单板证据 + 真实浏览器联调（跨板同id隔离、无证据不猜接手）', async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    if (process.env.KIT_TEST_PLAYWRIGHT) throw new Error('Playwright unavailable');
    return t.skip('未检测到 Playwright');
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hist41-e2e-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const webRoot = path.join(tmpDir, 'web');
  const stateDir = path.join(tmpDir, 'state');
  const ansDir = path.join(stateDir, 'answers');
  const draftsDir = path.join(stateDir, 'drafts');
  fs.mkdirSync(path.join(webRoot, 'kit'), { recursive: true });
  fs.mkdirSync(ansDir, { recursive: true });
  fs.mkdirSync(draftsDir, { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'kit', 'kit.js'), kitSource);
  fs.writeFileSync(path.join(webRoot, 'kit', 'kit.css'), cssSource);

  // 同板已结案原卡 + 同板无接手证据替换卡 + 跨板同 id 卡（绝不能串入）
  fs.writeFileSync(
    path.join(stateDir, 'answer-settlements.jsonl'),
    [
      JSON.stringify({
        page: 'board-e2e.html',
        id: 'ask-e2e-orig1',
        closed_at: '2026-12-15T19:40:00+08:00',
        evidence: { row: 'r1', result: '已按方案执行' },
        rec: {
          choice: '方案A',
          note: 'E2E原卡已结案正式回复',
          ts: '2026-12-15T19:30:00+08:00',
          sub: '2026-12-15T19:30:00+08:00',
        },
      }),
      JSON.stringify({
        page: 'other-board.html',
        id: 'ask-cross-sameid',
        closed_at: '2026-12-15T19:45:00+08:00',
        evidence: { row: 'r9', result: '他板记录' },
        rec: {
          choice: '他板方案',
          note: '绝不可串到board-e2e',
          ts: '2026-12-15T19:35:00+08:00',
          sub: '2026-12-15T19:35:00+08:00',
        },
      }),
    ].join('\n') + '\n'
  );
  fs.writeFileSync(
    path.join(stateDir, 'answers-consumed.jsonl'),
    [
      JSON.stringify({
        page: 'board-e2e.html',
        id: 'ask-e2e-orig2',
        dropped: '2026-12-15T20:10:00',
        reason: '被新卡替换',
        replaced_by: 'ask-e2e-fu2',
        rec: {
          choice: '继续补数',
          note: 'E2E换卡原卡回复（无接手证据）',
          ts: '2026-12-15T20:00:00+08:00',
          sub: '2026-12-15T20:00:00+08:00',
        },
      }),
      // 草稿记录（无 sub 无 copied）绝不能进入 prior_replies
      JSON.stringify({
        page: 'board-e2e.html',
        id: 'ask-e2e-draft-consumed',
        dropped: '2026-12-15T20:15:00',
        rec: {
          choice: '方案A',
          note: '无sub草稿不能算正式回复', copied: '2026-12-15T20:20:00+08:00',
          ts: '2026-12-15T20:12:00+08:00',
        },
      }),
    ].join('\n') + '\n'
  );

  const boardDoc = `<!doctype html><html lang="zh"><meta charset="utf-8">
    <title>E2E测试板</title>
    <link rel="stylesheet" href="/kit/kit.css">
    <main class="wrap">
      <p data-gen="${Math.floor(Date.now() / 1000)}">hist41e2e</p>
      <div class="zone"><h2>要你的</h2><span class="n">4 件</span></div>
      <article class="card" data-ack="ask-e2e-fu1" data-work-source="board-e2e.html#ask-e2e-orig1">
        <div class="body"><div class="top"><h2 class="q">续问1</h2></div><div class="opts"><div class="opt"><b>方案A</b></div></div></div>
      </article>
      <article class="card" data-ack="ask-e2e-fu2">
        <div class="body"><div class="top"><h2 class="q">续问2（换卡）</h2></div><div class="opts"><div class="opt"><b>方案A</b></div></div></div>
      </article>
      <article class="card" data-ack="ask-e2e-cross" data-replaces="ask-cross-sameid">
        <div class="body"><div class="top"><h2 class="q">跨板同ID不得带出</h2></div><div class="opts"><div class="opt"><b>方案A</b></div></div></div>
      </article>
      <article class="card" data-ack="ask-e2e-draftref" data-replaces="ask-e2e-draft-consumed">
        <div class="body"><div class="top"><h2 class="q">指向未发草稿不得带出</h2></div><div class="opts"><div class="opt"><b>方案A</b></div></div></div>
      </article>
    </main>
    <script src="/kit/kit.js"></script></html>`;
  fs.writeFileSync(path.join(webRoot, 'board-e2e.html'), boardDoc);

  // 启动隔离 boards-server.py（随机端口 0，完全指向临时目录，零碰真板）
  const pyCode = `
import http.server, importlib.util, json, os, sys
sys.path.insert(0, os.path.dirname(${JSON.stringify(serverPath)}))
for extra in [os.path.join(os.path.expanduser("~"), ".claude", "scripts"), os.path.join(os.getcwd(), "scripts")]:
    if os.path.isdir(extra) and extra not in sys.path:
        sys.path.append(extra)
spec = importlib.util.spec_from_file_location("bs_mod", ${JSON.stringify(serverPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.ROOT = ${JSON.stringify(webRoot)}
mod.Handler.ANS_DIR = ${JSON.stringify(ansDir)}
mod.Handler.DRAFTS_DIR = ${JSON.stringify(draftsDir)}
class QuietHandler(mod.Handler):
    def log_message(self, *args): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
print(json.dumps({"port": srv.server_address[1]}), flush=True)
srv.serve_forever()
`;
  const child = spawn('python3', ['-c', pyCode], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGTERM'); } catch (_) {} });

  const port = await new Promise((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout: ${errBuf}`)), 8000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, nl)).port);
        } catch (e) {
          reject(e);
        }
      }
    });
    child.stderr.on('data', (chunk) => { errBuf += chunk.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${errBuf}`));
    });
  });

  const apiRes = await (await fetch(`http://127.0.0.1:${port}/_answers?page=board-e2e.html`)).json();
  assert.ok(apiRes.prior_replies['ask-e2e-orig1']);
  assert.equal(apiRes.prior_replies['ask-e2e-orig1'].handoff, 'settled');
  assert.ok(apiRes.prior_replies['ask-e2e-orig2']);
  assert.equal(apiRes.prior_replies['ask-e2e-orig2'].handoff, 'unknown');
  assert.equal(apiRes.card_replacements['ask-e2e-fu2'], 'ask-e2e-orig2');
  assert.equal(apiRes.prior_replies['ask-cross-sameid'], undefined);
  assert.equal(apiRes.prior_replies['ask-e2e-draft-consumed'], undefined);

  const browser = await pw.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/board-e2e.html`);
  await page.locator('article[data-ack="ask-e2e-fu1"] .ans-prior-reply').waitFor({ state: 'visible', timeout: 5000 });

  const fu1 = page.locator('article[data-ack="ask-e2e-fu1"] .ans-prior-reply');
  assert.equal(await fu1.getAttribute('data-prior-handoff'), 'settled');
  assert.match(await fu1.innerText(), /E2E原卡已结案正式回复/);
  assert.match(await fu1.innerText(), /19:30/);
  assert.match(await fu1.innerText(), /已接手/);

  const fu2 = page.locator('article[data-ack="ask-e2e-fu2"] .ans-prior-reply');
  await fu2.waitFor({ state: 'visible', timeout: 3000 });
  assert.equal(await fu2.getAttribute('data-prior-handoff'), 'unknown');
  assert.match(await fu2.innerText(), /E2E换卡原卡回复/);
  assert.match(await fu2.innerText(), /未见接手证据/);

  assert.equal(await page.locator('article[data-ack="ask-e2e-cross"] .ans-prior-reply:visible').count(), 0);
  assert.equal(await page.locator('article[data-ack="ask-e2e-draftref"] .ans-prior-reply:visible').count(), 0);
  assert.deepEqual(errors, []);
});
