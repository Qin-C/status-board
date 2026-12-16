'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const kit = fs.readFileSync(process.env.KIT_TEST_SOURCE || path.join(__dirname, 'kit.js'), 'utf8');

function load(context, names) {
  vm.createContext(context);
  for (const name of names) {
    const match = kit.match(new RegExp('\\n  function ' + name + '\\(.*?\\n  \\}\\n', 's'));
    assert.ok(match, name);
    vm.runInContext(match[0], context, { filename: 'kit.js' });
  }
  return context;
}

function flush() {
  return new Promise(setImmediate);
}

function submissions() {
  const main = 'main.html', child = 'child.html', plan = 'plan.html';
  const at = '2026-12-03T15:30:00+08:00';
  const answer = () => ({ choice: '同意', ts: at });
  const own = { id: 'ask-main', pick: '同意', lq: 'decision', lpage: plan, note: { value: '' }, hint: node('span'), cd: node('article'), queued: true, queuedSig: '' };
  const projected = { id: 'ask-child', pick: '同意', page: child, note: { value: '' }, hint: node('span'), cd: node('article'), queued: true, queuedSig: '' };
  projected.cd.setAttribute('data-proj-from', '测试子板');
  const maps = { [main]: {}, [child]: {}, [plan]: { decision: answer(), extra: answer() } };
  const drafts = { [main]: { [own.id]: { choice: '同意', note: '', ts: at, queued: true } }, [child]: { [projected.id]: { choice: '同意', note: '', ts: at, queued: true } } };
  const requests = [], faults = new Map(), session = new Map();
  const ctx = load({
    window: { sessionStorage: { getItem: key => session.get(key), setItem: (key, value) => session.set(key, value),
      removeItem: key => session.delete(key) } },
    HTTP: true, ANS_CHAIN: Promise.resolve(), ANS_PAGE: main, ANS_FAB: { busy: false, hidden: false },
    ANS_CARDS: [own, projected], ANS_OWN: maps[main], ANS_P: { [child]: maps[child] }, PROJ_IDS: { [projected.id]: child },
    ANS_DRAFTS_OWN: drafts[main], ANS_DRAFTS_P: { [child]: drafts[child] }, ANS_DRAFTS: { ...drafts[main], ...drafts[child] },
    ANS_BASE_TS: {}, ANS_WRITE_EPOCH: {}, ANS_LAST_RESP: {},
    ANS: {}, ANS_LINK: { [own.id]: answer() }, ANS_PROP_PEND: { [own.id]: { [plan]: ['extra'] } },
    ANS_JUST: null, ANS_SUB_CHOICE_MS: Infinity, ANS_SUB_NOTE_MS: Infinity, ANS_FAIL: '草稿没存上',
    clearTimeout() {}, setTimeout() {}, ansPaintCard() {}, ansPaintOpts() {}, ansPaintButtons() {}, ansPropFetch() {}, ansWhen: () => '15:30',
    ansIsAccept: () => false, ansPropPend: id => (ctx.ANS_PROP_PEND[id]?.[plan] || []).length,
    ansBumpWriteEpoch() {}, ansSaveLink: async rec => { if (rec) rec.linkDraft = null; return true; }, draftSet() {}, draftDrop() {}, draftMarkSaved() {}, draftAll: () => ({}), ansTouch() {},
    ansApplyRemoteMap(map, pg, dmap) { ctx.ansAdopt(map, pg); if (dmap) ctx.ansAdoptDrafts(dmap, pg); },
    ansRefresh() { ctx.ansFab(); }, document: { activeElement: null },
    async fetch(url, opts) {
      assert.equal(url, '/_answer');
      const body = JSON.parse(opts.body);
      requests.push(body);
      const fault = faults.get(body.page);
      if (fault === '503') return { ok: false };
      if (body.intent === 'send') {
        if (body.id !== fault) {
          maps[body.page][body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts, sub: body.sub };
          if (drafts[body.page]) delete drafts[body.page][body.id];
        }
        return { ok: true, json: async () => ({ answers: structuredClone(maps[body.page]), drafts: structuredClone(drafts[body.page] || {}) }) };
      }
      for (const id of (body.submit || [])) {
        if (id !== fault && maps[body.page][id]) maps[body.page][id].sub = at;
      }
      return { ok: true, json: async () => ({ answers: structuredClone(maps[body.page]) }) };
    }
  }, ['ansPost', 'ansSubbed', 'ansCounted', 'ansAdopt', 'ansAdoptDrafts', 'ansHint', 'ansCurSig', 'ansHasContent', 'ansIsExactSent', 'ansIsQueuedReady', 'ansSig', 'ansNow', 'ansSave', 'ansUnsub', 'ansFab', 'projSubmitPages', 'ansSubmitAll']);
  if (kit.includes('function ansSubmitState(')) load(ctx, ['ansSubmitState']);
  own.queuedSig = ctx.ansCurSig(own);
  projected.queuedSig = ctx.ansCurSig(projected);
  return { ctx, own, projected, main, child, plan, requests, faults };
}

test('批量交：分处失败写到对应卡，恢复后只重交失败目标', async () => {
  const { ctx, own, projected, main, child, plan, requests, faults } = submissions();
  faults.set(child, '503');
  faults.set(plan, '503');
  await ctx.ansSubmitAll();
  await flush();
  assert.match(own.hint.textContent, /没交上：方案页 plan\.html/);
  assert.match(projected.hint.textContent, /没交上：子板 测试子板/);
  assert.match(ctx.ANS_FAB.textContent, /重交/);
  assert.equal(ctx.ANS_FAB.hidden, false);
  assert.ok(ctx.ansSubbed(ctx.ANS[own.id]), main);
  const mainReq = requests.find(r => r.page === main && r.id === own.id);
  assert.equal(mainReq.intent, 'send');
  assert.equal(mainReq.sub, mainReq.ts);
  for (const rec of [own, projected]) {
    // 重新建卡后，从同一面板的会话存储恢复失败、重交按钮和目标。
    rec.submitError = ''; rec.submitRetry = null;
    ctx.ansSubmitState(rec, true);
    assert.match(rec.hint.textContent, /没交上/);
    assert.ok(rec.submitRetry.length);
  }
  faults.clear();
  requests.length = 0;
  await ctx.ansSubmitAll();
  await flush();
  assert.deepEqual(requests.map(body => body.page).sort(), [child, plan].sort());
  assert.equal(requests.find(r => r.page === child).intent, 'send');
  assert.match(ctx.ANS_FAB.textContent, /^已发送（待接手）/);
  assert.doesNotMatch(own.hint.textContent, /没交上/);
  assert.doesNotMatch(projected.hint.textContent, /没交上/);
});

test('批量交：HTTP 200 少一题，仍提示且只补这一题', async () => {
  const { ctx, own, plan, requests, faults } = submissions();
  faults.set(plan, 'extra');
  await ctx.ansSubmitAll();
  await flush();
  assert.match(own.hint.textContent, /没交上：方案页 plan\.html/);
  assert.doesNotMatch(ctx.ANS_FAB.textContent, /^已发送（待接手）/);
  faults.clear();
  requests.length = 0;
  await ctx.ansSubmitAll();
  await flush();
  assert.deepEqual(requests, [{ submit: ['extra'], page: plan }]);
  assert.match(ctx.ANS_FAB.textContent, /^已发送（待接手）/);
});

function node(tag) {
  const attrs = new Map(), classes = new Set();
  return {
    tagName: tag.toUpperCase(), textContent: '', style: {}, children: [],
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
    setAttribute: (key, value) => attrs.set(key, value),
    getAttribute: key => attrs.get(key) ?? null,
    removeAttribute: key => attrs.delete(key),
    prepend(el) { this.children.unshift(el); },
    insertBefore(el) { this.prepend(el); },
    querySelector: () => null,
    querySelectorAll: () => []
  };
}

function projection() {
  const child = 'child.html', parent = 'main.html';
  const top = [], cards = [], alarms = [], polls = [];
  const host = node('div'), zone = node('section');
  host.insertBefore = cd => cards.push(cd);
  zone.parentNode = host;
  let at = '2026-12-03T15:30:00+08:00';
  let rosterOk = true, childResponse = 'board', wanted = ['ask-child'], alarmOk = true;
  function card(id) {
    const cd = node('article'), chips = node('div');
    cd.setAttribute('data-ack', id);
    cd.querySelector = sel => sel === '.chips' ? chips : chips.children.find(el => el.getAttribute('data-proj-stale') !== null);
    return cd;
  }
  function gen(html) {
    const marker = node('span');
    marker.setAttribute('data-gen', '1');
    return {
      querySelector: sel => html === 'board' && sel === '[data-gen]' ? marker : null,
      querySelectorAll: () => [Object.assign(node('h2'), { textContent: '要你的' }), ...wanted.map(card)]
    };
  }
  const context = {
    HTTP: true, ANS_PAGE: parent, PROJ_TICK: 60000, PROJ_SIG: null, PROJ_GEN: {}, PROJ_IDS: {},
    ANS_MACHINE: /^machine/, ANS_CARDS: [], PROJ_VIS: false, LINK_TICK: false, location: { hash: '' },
    setInterval: cb => polls.push(cb), ansNow: () => at, ansWhen: stamp => stamp.slice(11, 16),
    DOMParser: class { parseFromString(html) { return gen(html); } },
    ansBuild: cd => ({ id: cd.getAttribute('data-ack') }), projAck() {}, vzAsks() {}, vzDropDates() {},
    ansPropFetch() {}, ansRefresh() {}, orderYours() {}, projRefreshStall() {}, showUpdateHint() {},
    zoneOf: new WeakMap(), inYours: cd => context.zoneOf.has(cd), isYoursPlaceholder: () => false,
    document: {
      body: { insertBefore: el => top.unshift(el) },
      createElement: node, importNode: cd => card(cd.getAttribute('data-ack')),
      getElementById: id => id === 'zone-要你的' ? zone : null,
      addEventListener() {},
      querySelector: sel => top.find(el => sel === '[data-proj-status="' + el.getAttribute('data-proj-status') + '"]'),
      querySelectorAll: () => cards
    },
    async fetch(url, opts) {
      if (url === './_children.json') return { ok: rosterOk, status: 503, json: async () => ({ [parent]: [{ file: child, title: '测试子板' }] }) };
      if (url.includes('?proj=1')) return { ok: childResponse !== null, status: 503, text: async () => childResponse };
      if (url === '/_projection-issue') {
        alarms.push(JSON.parse(opts.body));
        return { ok: alarmOk, status: alarmOk ? 200 : 503 };
      }
      assert.match(url, /^\/_answers\?/);
      return { ok: true, json: async () => ({ answers: {} }) };
    }
  };
  const names = ['projMine', 'projUrl', 'projLoad', 'projStart', 'projPick', 'projApply'];
  for (const optional of ['projStatus', 'projReconcile']) {
    if (kit.includes('function ' + optional + '(')) names.push(optional);
  }
  const ctx = load(context, names);
  return {
    ctx, cards, alarms, card, child, parent,
    status: kind => top.find(el => el.getAttribute('data-proj-status') === kind)?.textContent || '',
    poll: async () => { polls[0](); await flush(); },
    setRoster: ok => { rosterOk = ok; }, setChild: html => { childResponse = html; },
    setWanted: ids => { wanted = ids; }, setTime: value => { at = value; }, setAlarm: ok => { alarmOk = ok; }
  };
}

test('子板拉取：首次失败可见，后续失败标旧卡，恢复清除提示', async () => {
  const p = projection();
  p.setChild(null);
  p.ctx.projStart();
  await flush();
  assert.match(p.status('fetch'), /子板 测试子板 没拉到（本次打开后还没成功过）/);
  assert.equal(p.cards.length, 0);
  p.setChild('board');
  await p.poll();
  assert.equal(p.status('fetch'), '');
  assert.equal(p.cards.length, 1);
  p.setTime('2026-12-03T15:31:00+08:00');
  p.setChild('malformed');
  await p.poll();
  assert.match(p.status('fetch'), /子板 测试子板 没拉到（上次成功 15:30）/);
  assert.match(p.cards[0].querySelector('[data-proj-stale]').textContent, /已过期.*15:30/);
  p.setRoster(false);
  await p.poll();
  assert.match(p.status('roster'), /各分线的板没读到,下面可能缺项/);
  p.setRoster(true);
  p.setChild('board');
  await p.poll();
  assert.equal(p.status('fetch'), '');
  assert.equal(p.cards[0].querySelector('[data-proj-stale]').hidden, true);
  assert.equal(p.alarms.length, 0);
});

test('子卡对账：实际 DOM 缺卡多卡，报警失败重试，入队后去重', async () => {
  const p = projection();
  p.ctx.projStart();
  await flush();
  assert.equal(p.cards.length, 1);
  p.cards.splice(0, 1);
  const extra = p.card('ask-extra');
  extra.setAttribute('data-proj-page', p.child);
  p.ctx.zoneOf.set(extra, '要你的');
  p.cards.push(extra);
  p.setAlarm(false);
  await p.poll();
  assert.match(p.status('audit'), /缺 ask-child；多 ask-extra；报警没送达/);
  assert.deepEqual(p.alarms, [{ parent: p.parent, child: p.child, missing: ['ask-child'], extra: ['ask-extra'] }]);
  p.setAlarm(true);
  await p.poll();
  await p.poll();
  assert.equal(p.alarms.length, 2);
  assert.doesNotMatch(p.status('audit'), /报警没送达/);
  extra.setAttribute('data-ack', 'ask-child');
  await p.poll();
  assert.equal(p.status('audit'), '');
});

test('报警转接：回环实测，复用既有行号格式和同日去重', () => {
  const { spawnSync } = require('node:child_process');
  const marker = process.env.BOARD_HOOK_SELFTEST_MARKER || require('node:crypto').randomUUID();
  const server = path.join(__dirname, '..', 'boards-server.py');
  const fixture = String.raw`
import datetime, hashlib, base64, http.server, importlib.util, json, os, pathlib, sys, threading
import urllib.error, urllib.request
marker, server = sys.argv[1:]
spec = importlib.util.spec_from_file_location("projection_server", server)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with http.server.ThreadingHTTPServer(("127.0.0.1", 0), module.Handler) as service:
    origin = f"http://127.0.0.1:{service.server_port}"
    threading.Thread(target=service.serve_forever, daemon=True).start()
    try:
        parent, child = marker + ".html", "测试子板.html"
        payload = {"parent": parent, "child": child, "missing": ["ask-b", "ask-a"], "extra": []}
        def post(data, headers=None):
            headers = {"Origin": origin, "Content-Type": "application/json", **(headers or {})}
            request = urllib.request.Request(origin + "/_projection-issue", json.dumps(data).encode(), headers)
            try:
                with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
                    return response.status, response.read()
            except urllib.error.HTTPError as exc:
                return exc.code, exc.read()
        assert post(payload, {"Origin": "https://external.invalid"})[0] == 403
        assert post(payload, {"Host": "external.invalid"})[0] == 403
        assert post(payload, {"Content-Type": "text/plain"})[0] == 415
        assert post(dict(payload, child="../bad.html"))[0] == 400
        assert post(dict(payload, missing=["ask-a"], extra=["ask-a"]))[0] == 400
        assert post(dict(payload, missing=[{}]))[0] == 400
        queue = pathlib.Path(os.environ["BOARD_HOOK_ALARM_DIR"])
        assert not queue.exists()
        outcome = post(payload)
        assert outcome[0] == 200, outcome
        assert post(dict(payload, missing=["ask-a", "ask-b", "ask-a"]))[0] == 200
        title = "子卡投影对账不一致"
        evidence = [datetime.date.today().isoformat(), parent, child, ["ask-a", "ask-b"], []]
        content = json.dumps(["board-projection", title, evidence], ensure_ascii=False, separators=(",", ":"))
        ack = "ntc-" + base64.urlsafe_b64encode(hashlib.sha256(content.encode()).digest()).decode().rstrip("=")
        assert [p.name for p in queue.glob("*.json")] == [ack + ".json"]
        contents = json.loads((queue / (ack + ".json")).read_text())
        # 1208:报警排队记录后来加了 display_title、now(给他看的标题和现状)⇒ 原有字段逐个相等,新字段只核在且非空,不整份相等
        expected = dict(hook="board-projection", title=title, detail=f"{parent} → {child}，缺：ask-a、ask-b；多：无",
                        daily=True, selftest_run=marker)
        assert {k: contents.get(k) for k in expected} == expected, contents
        assert all(isinstance(contents.get(k), str) and contents[k].strip() for k in ("display_title", "now")), contents
        assert pathlib.Path(os.environ["BOARD_HOOK_WAKE_LOG"]).read_text().count(marker) == 2
        assert pathlib.Path(os.environ["BOARD_HOOK_WAKE_LOG"]).read_text().count("board-projection") == 1
        print(ack, marker)
    finally:
        service.shutdown()
`;
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'projection-issue-'));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: directory, TMPDIR: directory, PYTHONDONTWRITEBYTECODE: '1',
      BOARD_HOOK_SELFTEST: '1', BOARD_HOOK_SELFTEST_MARKER: marker,
      BOARD_HOOK_ALARM_DIR: path.join(directory, 'state', 'hook-alarms'),
      BOARD_HOOK_WAKE_LOG: path.join(directory, 'state', 'board-wake.log')
    };
    const result = spawnSync('python3', ['-c', fixture, marker, server], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, [result.error, result.stdout, result.stderr].filter(Boolean).join('\n'));
    console.log(result.stdout.trim());
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('刚通过合成一行：区底只多一行灰字，满两小时整行消失', () => {
  const hour = 3600e3;
  let now = Date.parse('2026-12-04T14:30:00+08:00');
  class FakeDate extends Date { static now() { return now; } }
  const inserted = [], timers = [];
  const el = (tag) => ({ tagName: tag, children: [], hidden: false, textContent: '', className: '',
    appendChild(c) { this.children.push(c); return c; } });
  const zone = { parentNode: { insertBefore(box) { inserted.push(box); } }, nextSibling: null };
  const receipts = [0.2, 0.5, 1.4, 2.5].map((h, i) => {
    const r = el('P'); r.textContent = '事' + i; r.hidden = true;
    const at = String(now - h * hour);
    r.getAttribute = name => name === 'data-passed-at' ? at : null;
    return r;
  });
  const ctx = load({
    Date: FakeDate, Number, Math,
    ansWhen: (iso) => new Date(iso).toISOString().slice(11, 16),
    inYours: () => false,
    setTimeout: (fn, ms) => timers.push(ms),
    document: {
      querySelectorAll: (sel) => sel === '[data-passed-at]' ? receipts : [],
      querySelector: () => null,
      getElementById: () => zone,
      createElement: el
    }
  }, ['paintRecentPasses']);
  ctx.paintRecentPasses();
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].className, 'passed-sum');
  assert.match(inserted[0].children[0].textContent, /^刚通过 3 件\(\d\d:\d\d–\d\d:\d\d\)$/);
  assert.deepEqual(inserted[0].children.slice(1).map(p => p.textContent), ['事0', '事1', '事2']);
  assert.ok(receipts.every(r => r.hidden), '原位痕迹一律不显示');
  assert.equal(Math.round(timers[0] / 60e3), 36, '最早那件满两小时时重排');
  now += 2 * hour;
  ctx.paintRecentPasses();
  assert.equal(inserted.length, 1, '全部满两小时后不再出这一行');
});

test('刚通过明细显示行标题，旧留痕和空标题沿用卡问题', () => {
  const now = Date.parse('2026-12-04T14:30:00+08:00');
  const receipts = ['月度导出加上核对汇总', null, '  '].map((title, i) => ({
    textContent: ['这份样例可以验收了吗？', '旧卡问题', '无标题的卡问题'][i],
    getAttribute(name) {
      return name === 'data-passed-at' ? String(now - (i + 1) * 1000) : title;
    }
  }));
  const el = () => ({ children: [], appendChild(child) { this.children.push(child); } });
  let details;
  const zone = { parentNode: { insertBefore(box) { details = box; } } };
  const ctx = load({
    Date: class extends Date { static now() { return now; } },
    ansWhen: () => '14:29',
    setTimeout() {},
    document: {
      querySelectorAll: selector => selector === '[data-passed-at]' ? receipts : [],
      querySelector: () => null,
      getElementById: () => zone,
      createElement: el
    }
  }, ['paintRecentPasses']);
  ctx.paintRecentPasses();
  assert.deepEqual(details.children.slice(1).map(row => row.textContent),
    ['月度导出加上核对汇总', '旧卡问题', '无标题的卡问题']);
});

test('补充像同意发送时，只在有收件人的稿卡提醒点选项', async () => {
  const messages = [];
  const context = load({
    document: { activeElement: null }, ansIsAccept: () => false,
    ansSig: (choice, note) => JSON.stringify([choice, note]), ansNow: () => '2026-12-04T18:00:00',
    ansPost: async body => ({ [body.id]: body }), ansAdopt() {}, draftDrop() {},
    ansPaintCard() {}, ansWhen: () => '18:00', ansRefresh() {},
    ansHint: (_, message, alert) => { if (alert) messages.push(message); }
  }, ['ansSave', 'ansSaysSend']);
  vm.runInContext(kit.match(/  var ANS_SEND_NO[^\n]*\n  var ANS_SEND_YES[^\n]*/)[0], context);
  const record = (to, note) => {
    const cd = node('article');
    if (to) cd.setAttribute('data-ask-to', to);
    cd.querySelector = selector => selector === '.otext' ? {} : null;
    return { id: 'ask-asktext1204', cd, note: { value: note }, opts: [{ title: '发出去' }, { title: '再改' }] };
  };
  await context.ansSave(record('', '直接发吧'), true);
  assert.deepEqual(messages, []);
  await context.ansSave(record('样例组', '先别发'), true);
  assert.deepEqual(messages, []);
  await context.ansSave(record('样例组', '直接发吧'), true);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /要发就点上面的「发出去」/);
});

test('要你的空态随静态卡、机器卡和异步投影卡切换', { timeout: 30000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const marker = 'zonefix2x1204';
  const card = id => `<article class="card" data-ack="${id}">
    <div class="body"><div class="top"><h2 class="q">确认测试事项</h2></div></div>
  </article>`;
  const waitingRow = `<div class="zone"><h2>你交代的</h2></div>
    <article class="card" data-ack="ledger"><div class="body"><div class="checks">
      <div class="crow" data-status="waiting-you" data-you="decide" data-ack="r1204-test">
        <span class="mk"></span><span class="txt"><b>选择样例格式</b></span>
      </div>
    </div></div></article>`;
  const board = (content, ledger = '') => `<!doctype html><html lang="zh"><meta charset="utf-8">
    <link rel="stylesheet" href="/kit.css"><main class="wrap">
      <p data-gen="${Math.floor(Date.now() / 1000)}">${marker}</p>
      ${ledger}
      <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
      ${content}
      <div class="empty" id="yours-empty">✅ 此刻没有需要他的</div>
      <div class="empty" id="yours-note">样例核对已取消</div>
      <div class="zone"><h2>排队中的活</h2></div>
      <div class="empty" id="queue-empty">队列为空</div>
    </main><script src="/kit.js"></script></html>`;
  let releaseChild;
  const childReady = new Promise(resolve => { releaseChild = resolve; });
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/own.html') return route.fulfill({ contentType: 'text/html', body: board(card('ask-own')) });
    if (pathname === '/machine.html') return route.fulfill({ contentType: 'text/html', body: board('', waitingRow) });
    if (pathname === '/main.html') return route.fulfill({ contentType: 'text/html', body: board('') });
    if (pathname === '/_children.json') {
      return route.fulfill({ json: { 'main.html': [{ file: 'child.html', title: '测试子板' }] } });
    }
    if (pathname === '/child.html') {
      await childReady;
      return route.fulfill({ contentType: 'text/html', body: board(card('ask-child')) });
    }
    return route.fulfill({ json: {} });
  });
  const placeholder = page.locator('#yours-empty');
  const display = () => placeholder.evaluate(el => getComputedStyle(el).display);
  try {
    await page.goto(`https://${marker}.test/own.html`);
    assert.equal(await page.locator('#zone-要你的 .n').textContent(), '1 件');
    assert.equal(await display(), 'none');
    assert.equal(await page.locator('#queue-empty').isVisible(), true);
    assert.equal(await page.locator('#yours-note').isVisible(), true);

    await page.goto(`https://${marker}.test/machine.html`);
    assert.equal(await page.locator('#ack-rows-on-you').isVisible(), true);
    assert.equal(await page.locator('#zone-要你的 .n').textContent(), '1 件');
    assert.equal(await display(), 'none');

    const requestedChild = page.waitForRequest(req => req.url().includes('/child.html?proj=1'));
    await page.goto(`https://${marker}.test/main.html`);
    await requestedChild;
    assert.equal(await page.locator('#zone-要你的 .n').textContent(), '0 件');
    assert.notEqual(await display(), 'none');
    assert.equal(await placeholder.isVisible(), true);
    releaseChild();
    await page.locator('[data-proj-from="测试子板"][data-ack="ask-child"]').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#zone-要你的 .n').textContent(), '1 件');
    assert.equal(await display(), 'none');
    assert.deepEqual(errors, []);
  } finally {
    releaseChild();
  }
});

test('首屏进展:现状刚改的露在「最近的进展」,其余和做完的默认收起、点开能看', { timeout: 60000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const marker = 'rotfix1205';
  const stamp = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  const md = ms => { const d = new Date(ms); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const now = new Date(2026, 11, 14, 14, 30, 0).getTime(), H = 36e5;
  const row = (ack, st, at, title, why) => `<div class="crow" data-status="${st}" data-ack="${ack}" data-eta="${md(now + 864e5)}" data-you="wait"
    data-fp0="${stamp(now - 5 * 864e5)}" data-upd="${stamp(at)}" data-txt-at="${stamp(at)}"><span class="mk"></span><span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const board = fresh => {
    const rows = [];
    if (fresh) rows.push(row('r1205-0new', 'doing', now - 10 * 60e3, `刚改的事 ${marker}`, '现状:接口已改好。下一步:明天换上'));
    for (let i = 0; i < 7; i++) rows.push(row(`r1205-old${i}`, 'doing', now - (8 + i) * H, `早先的事${i} ${marker}`, '现状:在跑。下一步:明天看结果'));
    rows.push(row('r1205-done', 'done', now - 5 * 60e3, `做完的事 ${marker}`, '已做完'));
    return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>测试 状态板</title>
    <link rel="stylesheet" href="/kit.css"><main class="wrap">
      <p data-gen="${Math.floor(now / 1000)}">${marker}</p>
      <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
      <div class="empty" id="yours-empty">✅ 此刻没有需要他的</div>
      <div class="zone"><h2>你交代的</h2></div>
      <article class="card" data-ack="ledger"><div class="body"><div class="checks">${rows.join('\n')}</div></div></article>
      <div class="zone"><h2>排队中的活</h2></div>
      <div class="empty" id="queue-empty">队列为空</div>
    </main><script src="/kit.js"></script></html>`;
  };
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  await page.addInitScript(fixed => {
    const OrigDate = Date;
    function FixedDate(...args) {
      if (!(this instanceof FixedDate)) return new OrigDate(fixed).toString();
      return args.length ? new OrigDate(...args) : new OrigDate(fixed);
    }
    FixedDate.prototype = OrigDate.prototype;
    FixedDate.now = () => fixed;
    FixedDate.parse = OrigDate.parse;
    FixedDate.UTC = OrigDate.UTC;
    window.Date = FixedDate;
  }, now);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/fresh.html') return route.fulfill({ contentType: 'text/html', body: board(true) });
    if (pathname === '/quiet.html') return route.fulfill({ contentType: 'text/html', body: board(false) });
    return route.fulfill({ json: {} });
  });
  // 计算态:元素真被画出来(不在收起的 details / display:none 里),且落在首屏
  const shown = sel => page.locator(sel).first().evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.checkVisibility({ checkVisibilityCSS: true }) && r.height > 0 && r.top < innerHeight && r.bottom > 0;
  });
  const visibleByText = text => page.evaluate(([text]) => Array.from(document.querySelectorAll('a.fsx-row, .crow'))
    .filter(el => el.textContent.includes(text) && el.checkVisibility({ checkVisibilityCSS: true })).length, [text]);

  await page.goto(`https://${marker}.test/fresh.html`);
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  // 1207 readable:刚改的那件排第一、首屏看得见;不再顶「新进展 · HH:MM」胶囊(最近一次的钟点只在头部说一次)
  assert.equal(await shown('#fsx-host-digest a.fsx-row'), true, '刚改的那件首屏看得见');
  assert.match(await page.locator('#fsx-host-digest a.fsx-row').first().textContent(), /刚改的事/);
  assert.equal(await page.locator('#fsx-host-digest .fsx-dg-new, #fsx-host-digest a.fsx-row .nx-tag:not(.fsx-dg-st), #fsx-host-digest .nx-tag.nx-red').count(), 0, '不红的行只有灰的状态字,不出别的胶囊(1207 复核 ②)');
  assert.doesNotMatch(await page.locator('#fsx-host-digest .fsx-list').innerText(), /新进展/);
  // 1207:头部只留一句(没有标红的 ⇒「没有等你的、也没有过了预计的事」(1207 复核起)+ 最近一次进展的钟点),不再并列 6 个数
  assert.match(await page.locator('.fsx-dg-say').textContent(), /^没有等你的、也没有过了预计的事,最近一次进展在今天 \d\d:\d\d。$/);
  assert.equal(await page.locator('#fsx-host-digest .fsx-num').count(), 0, '块头不再放大数字');
  assert.doesNotMatch(await page.locator('#fsx-host').innerText(), /真卡着|观察中|在推进的/, '首屏(看得见的字)不出现计数术语');
  // 1207:露 7 件(1 件新进展 + 6 件最近动过的),其余 1 件收在唯一一层「其余 N 件」里;原来三块只藏不画
  assert.equal(await page.locator('#fsx-host-digest a.fsx-row').count(), 7);
  assert.equal(await visibleByText('早先的事6'), 0, '没露出来的默认收起');
  assert.equal(await shown('.fsx-dg-rest-h'), true);
  assert.match(await page.locator('.fsx-dg-rest-h').textContent(), /^其余 1 件 ▸$/);
  assert.equal(await page.locator('#fsx-host-doing').evaluate(el => el.checkVisibility({ checkVisibilityCSS: true })), false);
  await page.locator('.fsx-dg-rest-h').click();
  assert.ok(await visibleByText('早先的事6') >= 1, '点开「其余」一次就能看,不用再点第二层');
  assert.equal(await page.locator('#fsx-host-doing').evaluate(el => el.checkVisibility({ checkVisibilityCSS: true })), false, '原来三块只藏不画');
  assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('.fsx-dg-rest-l button, .fsx-dg-rest-l .fsx-more'))
    .filter(el => el.checkVisibility({ checkVisibilityCSS: true })).length), 0, '「其余」里面没有第二层折叠');
  assert.doesNotMatch(await page.locator('#fsx-host').innerText(), /真卡着|观察中/, '点开后的块头也是人话');
  // 做完的:不进首屏,默认收在台账里,点开台账能看
  assert.equal(await page.locator('#fsx-host').evaluate(el => el.textContent.includes('做完的事')), false);
  const doneRow = page.locator('.crow[data-ack="r1205-done"]');
  assert.equal(await doneRow.evaluate(el => el.checkVisibility({ checkVisibilityCSS: true })), false, '做完的默认折叠');
  await page.locator('#fsx-ledger > summary').click();
  // 台账里做完的行再收在「做完的」抽屉里(0918):逐层点开它外面还收着的折叠,像他点的那样点 summary
  for (let i = 0; i < 4; i++) {
    const closed = await doneRow.evaluate(el => { const d = el.parentElement && el.parentElement.closest('details:not([open])'); if (!d) return null; d.setAttribute('data-t-open', '1'); return true; });
    if (!closed) break;
    await page.locator('details[data-t-open="1"]:not([open]) > summary').first().click();
    await page.evaluate(() => document.querySelectorAll('[data-t-open]').forEach(d => d.removeAttribute('data-t-open')));
  }
  assert.equal(await doneRow.evaluate(el => el.checkVisibility({ checkVisibilityCSS: true })), true, '点开台账能看做完的');

  // 3 小时内一件没动 ⇒ 照实写,列表仍露最近的几件(标钟点,不标「新进展」)
  await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
  await page.goto(`https://${marker}.test/quiet.html`);
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  assert.match(await page.locator('.fsx-dg-say').textContent(), /^没有等你的、也没有过了预计的事,最近一次进展在(?:今天|昨天) \d\d:\d\d。$/);
  assert.equal(await page.locator('#fsx-host-digest .fsx-dg-new').count(), 0);
  assert.equal(await shown('#fsx-host-digest a.fsx-row'), true);
  assert.deepEqual(errors, []);
});

// ⭐ 1205 他说的排最前 + 一批验收卡合成一张(hisfirst1205)。全取计算态:checkVisibility、视口位置、getComputedStyle。
function hf1205Setup() {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return null;
  }
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const p = n => String(n).padStart(2, '0');
  const stamp = ms => { const d = new Date(ms); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
  const md = ms => { const d = new Date(ms); return `${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const hm = ms => { const d = new Date(ms); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
  const shell = (yours, rows, now) => `<!doctype html><html lang="zh"><meta charset="utf-8"><title>测试 状态板</title>
    <link rel="stylesheet" href="/kit.css"><main class="wrap">
      <p data-gen="${Math.floor(now / 1000)}">hisfirst1205</p>
      <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
      ${yours}
      <div class="empty" id="yours-empty">✅ 此刻没有需要他的</div>
      <div class="zone"><h2>你交代的</h2></div>
      <article class="card" data-ack="ledger"><div class="body"><div class="checks">${rows.join('\n')}</div></div></article>
      <div class="zone"><h2>排队中的活</h2></div>
      <div class="empty" id="queue-empty">队列为空</div>
    </main><script src="/kit.js"></script></html>`;
  return { playwright, css, stamp, md, hm, shell };
}

test('首屏回答卡：红条和进展摘要同数，补卡后显示已回答', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), H = 36e5, D = 864e5;
  const titles = ['12-08 18:2x 你问：旧版重启更新为什么没生效', '你 12-08 问 导出怎么恢复', '你问: 同步为什么卡住', '你问：第四件'];
  const ids = titles.map((_, i) => 'r1208-q' + i);
  const questions = titles.map((title, i) => `<div class="crow" id="row-${ids[i]}" data-status="doing" data-ack="${ids[i]}"
    data-created="${stamp(now - 3 * H)}" data-upd="${stamp(now - H)}" data-txt-at="${stamp(now - H)}" data-eta="${md(now + D)}">
    <span class="mk"></span><span class="txt"><b>${title}</b><span class="why">现状:在查重启更新的原因。下一步:交复测结果。</span></span></div>`);
  const card = `<article class="card" data-ack="ask-1208abcd" data-since="${stamp(now)}" data-accept="1" data-asked="1" data-accept-rows="${ids[0]}">
    <div class="body"><div class="top"><h2 class="q">旧版重启更新的答案</h2></div>
    <div class="checks"><div class="crow"><span class="mk"></span><span class="txt"><b>看完这条回答</b>
    <div class="opts"><div class="opt" data-val="通过"><b>看过了</b></div></div></span></div></div></div></article>`;
  const board = (missing, { answered = false, line = '更新线', late = false } = {}) => {
    const rows = late ? [questions[0].replace(`data-eta="${md(now + D)}"`, `data-eta="${md(now - D)}"`)] : questions;
    const stamp = `<span hidden data-first-screen-waits="{}" data-unanswered-questions='${JSON.stringify(missing)}'></span>`;
    return shell(answered ? card : '', rows, now).replace('<title>测试 状态板</title>', `<title>${line} 状态板</title>`)
      .replace('<main class="wrap">', '<main class="wrap">' + stamp);
  };
  const boards = {
    '/overdue.html': board([ids[0]]),
    '/multiple.html': board(ids),
    '/no-line.html': board([ids[0]], { line: '', late: true }),
    '/answered.html': board([], { answered: true }),
  };
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 900 } });
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (boards[pathname]) return route.fulfill({ contentType: 'text/html', body: boards[pathname] });
    return route.fulfill({ json: {} });
  });
  const alert = page.locator('#fsx-host-unanswered');
  const digest = page.locator('#fsx-host-digest');
  const say = digest.locator('.fsx-dg-say');
  await page.goto('https://asked.test/overdue.html');
  assert.equal(await alert.locator('a').textContent(), '你问的「旧版重启更新为什么没生效」过了 2 小时还没给你答案 · 不用你动手,这条线在补');
  assert.ok(await alert.locator('.fsx-m-red').isVisible());
  assert.match(await say.textContent(), /^你问的 1 件还没给你答案\(见上方红条\)。没有过了预计的事/);
  assert.doesNotMatch(await say.textContent(), /没有等你的/);

  await page.goto('https://asked.test/multiple.html');
  assert.equal(await alert.locator('div.fsx-row').first().textContent(), '你问的 4 件过了 2 小时还没给你答案 · 不用你动手,这条线在补');
  assert.deepEqual(await alert.locator('a').allTextContents(), ['「旧版重启更新为什么没生效」', '「导出怎么恢复」', '「同步为什么卡住」']);
  assert.equal(await alert.locator('div.fsx-row').last().textContent(), '另 1 件在下面');
  assert.match(await say.textContent(), /^你问的 4 件还没给你答案/);

  await page.goto('https://asked.test/no-line.html');
  assert.equal(await alert.locator('a').textContent(), '你问的「旧版重启更新为什么没生效」过了 2 小时还没给你答案');
  assert.match(await say.textContent(), /^你问的 1 件还没给你答案\(见上方红条\)。先看「/);
  assert.doesNotMatch(await say.textContent(), /没有等你的/);

  await page.goto('https://asked.test/answered.html');
  assert.equal(await alert.count(), 0);
  assert.equal(await digest.locator('a[href="#row-r1208-q0"] .fsx-dg-now').textContent(), '在查重启更新的原因 · 已回答,等你看');
  assert.match(await say.textContent(), /已回答,等你看/);
  assert.doesNotMatch(await say.textContent(), /要你验收/);
});

test('他说的排最前:他亲口说的行排在「最近的进展」首位;没过预计、不要他动手的不标红(1207)', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, hm, shell } = s;
  const now = Date.now(), H = 36e5;
  const row = (ack, at, created, title, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + 864e5)}" data-you="wait"
    data-created="${stamp(created)}" data-fp0="${stamp(created)}" data-upd="${stamp(at)}" data-txt-at="${stamp(at)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">现状:在做。下一步:明天交</span></span></div>`;
  const rows = [
    row('r1205-fresh', now - 2 * 60e3, now - 3 * 864e5, '最新动过的别的事 hisfirst1205'),
    row('r1205-asked', now - 4 * H, now - 5 * H, '快速模式现在关了吗 hisfirst1205', 'data-asked="1"'),
    row('r1205-said', now - 20 * 60e3, now - 30 * 60e3, `${hm(now - 30 * 60e3).slice(0, 4)}x 你说:刚交代的事 hisfirst1205`),
    row('r1205-carded', now - 4 * H, now - 6 * H, '你问:已挂回答卡的事 hisfirst1205', 'data-asked="1"'),
  ];
  for (let i = 0; i < 6; i++) rows.push(row(`r1205-o${i}`, now - (10 + i) * 60e3, now - 9 * 864e5, `别的线上的事${i} hisfirst1205`));
  const card = `<article class="card" data-ack="ask-hf1205c" data-since="${stamp(now - H)}" data-accept="1" data-asked="1" data-done-state="done">
    <div class="body"><div class="top"><h2 class="q">已挂回答卡的事</h2><a href="#row-r1205-carded">那一行</a>
    <div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts">
    <div class="opt" data-val="通过"><b>看过了</b></div><div class="opt" data-val="不通过"><b>没答到点上</b></div></div></span></div></div></div></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/his.html') return route.fulfill({ contentType: 'text/html', body: shell(card, rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://hisfirst1205.test/his.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const digest = await page.evaluate(() => Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row'))
    .filter(a => a.checkVisibility({ checkVisibilityCSS: true }))
    .map(a => { const r = a.getBoundingClientRect(), tag = a.querySelector('.nx-tag');
      const probe = document.createElement('span'); probe.style.color = 'var(--crit)'; document.body.appendChild(probe);
      const crit = getComputedStyle(probe).color; probe.remove();
      const when = a.querySelector('.fsx-dg-when');
      return { text: a.textContent, tag: tag ? tag.textContent : '', when: when ? when.textContent : '', top: r.top, onScreen: r.height > 0 && r.top < innerHeight && r.bottom > 0,
        tagRed: !!tag && getComputedStyle(tag).color === crit && tag.checkVisibility({ checkVisibilityCSS: true }) }; }));
  // ① 他说的 3 行排在最前(哪怕「最新动过的别的事」2 分钟前刚动、比它们都新)
  assert.ok(digest.length <= 7, '总露出不超过 7 行');
  assert.match(digest[0].text, /快速模式现在关了吗/, '说了超过 2 小时、没挂卡的那件排第一');
  assert.ok(digest[0].top < digest[1].top && digest[0].onScreen);
  const firstOther = digest.findIndex(x => /最新动过的别的事|别的线上的事/.test(x.text));
  assert.equal(firstOther, 2, '他说的(没挂卡的)2 件都排在别的行前面');
  // ② 1207:说了超过 2 小时没卡、但没过预计也不要他动手 ⇒ 不标红、不出标签,只在事名后一个日期小灰字(1207 复核五轮 ③:不写「你问」署名、不写钟点);
  //    不再有「你 X 问的,还没结论」前缀(12-07 示例-选品 7 行全红、客户项目甲-总控 前缀占半行)
  assert.equal(digest[0].tag, '', '他问的行:没在等谁、没卡、没过预计 ⇒ 不出标签(1207 复核四轮 ①:不从 data-status 推「在修」)');
  assert.match(digest[0].when, /^\d\d-\d\d$/);
  assert.equal(digest.some(x => /你问|你说/.test(x.when)), false, '行尾不出「你问 / 你说」署名');
  assert.equal(digest[0].tagRed, false, '没过预计、不要他动手的不标红');
  assert.equal(digest.some(x => /还没结论/.test(x.text)), false, '不再写「还没结论」');
  // ③ 刚说的(半小时)和已挂回答卡的:排在前面但不标红
  const said = digest.find(x => /刚交代的事/.test(x.text));
  assert.equal(said.when, '', '1207 复核四轮 ⑧:「你说」行上没有字段,标题写了也不标'); assert.equal(said.tagRed, false);
  // 已挂回答卡的那件:不标「还没结论」(它在「要你做的」里等他看回答,不在进展里重复)
  assert.equal(digest.some(x => /已挂回答卡的事/.test(x.text) && /还没结论/.test(x.tag)), false);
  assert.match(await page.locator('.fsx-dg-say').textContent(), /^上面有 1 件要你看。没有过了预计的事/);
  // ④ 台账那一行是人话
  assert.match(await page.locator('#fsx-ledger > summary').textContent(), /^全部台账 10 件，其中做完 0 件$/);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 「最近的进展」一眼读得懂(recent1207):头部一句、红只给要他动手 / 过了预计、每行一句「现状 · 等谁」(没写就写「没写现状」)、其余只一层。全取计算态。
test('recent1207 最近的进展:头部一句话,红只给要你动手和过了预计,没写现状照实写,其余只一层', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), H = 36e5, D = 864e5;
  const row = (ack, st, eta, title, why, extra = '') => `<div class="crow" data-status="${st}" data-ack="${ack}" data-eta="${md(eta)}" ${/data-you=/.test(extra) ? '' : 'data-you="wait"'}
    data-created="${stamp(now - 3 * D)}" data-fp0="${stamp(now - 3 * D)}" data-upd="${stamp(now - H)}" data-txt-at="${stamp(now - H)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const rows = [
    // 没写现状:正文是一段流水,只有在等谁 ⇒ 显示「没写现状 · 在等 …」,不截「报告已入资产仓」那半句;他问过 3 天、没挂卡,但没过预计 ⇒ 不红
    row('r1207-nonow', 'blocked', now + D, '游戏机备货天数改 7 天 recent1207',
      '同事 12-05 回了电池容量,三处对不上;报告已入资产仓。还差她确认哪个对', 'data-asked="1" data-wait-for="同事确认电池容量"'),
    // 过了预计:预计是昨天 ⇒ 红「过了预计 1 天」,现状取「现状:」那栏
    row('r1207-late', 'doing', now - D, '接口改造 recent1207', '现状:接口改好了,在等部署。下一步:明天看结果。要你:不用。'),
    // 要他动手:标着要你做 ⇒ 红「要你做」,等谁写「等你」
    row('r1207-you', 'doing', now + D, '要你签字的事 recent1207', '现状:草稿写好了。下一步:你签了就发。要你:看一眼草稿。', 'data-you="do"'),
  ];
  for (let i = 0; i < 8; i++) rows.push(row(`r1207-o${i}`, 'doing', now + D, `别的事${i} recent1207`, '现状:在跑。下一步:明天看结果'));
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/r.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    if (pathname === '/late-with-card.html') {
      const card = '<article class="card" data-ack="ask-late-other"><div class="body"><h2 class="q">你要选哪一项？</h2></div></article>';
      return route.fulfill({ contentType: 'text/html', body: shell(card, [rows[1]], now) });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('https://recent1207.test/r.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const got = await page.evaluate(() => {
    const probe = document.createElement('span'); probe.style.color = 'var(--crit)'; document.body.appendChild(probe);
    const crit = getComputedStyle(probe).color; probe.style.color = 'var(--warn)'; const warn = getComputedStyle(probe).color; probe.remove();
    return Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
      const tag = a.querySelector('.nx-tag'), sub = a.querySelector('.fsx-dg-now'), tc = tag && tag.checkVisibility({ checkVisibilityCSS: true }) ? getComputedStyle(tag).color : '';
      return { text: a.textContent, tag: tag ? tag.textContent : '', sub: sub ? sub.textContent : '', red: tc === crit, late: tc === warn };
    });
  });
  // ① 头部只一句:最该看的那件(要你动手排在过了预计前面)+ 标红件数;没有大数字
  // 1207 复核四轮 ②:「要你签字的事」行上 data-you=do 但「要你的」里没有挂它的卡 ⇒ 不算等你、不红;只剩过了预计那件红
  // 1208 冷读:过了预计不要他动手 ⇒ 头部先说「没有等你的」,写明不用你动手;不再叫「标红」
  assert.equal(await page.locator('.fsx-dg-say').textContent(), '上面有 1 件要你看。先看「接口改造 recent1207」:过了预计 1 天,不用你动手,到点机器会催这条线。');
  assert.equal(await page.locator('#fsx-host-digest .fsx-num').count(), 0);
  // ② 红只给要你动手 + 过了预计:恰好 2 行红,且就是那两行
  assert.deepEqual(got.filter(x => x.late).map(x => x.tag), ['过了预计 1 天'], '琥珀的只有过了预计那件,标签直接写过了几天');
  assert.deepEqual(got.filter(x => x.red), [], '1208:过了预计不再用和「等你」同一种红');
  const nonow = got.find(x => /游戏机备货天数/.test(x.text));
  assert.ok(nonow, '他问过的那件露在首屏');
  assert.equal(nonow.red, false, '他问过、没过预计、不要他动手 ⇒ 不红');
  // ③ 每行下面那句 = 「现状:」那栏 · 等谁;没写现状照实写,不截正文
  assert.equal(nonow.sub, '同事 12-05 回了电池容量,三处对不上;报告已入资产仓', '没写「现状:」栏 ⇒ 取正文第一整句(12-07 基建板「没写现状」坏例)');
  assert.equal(nonow.tag, '等同事确认电池容量', '在等的短 ⇒ 整个放进标签,尾巴不再说一遍');
  assert.equal(got.find(x => /接口改造/.test(x.text)).sub, '接口改好了,在等部署');
  const you = got.find(x => /要你签字/.test(x.text));
  assert.equal(you.sub, '草稿写好了', '没挂卡 ⇒ 不写「要你做」');
  assert.equal(you.tag, ''); assert.equal(you.red, false);
  assert.equal(got.some(x => /^(?:报告已入资产仓|三处对不上)/.test(x.sub)), false, '取整句,不从中间截半句');
  // ④ 其余只一层:一个按钮,点开一次全露,里面没有第二层折叠
  const restN = 11 - got.length;
  assert.equal(await page.locator('.fsx-dg-rest-h').textContent(), `其余 ${restN} 件 ▸`);
  await page.locator('.fsx-dg-rest-h').click();
  assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('.fsx-dg-rest-l a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).length), restN);
  assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('.fsx-dg-rest-l button, .fsx-dg-rest-l .fsx-more'))
    .filter(el => el.checkVisibility({ checkVisibilityCSS: true })).length), 0);
  await page.goto('https://recent1207.test/late-with-card.html');
  assert.match(await page.locator('.fsx-dg-say').textContent(), /^上面有 1 件要你看。先看「接口改造 recent1207」/);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 读不下去(readable1207):负责人 12-07 17:3x 看 示例-运维 首屏「可读性很差……一旦差了以后,我就不想去看这些内容」。
//   锁住:① 事名剥掉「经 X 线#编号:」「经 X(群 16:42):」;只有出处 ⇒ 写原因不写编号 ② 每行一句结论,不两行截「…」;长现状取第一句 / 冒号前的结论
//   ③ 没有「新进展」胶囊 ④ 不对他显示「没写现状」:没写 ⇒ 状态(在等 / 下一步)⑤ 在等自己的 AI 帮手不写「本线派的 Codex」⑥「急报(…):现状:」也认得出现状
//   ⑦ 没标「现状:」但写成「结果。下一步:…」(--say 说明的写法)⇒ 第一句就是现状。
test('readable1207 最近的进展:事名不只剩出处编号,每行一句结论不截半句,没有新进展胶囊和没写现状', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5;
  const row = (ack, mins, title, why, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait"
    data-created="${stamp(now - 3 * D)}" data-fp0="${stamp(now - 3 * D)}" data-upd="${stamp(now - mins * 60e3)}" data-txt-at="${stamp(now - mins * 60e3)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const rows = [
    row('rd-src', 1, '经 AI平台 v2.4 线#3b71:写店慢根治单四项检查被环境挂,要补跑时间并清锁 readable1207',
      '现状:查清那 6 次失败都卡在拉代码,是 16:2x 杭州挤满时被打断的作业留下的 Git 锁文件,08:59Z 前已自己解开,格子已正常跑完一份;其余格子扫过无残留。下一步:今天派人加自动清锁',
      'data-eta-what="本线今天派人让格子每次开工前自动清旧锁"'),
    row('rd-grp', 2, '经 消息分发员(服务器/CI运维群 16:42):团队美国 VPN 很慢 readable1207', '现状:没断,一直连得上;16:37–16:41 打开网页要 10–11 秒,16:49 已回到约 1.2 秒,慢是杭州整机被挤满拖的。下一步:晚上再看'),
    row('rd-only', 3, '经 AI平台 v2.4 线#3b71', '已回 AI平台,对方说今晚改。下一步:明天看'),   // 没标「现状:」:--say 写法「先写结果，再写下一步:」
    row('rd-colon', 4, '杭州晚高峰内存挤满 readable1207', '现状:返工版已推上:后端单测在杭州拆成两片(各约 1 分钟测试),字体安装改成缓存,时限仍 10 分钟、仍只落杭州,测试数 8191 条一条不少;正在跑 CI。下一步:明天合',
      'data-wait-for="本线派的 Codex 在改杭州重活最多 3 份(12-07 15:0x 开工)"'),
    row('rd-src2', 5, '合并别再拖慢上线 readable1207', '经 示例-基建 17:1x 急报(15 个自动合并 PR 卡着):现状:格子都在线,最老排队约 40 分钟。下一步:明天看高峰'),
    row('rd-nonow', 6, '电池容量核对 readable1207', '同事 12-05 回了电池容量,三处对不上;报告已入资产仓。', 'data-eta-what="本线今天派人核对三处容量"'),
    row('rd-stamp', 7, '高峰排队 readable1207', '现状:12-07 15:3x CI 高峰排队最久约 26 分钟,无卡死。下一步:明天看'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });   // 他在约 460 宽的侧栏里看
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/rd.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://readable1207.test/rd.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const got = await page.evaluate(() => Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
    const name = a.querySelector('.nx-t'), sub = a.querySelector('.fsx-dg-now'), st = a.querySelector('.fsx-dg-st');
    const cut = el => !!el && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
    const bare = name ? name.cloneNode(true) : null; if (bare) bare.querySelectorAll('.fsx-dg-st, .fsx-dg-when').forEach(x => x.remove());   // 事名本身:去掉状态字和「经 X / 你问」小灰字
    return { name: bare ? bare.textContent : '', src: (a.querySelector('.fsx-dg-when') || {}).textContent || '', sub: sub ? sub.textContent : '', cut: cut(name) || cut(sub),
      tags: a.querySelectorAll('.nx-tag:not(.fsx-dg-st), .nx-tag.nx-red').length };
  }));
  const by = k => got.find(x => x.name.includes(k) || x.sub.includes(k));
  assert.equal(got.length, rows.length);
  // ① 事名:出处整段剥掉;只有出处 ⇒ 写原因,不露编号
  assert.match(by('写店慢根治单').name, /^写店慢根治单四项检查被环境挂/);
  assert.match(by('团队美国 VPN').name, /^团队美国 VPN 很慢/);
  assert.equal(got.some(x => /^经 |#3b71|消息分发员/.test(x.name)), false, `事名不剩出处编号:${got.map(x => x.name).join(' | ')}`);
  assert.equal(by('转来的事').name, 'AI平台 转来的事(标题没写是哪件)');
  assert.equal(by('团队美国 VPN').src, '经 消息分发员', '出处剥出事名后,在事名后面用小灰字「经 X」说一次(1207 复核 ③)');
  // ② 一句结论,整句不截(没有「…」、没有被 CSS 藏掉的字)
  assert.equal(got.some(x => x.cut || /…$/.test(x.sub)), false, '没有被截的行');
  assert.equal(by('团队美国 VPN').sub, '没断,一直连得上');                       // 长现状 ⇒ 第一句
  assert.equal(by('杭州晚高峰').sub, '返工版已推上 · AI 帮手在改杭州重活最多 3 份');   // 冒号前那半句结论 + 等 AI 帮手
  assert.equal(by('合并别再拖慢').sub, '格子都在线,最老排队约 40 分钟');             // 「急报(…):现状:」认得出
  assert.equal(by('高峰排队').sub, 'CI 高峰排队最久约 26 分钟,无卡死');              // 打头的记账时刻去掉
  assert.equal(by('转来的事').sub, '已回 AI平台,对方说今晚改');                    // 没标「现状:」、第一句紧跟「下一步:」⇒ 那一句(board.py 同判)
  // ④ 没写「现状:」⇒ 取正文第一整句(12-07 急修的兜底,board.py _row_now_read 同判);现状太长取不出一句 ⇒ 只出状态;都不出「没写现状」
  assert.equal(by('电池容量核对').sub, '同事 12-05 回了电池容量,三处对不上;报告已入资产仓');
  // 1207 复核三轮:现状栏第一句超 60 字 ⇒ 取完整分句凑到 60 字内(原来整句不出、只剩下一步;负责人 12-07 18:5x「那等于没有意义」)
  assert.equal(by('写店慢根治单').sub, '查清那 6 次失败都卡在拉代码，是 16:2x 杭州挤满时被打断的作业留下的 Git 锁文件，08:59Z 前已自己解开');
  assert.doesNotMatch(await page.locator('#fsx-host').innerText(), /没写现状|新进展|本线派的|Codex/);
  // ③ 不红的行没有胶囊(灰的状态字除外,1207 复核 ②)
  assert.equal(got.reduce((n, x) => n + x.tags, 0), 0);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 客户项目甲-总控 补充(fde1207):负责人 12-07 15:4x「这里面感觉一大堆问题啊……感觉一堆都是 bad case」。
//   ① 头部的数和列表 / 其余同一口径 ② 事名不在时刻冒号处截成「你 12-02 17」③ 现状取整句(分号不截)④ 等日子 / 观察中的不红 ⑤ 没有「你 X 问的」前缀
test('fde1207 最近的进展:件数同口径、事名不截半截、现状整句、等日子不红', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), H = 36e5, D = 864e5;
  const row = (ack, st, eta, title, why, extra = '') => `<div class="crow" data-status="${st}" data-ack="${ack}" data-eta="${md(eta)}" data-you="wait"
    data-created="${stamp(now - 3 * D)}" data-fp0="${stamp(now - 3 * D)}" data-upd="${stamp(now - H)}" data-txt-at="${stamp(now - H)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const rows = [
    // ② + ③:标题是「经 X 线：你 MM-DD HH:Mx 问「…」」、没给 --name;现状里带分号
    row('f1207-name', 'doing', now + D, '经 AI Harness v3.5 线：你 12-02 17:4x 问「客户项目甲 录像怎么从 WiFi 电脑传到服务器」 fde1207',
      '现状:录像传服务器已通；剩最后一步验收。下一步:明天看。', 'data-asked="1"'),
    // ④ 在等一个还没到的日子,预计日却写早了(昨天)⇒ 不红
    row('f1207-date', 'doing', now - D, '日报定时发 fde1207', '现状:工作日 18 时定时发。下一步:到点核群回执。', `data-wait-for="日子:${md(now + 2 * D)} 核第一份日报"`),
    // ④ 观察中(卡着、等日子、预计还没到)⇒ 不红
    row('f1207-obs', 'blocked', now + 2 * D, '稳定运行观察 fde1207', '现状:已上线,看三天。下一步:到点核。', `data-wait-for="日子:${md(now + 2 * D)} 核三天数据"`),
    // 真过了预计(没在等日子)⇒ 红,给头部的数一个对照
    row('f1207-late', 'doing', now - 2 * D, '过了预计的事 fde1207', '现状:还在改。下一步:今天交。'),
    // ③ 没有「下一步:」栏 ⇒ 现状到那句句号为止,分号不截
    row('f1207-semi', 'doing', now + D, '只写了现状的事 fde1207', '现状:接口已通；页面在改。后面是细节流水。'),
    // ② 「你交代的（日子 钟点）：」也是出处,剥干净;「你说的那个…」是事情本身,不剥
    row('f1207-jd', 'doing', now + D, '你交代的（12-04 17:0x）：读会议妙记并转给相关线 fde1207', '现状:读完了。下一步:转给相关线。'),
    row('f1207-sd', 'doing', now + D, '你说的那个开关要默认关 fde1207', '现状:改好了。下一步:换上。'),
    // 1208:机器报警行(ntc-,要你:不用)预计日已过 ⇒ 不红;在等的日子早于预计日(挪预计日漏改)⇒ 按预计日判,不红
    row('ntc-f1208-alarm', 'todo', now - D, '板上回答转给各线时连续出错 fde1207', '现状:叫醒连出错 2 轮,没有回答丢。下一步:机器复核。要你:不用。'),
    row('f1208-stale', 'watch', now + 3 * D, '攒满一周再比 fde1207', '现状:在攒数据。下一步:到点比。', `data-wait-for="日子:${md(now - 2 * D)} 要攒满一周"`),
  ];
  for (let i = 0; i < 7; i++) rows.push(row(`f1207-o${i}`, 'doing', now + D, `别的事${i} fde1207`, '现状:在跑。下一步:明天看结果'));
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/f.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://fde1207.test/f.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const read = sel => page.evaluate(sel => {
    const probe = document.createElement('span'); probe.style.color = 'var(--crit)'; document.body.appendChild(probe);
    const crit = getComputedStyle(probe).color; probe.style.color = 'var(--warn)'; const warn = getComputedStyle(probe).color; probe.remove();
    return Array.from(document.querySelectorAll(sel)).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
      const tag = a.querySelector('.nx-tag'), sub = a.querySelector('.fsx-dg-now'), name = a.querySelector('.nx-t');
      const tc = tag && tag.checkVisibility({ checkVisibilityCSS: true }) ? getComputedStyle(tag).color : '';
      // red = 标出来要看的(等你红 / 过了预计琥珀,1208 起两种颜色);crit = 只红那种
      return { text: a.textContent, name: name ? name.textContent.slice(tag ? tag.textContent.length : 0) : '', tag: tag ? tag.textContent : '', sub: sub ? sub.textContent : '',
        red: tc === crit || tc === warn, crit: tc === crit };
    });
  }, sel);
  const vis = await read('#fsx-host-digest a.fsx-row');
  const say = await page.locator('.fsx-dg-say').textContent();
  // ① 同一口径:露出的 + 「其余 N 件」= 在办的总数;头部写的标红件数 = 露出 + 其余里实际标红的行数;没有另一个大数字
  assert.equal(await page.locator('#fsx-host-digest .fsx-num').count(), 0, '不再有和列表对不上的大数字');
  const restText = await page.locator('.fsx-dg-rest-h').textContent();
  const restN = +((/^其余 (\d+) 件/.exec(restText) || [])[1]);
  assert.equal(vis.length + restN, rows.length, `露出 ${vis.length} + 其余 ${restN} 应等于在办 ${rows.length}`);
  await page.locator('.fsx-dg-rest-h').click();
  const restRows = await read('.fsx-dg-rest-l a.fsx-row');
  assert.equal(restRows.length, restN, '「其余 N 件」点开正好 N 行');
  const all = vis.concat(restRows), redAll = all.filter(x => x.red);
  assert.equal(say, `没有等你的;先看「过了预计的事 fde1207」:过了预计 2 天${redAll.length > 1 ? `(过了预计的共 ${redAll.length} 件)` : ''},不用你动手,到点机器会催这条线。`);   // 只 1 件时不另写件数
  assert.equal(all.some(x => x.crit), false, '1208:没有等你的 ⇒ 一行红都没有(过了预计是琥珀)');
  assert.deepEqual(redAll.map(x => x.name.replace(/\s*fde1207[\s\S]*$/, '')), ['过了预计的事'], '只有真过了预计的那件红');
  assert.equal(redAll[0].tag, '过了预计 2 天', '1207 复核四轮 ①:过了预计写在标签上'); assert.equal(redAll[0].sub, '还在改');
  assert.ok(vis.some(x => x.red), '唯一那件红的露在首屏,不折进其余');
  // 1208:机器报警行不红;等的日子早于预计日 ⇒ 不红,尾巴写预计日
  assert.ok(all.some(x => x.text.includes('板上回答转给各线时连续出错')) && !all.find(x => x.text.includes('板上回答转给各线时连续出错')).red, '机器报警行(要你:不用)不红');
  const st8 = all.find(x => x.text.includes('攒满一周再比'));
  assert.ok(st8 && !st8.red && st8.text.includes(md(now + 3 * D).replace(/^0/, '')) && !st8.text.includes(md(now - 2 * D) + ' 再看'), `漏改的旧日子不按它标过期:${st8 && st8.text}`);
  // ② 事名:不截成「你 12-02 17」,不带「经 X 线：」「你 … 问」前缀
  const nm = all.find(x => x.text.includes('录像怎么从'));
  assert.ok(nm, '那一行在');
  assert.doesNotMatch(nm.name, /你 12-02 17|经 AI Harness|^\s*你/, `事名:${nm.name}`);
  assert.match(nm.name, /客户项目甲 录像怎么从 WiFi 电脑传到服务器/);
  assert.match(all.find(x => x.text.includes('读会议妙记')).name, /^读会议妙记并转给相关线 fde1207/);
  assert.match(all.find(x => x.text.includes('那个开关')).name, /^你说的那个开关要默认关 fde1207/);
  // ③ 现状整句:分号不截
  assert.equal(nm.sub, '录像传服务器已通；剩最后一步验收');
  assert.equal(all.find(x => x.text.includes('只写了现状的事')).sub, '接口已通；页面在改');
  // ④ 等日子 / 观察中的不红
  for (const k of ['日报定时发', '稳定运行观察']) assert.equal(all.find(x => x.text.includes(k)).red, false, `${k} 不红`);
  // ⑤ 没有「你 X 问的 / 说的,还没结论」前缀
  assert.equal(all.some(x => /问的|说的|还没结论/.test(x.tag) || /^你 \d|还没结论/.test(x.name)), false);   // 「你说的那个开关」是事名本身,不算前缀
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核二轮(follow1207):独立冷读只看 after 图判四块板都不过,显示层六处:
//   ① 等日子的尾巴统一「M-D 再看:<为什么>」,取不到日子不显示,不连写两个日子 ② 事名前一个状态字(好了 / 在修 / 坏着 / 等你 / 等别人 / 等日子),
//   只由字段推;等你和过了预计红、好了绿、其余灰 ③「你问」只认 data-asked,他交代的写「你说」,别线转来的写「经 X」,取不到不标
//   ④ 同一段 --wait-for 文字紧挨着重复 ⇒「同上」⑤ data-eta-what 停在「你点了当轮…」而行上没有任何字段说要他 ⇒ 不放那句,下一步取正文里最新的
//   ⑥ 头部那句和每一行不矛盾。全取计算态。
test('follow1207 最近的进展:状态字、再看日子、你问你说经 X、同上、旧的要你那句不上首屏、头部不矛盾', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5;
  let k = 0;
  const row = (ack, st, title, why, extra = '', eta = md(now + D)) => `<div class="crow" data-status="${st}" data-ack="${ack}" ${eta ? `data-eta="${eta}"` : ''} ${/data-you=/.test(extra) ? '' : 'data-you="wait"'}
    data-created="${stamp(now - 3 * D)}" data-fp0="${stamp(now - 3 * D)}" data-upd="${stamp(now - (60 - ++k) * 60e3)}" data-txt-at="${stamp(now - (60 - k) * 60e3)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const rows = [
    row('fw-d1', 'blocked', '今晚换版 follow1207', '现状:准备全过。下一步:换上后约你跑一轮', 'data-wait-for="日子:客户 17:30 下班后才能停服换版"'),
    row('fw-d2', 'doing', '建档只让一人审批 follow1207', '现状:代码缺口修好了。下一步:排进下一批', `data-wait-for="日子:${md(now + D)} ${md(now)} 晚上这批换版切完后排下一批"`),
    row('fw-d3', 'blocked', '没写日子的等待 follow1207', '现状:已上线。下一步:到点核', 'data-wait-for="日子:看一周数据"', ''),
    // 1208:预计日和再看的日子同一天(写板端已保证不会早于预计日;早于时按预计日判,见 fde1207 的 f1208-stale)
    row('fw-d4', 'blocked', '再看日子已过 follow1207', '现状:已上线。下一步:到点核', `data-wait-for="日子:${md(now - 2 * D)} 核一次"`, md(now - 2 * D)),
    row('fw-you', 'doing', '港口查询改自己做 follow1207', '现状:两条路都试过了。下一步:你定了就开工', 'data-you="decide"'),
    row('fw-ok', 'doing', '验收中的事 follow1207', '现状:改好了。下一步:等你验收'.replace('等你验收', '交验收')),
    row('fw-other', 'blocked', '等同事报价 follow1207', '现状:问过了。下一步:报价回来就下单', 'data-wait-for="同事回报价"'),
    row('fw-ai', 'doing', '自己的帮手在改 follow1207', '现状:方案定了。下一步:改完合并', 'data-wait-for="本线派的 Codex 在改重活上限"'),
    row('fw-broke', 'blocked', '定时任务一直没跑 follow1207', '现状:查到是机器挂了。下一步:换机器'),
    row('fw-todo', 'todo', '还没开工的事 follow1207', '现状:排好了。下一步:明天开工'),
    row('fw-asked', 'doing', '12-03 你说:字段记了提问 follow1207', '现状:在查。下一步:明天交', 'data-asked="1"'),
    row('fw-asktitle', 'doing', '12-03 你问:标题写问却没记字段 follow1207', '现状:在查。下一步:明天交'),
    row('fw-said', 'doing', '你交代的（12-07）：给同事加两件事 follow1207', '现状:已私信同事。下一步:同事回进度'),
    row('fw-via', 'doing', '经 示例业务-财务 v1.0 线【急#d81e】：核账推送被草稿堵死 follow1207', '现状:草稿已清。下一步:明天看回执'),
    row('fw-stale', 'doing', '旧交付说明还写着要你点 follow1207',
      '12-07 16:09 已按原文私信同事（误发了两遍，内容相同），短信自动发和 AI 打电话这周五前要能用，并问发货监控做到哪。下一步:同事在任务卡上回进度',
      'data-eta-what="本线 12-07 挂发她的原文卡，你点了当轮私信"'),
    row('fw-stale2', 'todo', '只剩旧交付说明 follow1207', '', 'data-eta-what="你点了当轮照办"'),
    row('fw-later', 'doing', '以后才挂卡的事 follow1207', '下一步:周五试跑跑通后我挂卡让你定发送方式', 'data-eta-what="本线周三交第一步"'),
    row('fw-dup1', 'doing', '高峰内存挤满 follow1207', '现状:返工版已推上。下一步:明天合', 'data-wait-for="本线派的 Codex 在改杭州重活最多 3 份"'),
    row('fw-dup2', 'doing', '合并别再拖慢上线 follow1207', '现状:格子都在线。下一步:明天看', 'data-wait-for="本线派的 Codex 在改杭州重活最多 3 份"'),
  ];
  const card = `<article class="card" data-ack="ask-fw1207a" data-since="${stamp(now - 36e5)}" data-accept="1" data-accept-rows="fw-ok">
    <div class="body"><div class="top"><h2 class="q">验收中的事改好了</h2>
    <div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts">
    <div class="opt" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div></div></span></div></div></div></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/fw.html') return route.fulfill({ contentType: 'text/html', body: shell(card, rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://follow1207.test/fw.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const rest = page.locator('.fsx-dg-rest-h');
  if (await rest.count()) await rest.click();
  const read = () => page.evaluate(() => {
    const color = v => { const p = document.createElement('span'); p.style.color = `var(${v})`; document.body.appendChild(p); const c = getComputedStyle(p).color; p.remove(); return c; };
    const crit = color('--crit'), good = color('--good'), ink2 = color('--ink-2'), warn = color('--warn');
    const lists = Array.from(document.querySelectorAll('#fsx-host-digest .fsx-list, .fsx-dg-rest-l .fsx-list'));
    return lists.map(l => Array.from(l.querySelectorAll(':scope > a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
      const st = a.querySelector('.fsx-dg-st'), sub = a.querySelector('.fsx-dg-now'), src = a.querySelector('.fsx-dg-when');
      const c = st ? getComputedStyle(st).color : '';
      return { ack: (a.getAttribute('href') || '').replace(/^#(?:row-|bk-)?/, ''), st: st ? st.textContent : '', tone: !st ? '' : c === crit ? 'red' : c === warn ? 'amber' : c === good ? 'green' : c === ink2 ? 'grey' : c,
        src: src ? src.textContent : '', sub: sub ? sub.textContent : '', red: a.classList.contains('fsx-dg-red'), late: a.classList.contains('fsx-dg-late') };
    }));
  });
  const lists = await read(), all = lists.flat(), by = a => all.find(x => x.ack === a) || assert.fail(`${a} 不在列表里:${all.map(x => x.ack).join(' ')} 头部:${say}`);
  const say = await page.locator('.fsx-dg-say').textContent();
  const today = md(now), tomorrow = md(now + D);
  // ① 等日子:「M-D 再看:为什么」;原文没日子 ⇒ 取预计日;原文以日子打头 ⇒ 不把两个日子连写(今天写成「今天」);两个都没有 ⇒ 不显示这段
  //   1207 复核四轮 ①:「M-D 再看」进标签,尾巴只写为什么
  assert.equal(by('fw-d1').st, `${tomorrow} 再看`); assert.equal(by('fw-d1').sub, '准备全过 · 客户 17:30 下班后才能停服换版');
  assert.equal(by('fw-d2').st, `${tomorrow} 再看`); assert.equal(by('fw-d2').sub, '代码缺口修好了 · 今天晚上这批换版切完后排下一批');
  assert.equal(by('fw-d3').sub, '已上线', '取不到日子 ⇒ 不显示等日子那段'); assert.equal(by('fw-d3').st, '', '取不到日子 ⇒ 不出标签');
  assert.equal(all.some(x => /定了日子|\d{2}-\d{2}\s+\d{2}-\d{2}/.test(x.sub)), false, '没有「定了日子:」,没有两个日子连写');
  // 再看的日子已过 ⇒ 算过了预计(红),否则头部「没有过了预计」和这一行打架
  //   1208 冷读:过了预计不要他动手 ⇒ 琥珀(.fsx-dg-late),不和「等你」同一种红
  assert.equal(by('fw-d4').late, true); assert.equal(by('fw-d4').red, false); assert.equal(by('fw-d4').st, '过了预计 2 天'); assert.equal(by('fw-d4').tone, 'amber');
  assert.equal(by('fw-d4').sub, `已上线 · ${md(now - 2 * D)} 再看:核一次`);
  // ② 标签(1207 复核四轮 ①):只留 等你(有卡)/ 过了预计 N 天 / 等 X(--wait-for)/ MM-DD 再看;从 data-status 推的「在修 / 好了 / 坏着」不出
  //   fw-you 行上 data-you=decide 但「要你的」里没有挂它的卡 ⇒ 不标等你(四轮 ②);fw-ok 挂着验收卡 ⇒ 等你、红
  const want = { 'fw-d1': [`${tomorrow} 再看`, 'grey'], 'fw-d3': ['', ''], 'fw-you': ['', ''], 'fw-ok': ['等你', 'red'], 'fw-other': ['等同事回报价', 'grey'],
    'fw-ai': ['在等', 'grey'], 'fw-broke': ['', ''], 'fw-todo': ['', ''], 'fw-asked': ['', ''] };
  for (const [a, [w, tone]] of Object.entries(want)) assert.deepEqual([by(a).st, by(a).tone], [w, tone], a);
  assert.equal(all.filter(x => x.tone === 'red').every(x => x.red), true, '红字的行就是标红的行');
  // ③ 1207 复核五轮 ③:不写「你问 / 你说」署名;记了 --asked 的只留日期小灰字;别线转来的「经 X」;取不到不标
  assert.match(by('fw-asked').src, /^\d\d-\d\d$/, '字段记了提问 ⇒ 只写日期(不写「你问」)');
  assert.equal(all.some(x => /你问|你说/.test(x.src)), false, '没有一行写「你问 / 你说」署名');
  assert.equal(by('fw-asktitle').src, '', '标题写「你问」但没记 --asked ⇒ 不标');
  assert.equal(by('fw-said').src, '', '1207 复核四轮 ⑧:「你说」没有字段 ⇒ 不标');
  assert.equal(by('fw-ok').sub, '改好了 · 要你验收'); assert.equal(by('fw-ai').sub, '方案定了 · AI 帮手在改重活上限');
  assert.equal(by('fw-via').src, '经 示例业务-财务');
  assert.equal(by('fw-todo').src, '');
  // ④ 同一段等待文字紧挨着 ⇒ 第二行写「同上」
  const L = lists.find(l => l.some(x => x.ack === 'fw-dup2'));
  const i2 = L.findIndex(x => x.ack === 'fw-dup2'), i1 = L.findIndex(x => x.ack === 'fw-dup1');
  assert.equal(Math.abs(i2 - i1), 1, '两行紧挨着');
  const [first, second] = i1 < i2 ? [L[i1], L[i2]] : [L[i2], L[i1]];
  assert.match(first.sub, / · AI 帮手在改杭州重活最多 3 份$/);
  assert.match(second.sub, / · 同上$/);
  // ⑤ 行上没有字段说要他,旧的「你点了当轮…」不上首屏;正文第一整句是现状(去掉打头的记账时刻)
  assert.equal(by('fw-stale').sub, '已按原文私信同事（误发了两遍，内容相同），短信自动发和 AI 打电话这周五前要能用，并问发货监控做到哪');
  assert.equal(by('fw-stale').red, false);
  assert.equal(by('fw-stale2').sub, '', '正文空、预计那句是旧的「你点了」⇒ 不出那句;四轮起也不补 data-status 推的「还没开工」');
  assert.equal(by('fw-later').sub, '下一步:周五试跑跑通后我挂卡让你定发送方式', '「跑通后我挂卡」是以后的打算,照常显示;正文里的下一步先于 data-eta-what(1207 复核 ⑤)');
  // ⑥ 头部和每一行不矛盾:头部点名的就是红行里最该看的那件;没有一行在不红的情况下写着要他
  //   1208 冷读:等你和过了预计分开数 —— 等你 1 件(红),过了预计 1 件另起一句写明不用你动手(琥珀)
  assert.match(say, /^先看「验收中的事 follow1207」:等你验收。另有过了预计 1 件,不用你动手,到点机器会催这条线。$/);
  assert.equal(all.filter(x => x.red).length, 1); assert.equal(all.filter(x => x.late).length, 1);
  for (const x of all) if (!x.red) assert.doesNotMatch(x.sub, /你点|要你|等你/, `${x.ack} 不红却写着要他:${x.sub}`);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核三轮 ④ 全机核对:第一句超 60 字的行原来整句不出(只剩「还没开工 / 下一步」),急修后又整句原样放(三四行)。
//   ⇒ 冒号前是结论的取冒号前;否则按逗号取完整分句凑到 60 字内;复述他原话「你 15:5x 说「…」，」不算结论。都不截半句、不加「…」
test('longgist1207 第一句太长 ⇒ 取完整分句,不空着也不整段放', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5;
  let k = 0;
  const row = (ack, why, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait" ${extra}
    data-created="${stamp(now - D)}" data-fp0="${stamp(now - D)}" data-upd="${stamp(now - (30 - ++k) * 60e3)}" data-txt-at="${stamp(now - (30 - k) * 60e3)}"><span class="mk"></span>
    <span class="txt"><b>${ack} longgist1207</b><span class="why">${why}</span></span></div>`;
  const rows = [
    row('lg-colon', '12-07 18:55 起步包做好:29 个文件,含总规则、七个岗位各自的说明和记忆、交接和检查点两个技能、同事信箱约定、统一清单、配置示例、五步安装说明;本机实测派活都走通'),
    row('lg-semi', '某店乙 8 个品佣金已降好，表里目标也改好并核对；某店甲 同款 5 个佣金比新目标高，今晚对齐会列出来问你；3 个提价在平台审核'),
    row('lg-quote', '你 15:5x 说「那就给他单独开个账号吧，速度搞完」，香港专用收件账号已开通：只能往净利润那一个文件夹写月合计，用本机钥匙试过，其他命令一律被拒'),
    row('lg-wait', '还没开工', 'data-wait-for="16:37 Codex 额度恢复"'),   // 全机核对 Mac-本机板:原来粘成「16:37AI 帮手」
    row('lg-comma', '停每日测试定时那件:19:1x 已交帮手按审查意见改好登记文字、逐条回应,检查全过就合并,合后核主干里定时已删,再回头看告警每天汇总是不是只剩一条'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/lg.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://longgist1207.test/lg.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const subs = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row'))
    .map(a => [(a.getAttribute('href') || '').replace(/^#(?:row-|bk-)?/, ''), ((a.querySelector('.fsx-dg-now') || {}).textContent || '').trim()])));
  assert.equal(subs['lg-colon'], '起步包做好', '冒号前是结论(冒号后是数字也认)');
  assert.equal(subs['lg-semi'], '某店乙 8 个品佣金已降好，表里目标也改好并核对', '分号前那一句');
  assert.equal(subs['lg-quote'], '香港专用收件账号已开通：只能往净利润那一个文件夹写月合计，用本机钥匙试过，其他命令一律被拒', '去掉复述他的原话,剩下不超 60 字整句给');
  assert.equal(subs['lg-comma'], '停每日测试定时那件:19:1x 已交帮手按审查意见改好登记文字、逐条回应，检查全过就合并，合后核主干里定时已删');
  assert.equal(subs['lg-wait'], '还没开工 · 16:37 AI 帮手额度恢复', '1207 复核四轮 ①:「在等」进标签,尾巴只写等的是什么');
  for (const [a, x] of Object.entries(subs)) {
    assert.ok(Array.from(x).length <= 60, `${a} 超 60 字:${x}`);
    assert.doesNotMatch(x, /…$/);
  }
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核三轮 ④ 全机核对(内容助理板):卡没链回这一行,但 --wait-for 里点名了还没点的卡号「等你点板上…那张卡(ask-…)」
//   ⇒ 和卡链着行一样算「等你」、标红;头部不再说「没有等你的」而下面这行写着等你点卡
test('wcard1207 在等里点名了没点的卡 ⇒ 算等你,头部不矛盾', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5;
  const row = (ack, why, wf) => `<div class="crow" data-status="todo" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait" ${wf ? `data-wait-for="${wf}"` : ''}
    data-created="${stamp(now - D)}" data-fp0="${stamp(now - D)}" data-upd="${stamp(now - 6e5)}" data-txt-at="${stamp(now - 6e5)}"><span class="mk"></span>
    <span class="txt"><b>${ack} wcard1207</b><span class="why">${why}</span></span></div>`;
  const card = id => `<article class="card" data-ack="${id}" data-since="${stamp(now - 36e5)}">
    <div class="body"><div class="top"><h2 class="q">第 7 篇用 A 版还是 B 版发？</h2>
    <div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts">
    <div class="opt" data-val="A"><b>A</b></div><div class="opt" data-val="B"><b>B</b></div></div></span></div></div></div></div></article>`;
  const rows = [row('wc-named', '现状:A 版写好了', '第 7 篇选版发布:等你点板上那张卡(ask-f1207b0b)'),
    row('wc-gone', '现状:B 版写好了', '第 8 篇选版:等你点那张卡(ask-0000dead)'),   // 卡号不在板上(早收了)⇒ 不算
    row('wc-plain', '现状:在写', '同事回报价'),
    // 1207 复核四轮 ②:行上 data-you-card 点名一张还在「要你的」的卡 ⇒ 等你;只写了 --you=decide、「要你的」里没有它的卡 ⇒ 不标、不红、下面不写「要你定」
    row('wc-ycard', '现状:两版都写好了', '').replace('data-you="wait"', 'data-you="decide" data-you-card="ask-f1207c0c"'),
    row('wc-nocard', '现状:三版都写好了', '').replace('data-you="wait"', 'data-you="decide"')];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/wc.html') return route.fulfill({ contentType: 'text/html', body: shell(card('ask-f1207b0b') + card('ask-f1207c0c'), rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://wcard1207.test/wc.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const got = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row'))
    .map(a => [(a.getAttribute('href') || '').replace(/^#(?:row-|bk-)?/, ''), { red: a.classList.contains('fsx-dg-red'), st: ((a.querySelector('.fsx-dg-st') || {}).textContent || ''),
      sub: ((a.querySelector('.fsx-dg-now') || {}).textContent || '') }])));
  assert.deepEqual({ red: got['wc-named'].red, st: got['wc-named'].st }, { red: true, st: '等你' });
  //   (data-you-card 点名卡的行多半已经摆在左边「要你做的」里、不进「最近的进展」;进了就必须是等你)
  if (got['wc-ycard']) assert.deepEqual(got['wc-ycard'], { red: true, st: '等你', sub: '两版都写好了 · 要你定' }, 'data-you-card 点名的卡在「要你的」⇒ 等你');
  if (got['wc-nocard']) assert.deepEqual(got['wc-nocard'], { red: false, st: '', sub: '三版都写好了' }, '只有 --you、没卡 ⇒ 不标等你');   // 「要你的」没卡 ⇒ 左边会提醒补卡,进展这里不标等你(recent1207 那件同理、必在列表里)
  assert.equal(got['wc-gone'].red, false, '点名的卡不在板上 ⇒ 不算');
  assert.equal(got['wc-plain'].red, false);
  assert.match(await page.locator('.fsx-dg-say').textContent(), got['wc-ycard'] ? /^先看「wc-(?:named|ycard) wcard1207」/ : /^先看「wc-named wcard1207」/);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核四轮(独立冷读三问能答 16/28,显示层 ③④⑤⑥⑦):
//   ③ 头部「最近一次进展在 HH:MM」不早于任何一行显示的钟点(现状里写的「HH:MM 已合入」也算)④ 日子统一 MM-DD,事名后的时间格不出「18:1x」
//   ⑤ 灰尾巴等的那件事正文已说过 ⇒ 不重复 ⑥「经 X」「MM-DD 你问」不折行 ⑦「在等 / 等」接中文不留空格。全取计算态。
test('tag1207r4 最近的进展:标签只留推得准的、头部钟点不早于行、日子一种写法、尾巴不重复', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, hm, shell } = s;
  const now = Date.now(), D = 864e5, M = 6e4;
  let k = 0;
  const row = (ack, title, why, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait" ${extra}
    data-created="${stamp(now - D)}" data-fp0="${stamp(now - D)}" data-upd="${stamp(now - (40 + ++k) * M)}" data-txt-at="${stamp(now - (40 + k) * M)}"><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const late = hm(now - 2 * M), fz = hm(now - 3 * 36e5).slice(0, 4) + 'x';
  const rows = [
    row('r4-clock', '合并上线 tag1207r4', `现状:${late} 已合入主干。下一步:明天看`),   // 作者写进正文的钟点比 data-txt-at 晚
    row('r4-short', '坏例子 tag1207r4', '现状:坏例子状态板线已改好', 'data-wait-for="状态板"'),
    row('r4-long', '审稿页排版 tag1207r4', '现状:手机宽样张已看过', 'data-wait-for="PR #5736 检查合入"'),
    row('r4-head', '审稿页修复 tag1207r4', '现状:审稿页修复 PR #5736 手机宽样张已看过', 'data-wait-for="PR #5736 再跑一次检查"'),   // 与上一行等的不同,不走「同上」
    row('r4-who', '货损验收页 tag1207r4', '现状:不追她，等她主动交方案', 'data-wait-for="同事：货损流程图和看板方案"'),
    row('r4-dup', '岗位图 tag1207r4', '现状:岗位图按已有材料改完 PR #218 就收', 'data-wait-for="知识库线按已有材料改完 PR #218"'),
    row('r4-date', '日报 tag1207r4', '现状:12-7 日报已自动发，3-5 个群都收到'),
    row('r4-asked', `${fz} 你问:快速模式关了吗 tag1207r4`, '现状:还开着', 'data-asked="1"'),
    row('r4-via', '经 示例-基建 v3.5 线:写店慢 tag1207r4', '现状:查清了'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/r4.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://tag1207r4.test/r4.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const say = await page.locator('.fsx-dg-say').textContent();
  if (await page.locator('.fsx-dg-rest-h').count()) await page.locator('.fsx-dg-rest-h').click();   // 9 行:后两行在「其余」里
  const got = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row, .fsx-dg-rest-l a.fsx-row')).map(a => {
    const w = a.querySelector('.fsx-dg-when');
    return [(a.getAttribute('href') || '').replace(/^#(?:row-|bk-)?/, ''), { st: ((a.querySelector('.fsx-dg-st') || {}).textContent || ''),
      sub: ((a.querySelector('.fsx-dg-now') || {}).textContent || ''), when: w ? w.textContent : '', ws: w ? getComputedStyle(w).whiteSpace : '' }];
  })));
  // ⑦ + ①:短的「等X」整个进标签、接中文不空格;长的标签「在等」、尾巴写等什么;「X：…」拆成「等X」+ 尾巴
  assert.deepEqual([got['r4-short'].st, got['r4-short'].sub], ['等状态板', '坏例子状态板线已改好']);
  assert.deepEqual([got['r4-long'].st, got['r4-long'].sub], ['在等', '手机宽样张已看过 · PR #5736 检查合入']);
  assert.deepEqual([got['r4-who'].st, got['r4-who'].sub], ['等同事', '不追她，等她主动交方案 · 货损流程图和看板方案']);
  assert.equal(Object.values(got).some(x => /^(?:在等|等) [\u4e00-\u9fff]/.test(x.st) || /(?:^| · )在等 [\u4e00-\u9fff]/.test(x.sub)), false, '「在等 / 等」后面接中文没有空格');
  // ⑤ → 1207 复核五轮 ①:尾巴整段原样在正文里才省;只是一大半相同 / 开头的对象相同 ⇒ 照写,等谁不丢(四轮在这里丢了「知识库线」)
  assert.deepEqual([got['r4-dup'].st, got['r4-dup'].sub], ['在等', '岗位图按已有材料改完 PR #218 就收 · 知识库线按已有材料改完 PR #218']);
  assert.deepEqual([got['r4-head'].st, got['r4-head'].sub], ['在等', '审稿页修复 PR #5736 手机宽样张已看过 · PR #5736 再跑一次检查'], '开头的对象正文里有,尾巴也不砍半截');
  // ④ 日子统一 MM-DD;「3-5 个」是范围不动;模糊钟点的「你问」只写日子
  assert.equal(got['r4-date'].sub, '12-07 日报已自动发，3-5 个群都收到');
  assert.equal(got['r4-asked'].when, md(now - D), '标题钟点模糊(HH:Mx)⇒ 时间格只写日子(标题没写日子,取落行那天);五轮 ③ 不写「你问」');
  assert.equal(Object.values(got).some(x => /\d:\dx/.test(x.when)), false, '时间格不出模糊钟点');
  // ⑥ 来源整体不折行
  assert.equal(got['r4-via'].when, '经 示例-基建'); assert.equal(got['r4-via'].ws, 'nowrap');
  // ③ 头部的钟点不早于行上显示的(正文里的「${late} 已合入」比所有行记的动静都晚)
  if (md(now - 2 * M) === md(now)) assert.equal(say, `没有等你的、也没有过了预计的事,最近一次进展在今天 ${late}。`);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核五轮(并排冷读 r3 vs r4 的三处显示层回归):
//   ① 灰尾巴整段原样在正文里才省,否则照写(过长从头取整分句收短,第一个分句再长也留着)—— 四轮按七成相同整段省,客户项目甲「客户岗位图」丢了在等知识库线;
//   ② 分句级去重:尾巴里原样出现在正文的分句省掉、正文里重复的分句只出一次;示例-基建「售后表做唯一事实源」四轮砍出半截「做完通知」拼在「…做完通知我们」后面;
//   ③ 行尾不写「你问 / 你说」署名,他问的只留日期小灰字。全取计算态。
test('tag1207r5 最近的进展:尾巴整段重复才省、分句只出一次、不写你问署名', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5, M = 6e4;
  let k = 0;
  const row = (ack, title, why, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait" ${extra}
    data-created="${stamp(now - 2 * D)}" data-fp0="${stamp(now - 2 * D)}" data-upd="${stamp(now - (40 + ++k) * M)}" data-txt-at="${stamp(now - (40 + k) * M)}"><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const rows = [
    row('r5-same', '香港机锁 tag1207r5', '现状:已交运维线，运维线把香港机的锁清掉', 'data-wait-for="运维线把香港机的锁清掉"'),
    row('r5-clause', '补跑检查 tag1207r5', '现状:已交运维线，运维线把香港机的锁清掉', 'data-wait-for="运维线把香港机的锁清掉，再补跑四项检查"'),
    row('r5-splice', '售后表 tag1207r5', '现状:17:4x已私信同事：售后表按录音由她那边主导做，做完通知我们 · 你定了不对分工，由同事那边按录音主导做', 'data-wait-for="同事那边按录音做完通知"'),
    row('r5-gdup', '合并 tag1207r5', '现状:已合入，做完通知我们 · 做完通知我们'),
    row('r5-long', '装机 tag1207r5', '现状:查清了', 'data-wait-for="运维线把香港机的旧锁文件全部清掉并补跑时间，然后合并装到杭州和美国两台机器"'),
    row('r5-asked', '你问:快速模式关了吗 tag1207r5', '现状:还开着', 'data-asked="1"'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/r5.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://tag1207r5.test/r5.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  if (await page.locator('.fsx-dg-rest-h').count()) await page.locator('.fsx-dg-rest-h').click();
  const got = await page.evaluate(() => Object.fromEntries(Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row, .fsx-dg-rest-l a.fsx-row')).map(a => {
    const w = a.querySelector('.fsx-dg-when');
    return [(a.getAttribute('href') || '').replace(/^#(?:row-|bk-)?/, ''), { st: ((a.querySelector('.fsx-dg-st') || {}).textContent || ''),
      sub: ((a.querySelector('.fsx-dg-now') || {}).textContent || ''), when: w ? w.textContent : '' }];
  })));
  // ① 整段原样在正文里 ⇒ 省;过长 ⇒ 从头取整分句(等谁在第一个分句里)
  assert.deepEqual([got['r5-same'].st, got['r5-same'].sub], ['在等', '已交运维线，运维线把香港机的锁清掉']);
  assert.deepEqual([got['r5-long'].st, got['r5-long'].sub], ['在等', '查清了 · 运维线把香港机的旧锁文件全部清掉并补跑时间']);
  // ② 分句级:尾巴里正文说过的那个分句省掉,没说过的照写;正文里重复的分句只出一次;不砍出半截分句
  assert.equal(got['r5-clause'].sub, '已交运维线，运维线把香港机的锁清掉 · 再补跑四项检查');
  assert.equal(got['r5-gdup'].sub, '已合入，做完通知我们');
  assert.equal(got['r5-splice'].sub, '17:4x已私信同事：售后表按录音由她那边主导做，做完通知我们 · 你定了不对分工，由同事那边按录音主导做 · 同事那边按录音做完通知',
    '四轮砍出的半截「做完通知」不再出现;等谁(同事那边)整句照写');
  for (const [a, x] of Object.entries(got)) {
    const cs = x.sub.split(/\s*[，,;；、·]\s*/).map(c => c.replace(/\s+/g, '')).filter(Boolean);
    assert.equal(new Set(cs).size, cs.length, a + ' 同一分句只出一次:' + x.sub);
  }
  // ③ 不写署名,只留日期
  assert.equal(got['r5-asked'].when, md(now - 2 * D));
  assert.equal(Object.values(got).some(x => /你问|你说/.test(x.when)), false);
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核三轮 ①(负责人 12-07 18:5x 在示例-基建板:「都写的说这没写现状……那等于没有意义啊」):首屏任何一处都不再出「没写现状」。
//   子线投影那一行:子板最近动的那行连第一整句都取不到(开头就是「下一步:」)⇒ 原来父板首屏写「子线·测试:没写现状」;三轮写 status 推的「在做」,四轮起不说子线那句、退回父行自己的现状句(同板另一条子线有现状 ⇒ 照常说,作对照)
test('nowfb1207 子线投影取不到现状句 ⇒ 父板首屏不出「没写现状」,也不拿 status 补「在做」', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), D = 864e5;
  const row = (ack, why) => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now + D)}" data-you="wait"
    data-created="${stamp(now - D)}" data-fp0="${stamp(now - D)}" data-upd="${stamp(now - 6e5)}" data-txt-at="${stamp(now - 6e5)}"><span class="mk"></span>
    <span class="txt"><b>子线在做的事 nowfb1207</b><span class="why">${why}</span></span></div>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/main.html') return route.fulfill({ contentType: 'text/html', body: shell('', [row('r-sub', '交给子线做了'), row('r-sub2', '交给另一条子线了')], now) });
    if (pathname === '/_children.json') return route.fulfill({ json: { 'main.html': [{ file: 'child.html', title: '子线·测试', row: 'r-sub' }, { file: 'child2.html', title: '子线·对照', row: 'r-sub2' }] } });
    if (pathname === '/child.html') return route.fulfill({ contentType: 'text/html', body: shell('', [row('c-1', '下一步:明天开工')], now) });
    if (pathname === '/child2.html') return route.fulfill({ contentType: 'text/html', body: shell('', [row('c-2', '现状:样张出好了。下一步:明天交')], now) });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://nowfb1207.test/main.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  //   对照那条子线的现状上了首屏 = 子板都拉回来、首屏已按投影重画过
  await page.waitForFunction(() => /子线·对照:样张出好了/.test(document.querySelector('#fsx-host-digest') ? document.querySelector('#fsx-host-digest').innerText : ''), null, { timeout: 15000 });
  const sub = await page.locator('#fsx-host-digest a.fsx-row[href$="r-sub"] .fsx-dg-now').textContent();
  //   1207 复核四轮 ①:也不拿 data-status 说「在做」(status 常年不准)⇒ 不出子线那句,退回父行自己的现状句
  assert.equal(sub, '交给子线做了', '取不到现状句 ⇒ 不说子线那句,也不补状态');
  assert.doesNotMatch(await page.locator('body').innerText(), /没写现状/, '页面上看得见的字里没有「没写现状」');
  assert.deepEqual(errors, []);
});

// ⭐ 1207 复核(redsfirst1207):头部写「标红的共 10 件」、列表只露 4 件红的,另 6 件折进「其余」⇒ 他找不到。
//   锁住:红行全部先露(到可见上限 7 为止),再放他说过的非红行;头部说的红件数 = 看得见的红行数,超过上限时明说「这里先列 M 件」且 M = 实际露出的红行数。
test('redsfirst1207 最近的进展:红行全部先露,头部的红件数和看得见的红行对得上', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), H = 36e5, D = 864e5;
  const row = (ack, eta, title, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(eta)}" data-you="wait"
    data-created="${stamp(now - 3 * D)}" data-fp0="${stamp(now - 3 * D)}" data-upd="${stamp(now - H)}" data-txt-at="${stamp(now - H)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">现状:在改。下一步:明天交。</span></span></div>`;
  const build = (nRed, nHis, nOther) => {
    const rows = [];
    for (let i = 0; i < nRed; i++) rows.push(row(`rf-late${i}`, now - D, `过了预计的事${i} redsfirst1207`));
    for (let i = 0; i < nHis; i++) rows.push(row(`rf-his${i}`, now + D, `他问过的事${i} redsfirst1207`, 'data-asked="1"'));
    for (let i = 0; i < nOther; i++) rows.push(row(`rf-o${i}`, now + D, `别的事${i} redsfirst1207`));
    return rows;
  };
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const errors = [];
  const render = async (rows, name) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (pathname === `/${name}.html`) return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
      return route.fulfill({ json: {} });
    });
    await page.goto(`https://redsfirst1207.test/${name}.html`);
    await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
    const vis = await page.evaluate(() => {
      const probe = document.createElement('span'); probe.style.color = 'var(--crit)'; document.body.appendChild(probe);
      const crit = getComputedStyle(probe).color; probe.style.color = 'var(--warn)'; const warn = getComputedStyle(probe).color; probe.remove();
      return Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
        const tag = a.querySelector('.nx-tag'), tc = tag && tag.checkVisibility({ checkVisibilityCSS: true }) ? getComputedStyle(tag).color : '';
        return { text: a.textContent, red: tc === crit || tc === warn };   // 标出来的(1208 起过了预计是琥珀、等你是红)
      });
    });
    const say = await page.locator('.fsx-dg-say').textContent();
    await page.close();
    return { vis, say, redVis: vis.filter(x => x.red).length };
  };
  // 头部说的红件数必须 ≤ 看得见的红行数,或者明说「这里先列 M 件」且 M = 看得见的红行数
  const lock = ({ say, redVis }) => {
    const part = /(?:等你|过了预计) (\d+) 件,这里先列 (\d+) 件/.exec(say), all = /(?:等你|过了预计)的共 (\d+) 件/.exec(say);
    if (part) { assert.equal(+part[2], redVis, `头部说先列 ${part[2]} 件,看得见 ${redVis} 件`); assert.ok(+part[1] > redVis); }
    else if (all) assert.ok(+all[1] <= redVis, `头部说标红 ${all[1]} 件,看得见只有 ${redVis} 件`);
    else assert.ok(redVis <= 1 && (redVis === 1) === /先看/.test(say), say);
  };
  // A:5 件红(超过原来的上限 4)+ 3 件他问过的 ⇒ 5 件红全露在最前,接着是他问过的,头部「标红的共 5 件」
  const a = await render(build(5, 3, 4), 'a');
  lock(a);
  assert.equal(a.vis.length, 7);
  assert.deepEqual(a.vis.map(x => x.red), [true, true, true, true, true, false, false]);
  assert.ok(a.vis.slice(5).every(x => x.text.includes('他问过的事')), '红行之后放他说过的非红行');
  assert.match(a.say, /\(过了预计的共 5 件\),不用你动手,到点机器会催这条线。$/);
  // B:9 件红,可见上限 7 ⇒ 7 行全红,头部明说「标红 9 件,这里先列 7 件」
  const b = await render(build(9, 2, 2), 'b');
  lock(b);
  assert.equal(b.vis.length, 7); assert.equal(b.redVis, 7);
  assert.match(b.say, /\(过了预计 9 件,这里先列 7 件\),不用你动手,到点机器会催这条线。$/);
  assert.deepEqual(errors, []);
});

test('一批验收卡合成一张:同线 2 小时内 3 张合成组卡,「都通过」走单张点通过的同一接口;2 张不合', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), M = 60e3;
  const fullFace = `<div class="accept-see"><b>去哪看:</b><span class="accept-see-v">测试页 grpface1206</span></div>
    <div class="accept-how">检查步骤 grpface1206</div>
    <div class="accept-got">改了测试开关 → 页面出现结果 grpface1206</div>
    <div class="accept-entry"><a href="/grpface1206.html">验收链接</a></div>
    <div class="cimgs"><a class="cimg" href="/grpface1206.svg"><img class="cimg-i" src="/grpface1206.svg" alt="结果截图"></a></div>`;
  const acc = (id, since, title, face = '') => `<article class="card" data-ack="${id}" data-since="${stamp(since)}" data-accept="1" data-accept-fmt="2" data-done-state="done">
    <div class="stripe s-warn"></div><div class="body"><div class="top"><div class="chips"><span class="chip">${id}</span></div>
    <h2 class="q">${title}</h2>${face}
    <div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts">
    <div class="opt pick"><b>通过</b><small>以后就这样</small></div><div class="opt"><b>不通过</b><small>补充里写差什么</small></div></div></span></div></div></div></div></article>`;
  const rows = [`<div class="crow" data-status="doing" data-ack="r1205-x" data-eta="${md(now + 864e5)}" data-you="wait" data-fp0="${stamp(now - 864e5)}" data-upd="${stamp(now - 5 * M)}" data-txt-at="${stamp(now - 5 * M)}"><span class="mk"></span><span class="txt"><b>一件在做的事</b><span class="why">现状:在做</span></span></div>`];
  const three = [acc('ask-hf-a', now - 100 * M, '改动甲已上线，请验收', fullFace), acc('ask-hf-b', now - 60 * M, '改动乙已上线，请验收',
    '<div class="accept-see">另一处入口</div><div class="accept-got">结果已上线</div>'), acc('ask-hf-c', now - 10 * M, '改动丙已上线，请验收')].join('\n');
  const two = [acc('ask-hf-a', now - 100 * M, '改动甲已上线，请验收', fullFace), acc('ask-hf-b', now - 60 * M, '改动乙已上线，请验收',
    '<div class="accept-see">另一处入口</div><div class="accept-got">结果已上线</div>')].join('\n');
  const legacy = [acc('ask-old-a', now - 40 * M, '旧卡有进展和检查步骤',
    '<p class="lede">已经交付 grpface1206</p><div class="crow"><span class="txt"><b>前因后果</b><span class="res">做到哪:已经交付。验收看什么:核对两个位置</span></span></div>')
    .replace('data-accept-fmt="2"', 'data-accept-check="步骤一 → 步骤二"'),
    acc('ask-old-b', now - 30 * M, '旧卡只有检查步骤').replace('data-accept-fmt="2"', 'data-accept-check="核对一处"'),
    acc('ask-old-c', now - 20 * M, '第三张旧卡')].join('\n');
  const answers = {}, posts = [];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/grpface1206.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="green"/></svg>' });
    if (pathname === '/three.html') return route.fulfill({ contentType: 'text/html', body: shell(three, rows, now) });
    if (pathname === '/legacy.html') return route.fulfill({ contentType: 'text/html', body: shell(legacy, rows, now) });
    if (pathname === '/two.html') return route.fulfill({ contentType: 'text/html', body: shell(two, rows, now) });
    if (pathname === '/_answers') return route.fulfill({ json: { answers } });
    if (pathname === '/_answer' && req.method() === 'POST') {   // 截下每一次提交,原样记进「伺服」
      const body = JSON.parse(req.postData()); posts.push(body);
      if (body.clear) delete answers[body.id]; else answers[body.id] = { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub };
      return route.fulfill({ json: { answers } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('https://hisfirst1205.test/three.html');
  const grp = page.locator('section.acc-grp');
  await grp.waitFor({ state: 'visible' });
  assert.equal(await grp.locator('.acc-grp-t').textContent(), '测试 这批 3 件改动等你验收');
  assert.equal(await grp.locator('article.card').count(), 3, '三张卡都在组卡里');
  await t.test('grpface1206 合组卡直接露结果、去哪看和缩略图，仅有证据才给看细节', async () => {
    const first = grp.locator('article[data-ack="ask-hf-a"]');
    const visible = locator => locator.evaluate(el => el.offsetParent !== null && getComputedStyle(el).display !== 'none');
    const thumbnail = first.locator('img.cimg-i');
    await thumbnail.evaluate(img => img.decode());
    assert.deepEqual({
      result: await visible(first.locator('.accept-got')),
      destination: await visible(first.locator('.accept-see')),
      screenshot: await visible(thumbnail),
      titleOnlyButtons: await grp.locator('article[data-ack="ask-hf-c"] .acc-grp-more').count(),
      resultOnlyButtons: await grp.locator('article[data-ack="ask-hf-b"] .acc-grp-more').count(),
    }, { result: true, destination: true, screenshot: true, titleOnlyButtons: 0, resultOnlyButtons: 0 });
    assert.ok(await thumbnail.evaluate(img => img.clientWidth < img.naturalWidth));
    assert.equal(await thumbnail.locator('..').getAttribute('href'), '/grpface1206.svg');
    assert.equal(await visible(first.locator('.ans-note')), true);
    const more = first.getByRole('button', { name: '看细节 ▸' });
    for (const selector of ['.accept-how', '.accept-entry']) assert.equal(await visible(first.locator(selector)), false);
    await more.click();
    for (const selector of ['.accept-how', '.accept-entry', '.accept-got', '.accept-see', 'img.cimg-i']) {
      assert.equal(await visible(first.locator(selector)), true);
    }
    await first.getByRole('button', { name: '收起细节 ▴' }).click();
    assert.equal(await visible(first.locator('.accept-entry')), false);
    assert.equal(await visible(thumbnail), true);
  });
  // 首屏「要你做的」这一批只占一行
  const youRows = await page.evaluate(() => Array.from(document.querySelectorAll('#fsx-host-you a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => a.textContent));
  assert.equal(youRows.length, 1); assert.match(youRows[0], /测试 这批 3 件改动等你验收/);
  // 单张点「不通过」+ 显式点「保存并发送」(他亲手点的那条路)
  await grp.locator('article[data-ack="ask-hf-b"] .opt.ans-opt', { hasText: '不通过' }).click();
  await grp.locator('article[data-ack="ask-hf-b"]').getByRole('button', { name: '保存并发送' }).click();
  await page.waitForFunction(() => /已发送.*未接手/.test(document.querySelector('article[data-ack="ask-hf-b"] .ans-foot-status')?.textContent || ''));
  const singleSends = posts.filter(p => p.intent === 'send');
  assert.equal(singleSends.length, 1);
  const single = singleSends[0];
  // 「都通过」:只替没答的两张点「通过」,答过「不通过」的那张不动
  await grp.locator('.acc-grp-all').click();
  await page.waitForFunction(() => /已替你逐张点了 2 件/.test((document.querySelector('.acc-grp-hint') || {}).textContent || ''));
  await page.waitForFunction(() => document.querySelectorAll('section.acc-grp .ans-head:not([hidden])').length === 3);
  const bulk = posts.filter(p => p.intent === 'send').slice(1);
  assert.deepEqual(bulk.map(b => b.id).sort(), ['ask-hf-a', 'ask-hf-c']);
  for (const b of bulk) {
    assert.equal(b.choice, '通过'); assert.ok(b.sub, '和单张点一样带 sub(=交)');
    assert.deepEqual(Object.keys(b).sort(), Object.keys(single).sort(), '和单张点通过同一形状的请求,同一接口 /_answer');
  }
  assert.equal(answers['ask-hf-b'].choice, '不通过');
  assert.equal(posts.every(b => b.page === 'three.html'), true);

  // 2 张不合:照旧单张(先清掉上一页答过的,不然两张都算已答、不上「要你做的」)
  for (const k of Object.keys(answers)) delete answers[k];
  await page.goto('https://hisfirst1205.test/two.html');
  await page.locator('#fsx-host-you').waitFor({ state: 'visible' });
  assert.equal(await page.locator('section.acc-grp').count(), 0);
  const youTwo = await page.evaluate(() => Array.from(document.querySelectorAll('#fsx-host-you a.fsx-row')).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).length);
  assert.equal(youTwo, 2);

  await t.test('grpface1206 旧卡生成检查步骤后也能单独展开证据', async () => {
    await page.goto('https://hisfirst1205.test/legacy.html');
    const withResult = grp.locator('[data-ack="ask-old-a"]');
    const checkOnly = grp.locator('[data-ack="ask-old-b"]');
    await withResult.locator('[data-accept-brief-check]').waitFor({ state: 'attached' });
    assert.equal(await withResult.locator('.accept-pts').isVisible(), true);
    assert.equal(await withResult.locator('[data-accept-brief-check]').isVisible(), false);
    assert.equal(await checkOnly.locator('.accept-brief').isVisible(), false);
    await withResult.getByRole('button', { name: '看细节 ▸' }).click();
    assert.equal(await withResult.locator('[data-accept-brief-check]').isVisible(), true);
    await checkOnly.getByRole('button', { name: '看细节 ▸' }).click();
    assert.equal(await checkOnly.locator('[data-accept-brief-check]').isVisible(), true);
  });
  assert.deepEqual(errors, []);
});

async function sweepkit1206Board(t, { ids = ['a'], answers = {}, draft = {}, writeFails = false, failId } = {}) {
  const setup = hf1205Setup();
  if (!setup) { t.skip('安装 Playwright 后运行浏览器用例'); return null; }
  const { playwright, css, stamp, shell } = setup;
  const now = Date.now(), board = 'sweepkit1206.html';
  const cards = ids.map((id, i) => `<article class="card" data-ack="${id}" data-since="${stamp(now - (10 + i) * 60e3)}" data-accept="1" data-done-state="done">
    <div class="body"><h2 class="q">改动 ${id.toUpperCase()} 已上线，请验收</h2>
    <div class="opts"><div class="opt"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></div></article>`);
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 1250 } });
  const posts = [];
  await page.addInitScript(({ key, draft, writeFails }) => {
    if (!sessionStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify(draft));
      sessionStorage.setItem(key, '1');
    }
    if (writeFails) {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (this === localStorage && name === key) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        return setItem.call(this, name, value);
      };
    }
  }, { key: 'status-board-ans-draft:' + board, draft, writeFails });
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/' + board) return route.fulfill({ contentType: 'text/html', body: shell(cards.join(''), [], now) });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answers') return route.fulfill({ json: { answers } });
    if (pathname === '/_answer' && req.method() === 'POST') {
      const body = JSON.parse(req.postData());
      posts.push(body);
      if (body.id === failId) return route.fulfill({ status: 503, json: { error: 'sweepkit1206' } });
      answers[body.id] = body;
      return route.fulfill({ json: { answers } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('https://sweepkit1206.test/' + board);
  return { page, posts, card: id => page.locator(`article[data-ack="${id}"]`) };
}

test('sweepkit1206 组卡等两张的提交回执，失败保留原答', { timeout: 30000 }, async t => {
  const ts = new Date().toISOString();
  const note = 'sweepkit1206 补充：验收记录已核对';
  const fixture = await sweepkit1206Board(t, {
    ids: ['a', 'b', 'c'], answers: { c: { choice: '不通过', ts, sub: ts } },
    draft: { b: { choice: '通过', note, t: Date.now() } }, failId: 'b'
  });
  if (!fixture) return;
  const { page, posts, card } = fixture;
  const group = page.locator('.acc-grp');
  await page.waitForFunction(() => document.querySelector('[data-ack="c"]').classList.contains('ans-done'));
  assert.equal(await card('b').locator('.ans-note').inputValue(), note);
  await group.getByRole('button', { name: '都通过' }).click();
  await page.waitForFunction(() => /已替你逐张点了/.test(document.querySelector('.acc-grp-hint')?.textContent));
  assert.match(await group.locator('.acc-grp-hint').textContent(), /已替你逐张点了 1 件「通过」.*1 件没交上/);
  assert.deepEqual(posts.map(p => p.id).sort(), ['a', 'b']);
  assert.equal(posts.find(p => p.id === 'b').note, note);
  assert.equal(await card('b').locator('.ans-note').inputValue(), note);
  assert.equal(await card('b').getByRole('radio', { name: /^通过/ }).getAttribute('aria-checked'), 'true');
  assert.match(await card('b').locator('.ans-hint.ans-fail').textContent(), /发送失败：没发出去.*草稿已保留（未发送）.*保存并发送/);
  if (process.env.KIT_TEST_GROUP_SHOT) await group.screenshot({ path: process.env.KIT_TEST_GROUP_SHOT });
});

test('sweepkit1206 localStorage 写失败会在卡上提示', { timeout: 30000 }, async t => {
  const fixture = await sweepkit1206Board(t, { writeFails: true, failId: 'a' });
  if (!fixture) return;
  const { card } = fixture;
  await card('a').locator('.ans-note').fill('sweepkit1206 存储已满');
  assert.match(await card('a').locator('.ans-hint').textContent(), /这台机器存不了草稿,请先交/);
  assert.equal(await card('a').locator('.ans-hint.ans-fail').isVisible(), true);
});

test('sweepkit1206 重载验收草稿只回填，明确点击后才交', { timeout: 30000 }, async t => {
  const note = 'sweepkit1206 上次没送达的验收意见';
  const fixture = await sweepkit1206Board(t, { draft: { a: { choice: '不通过', note, t: Date.now() } } });
  if (!fixture) return;
  const { page, posts, card } = fixture;
  const field = card('a').locator('.ans-note');
  await page.waitForFunction(text => document.querySelector('.ans-note')?.value === text, note);
  const beforeReload = posts.length;
  await page.reload();
  await page.waitForFunction(text => document.querySelector('.ans-note')?.value === text, note);
  assert.equal(await card('a').getByRole('radio', { name: '不通过' }).getAttribute('aria-checked'), 'true');
  await field.focus();
  await field.blur();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    delete document.hidden;
  });
  assert.equal(beforeReload, 0, '首次恢复不发 POST');
  assert.equal(posts.length, 0, '重载、失焦和收起面板不发 POST');
  assert.match(await card('a').locator('.ans-hint').textContent(), /已存草稿，未发送.*保存并发送/);
  const posted = page.waitForResponse(response => new URL(response.url()).pathname === '/_answer');
  await card('a').getByRole('button', { name: '保存并发送' }).click();
  await posted;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].intent, 'send');
  assert.equal(posts[0].choice, '不通过');
  assert.equal(posts[0].note, note);
  assert.ok(posts[0].sub);
});

test('deepans1205 深链卡只在方案页全答后显示整体结论', { timeout: 30000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now(), ts = new Date(now - 120000).toISOString();
  const qs = ['主图 03', '主图 05', '主图 06', '详情 03'].map((q, i) => ({ id: 'q' + i, q }));
  const pass = { choice: '通过', ts, sub: ts, copied: ts };
  const answers = { q1: pass, q3: pass, _overall: { note: '补充经过', ts, sub: ts } };
  const card = `<article class="card" data-ack="ask-deepans1205" data-since="${stamp(now - 180000)}">
    <div class="stripe s-warn"></div><div class="body"><div class="top"><h2 class="q">四张图行不行？</h2></div>
    <a class="deep" href="/proposals/deepans1205-plan.html"><span class="deep-why">前后对比</span>
    <span class="deep-why" data-proposal-answer="abcd">已在方案页答:通过</span></a>
    <div class="opts"><div class="opt"><b>通过</b></div></div></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (url.pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/deepans1205.html') return route.fulfill({ contentType: 'text/html', body: shell(card, [], now) });
    if (url.pathname === '/_plan-qs') return route.fulfill({ json: { qs } });
    if (url.pathname === '/_answers') return route.fulfill({
      json: { answers: url.searchParams.get('page') === 'deepans1205-plan.html' ? answers : {} }
    });
    return route.fulfill({ json: {} });
  });
  const badge = page.locator('[data-proposal-answer]');
  await page.goto('https://deepans1205.test/deepans1205.html');
  await page.waitForFunction(() => document.querySelector('[data-proposal-answer]')?.textContent.includes('2/4'), { }, { timeout: 5000 });
  assert.equal(await badge.textContent(), '方案页答了 2/4 题:主图 05 通过、详情 03 通过');
  assert.equal(await badge.isVisible(), true);
  answers.q0 = answers.q2 = pass;
  await page.reload();
  await page.waitForFunction(() => document.querySelector('[data-proposal-answer]')?.textContent.includes('4/4'), { }, { timeout: 5000 });
  assert.equal(await badge.textContent(), '方案页答了 4/4 题:全部通过');
});

test('刷新闸跨卡保护未正式发送的答复，超时绝不自动算交，显式发送后才放行刷新', () => {
  const now = Date.now(), recent = new Date(now - 10e3).toISOString(), old = new Date(now - 11 * 60e3).toISOString();
  const a = { id: 'ask-a', pick: '继续', note: { value: '' } };
  const b = { id: 'ask-b', note: { value: 'draftkeep1205' } };
  const ctx = load({ ANS_PAGE: 'draftkeep1205.html', ANS_CARDS: [a, b], ANS_LINK: {}, ANS_SUB_CHOICE_MS: 60e3, ANS_SUB_NOTE_MS: 600e3, ANS: {
    [a.id]: { choice: a.pick, ts: recent },
    [b.id]: { note: b.note.value, ts: recent }
  } }, ['answeringNow', 'ansSig', 'ansEff', 'ansSubbed', 'ansCounted']);
  assert.equal(ctx.answeringNow(), true, '刚答 10 秒,两张都未正式发送');
  ctx.ANS[a.id].sub = recent;
  assert.equal(ctx.answeringNow(), true, 'b 仍未正式发送');
  ctx.ANS[b.id].ts = old;
  assert.equal(ctx.answeringNow(), true, '超时 11 分钟绝不自动算交 ⇒ 继续保护');
  ctx.ANS[b.id].sub = recent;
  assert.equal(ctx.answeringNow(), false, 'a、b 均已显式发送 ⇒ 放行刷新');
  ctx.ANS[a.id] = { choice: a.pick, ts: old };
  assert.equal(ctx.answeringNow(), true, '仅点选项未发送且过了 11 分钟仍不算已交');
  ctx.ANS[a.id].sub = recent;
  b.note.value = 'draftkeep1205 又补了一段';
  assert.equal(ctx.answeringNow(), true, '本地多写的字还没发 ⇒ 照挡');
  b.note.value = '';
  assert.equal(ctx.answeringNow(), false, '卡上清空(没在本地改过) ⇒ 不挡,同 12-05');
  b.clearDraft = Promise.resolve();
  assert.equal(ctx.answeringNow(), true);
});

test('面板收起但页面仍报可见时，没焦点且一分钟没动就当没人在看，照样换新', () => {
  // 12-12 21:4x 真面板实测:面板收起时 visibilityState 仍是 visible,滚过 120px 的板因此一直冻着。
  const now = Date.now();
  const doc = { hidden: false, focus: false, hasFocus() { return this.focus; } };
  const ctx = load({ document: doc, AWAY_MS: 60000, lastAct: now - 61000 }, ['awayNow']);
  assert.equal(ctx.awayNow(), true, '没焦点、61 秒没动 ⇒ 没人在看');
  ctx.lastAct = now - 30000;
  assert.equal(ctx.awayNow(), false, '30 秒前还滚过 / 动过鼠标 ⇒ 可能正读着,不换');
  ctx.lastAct = now - 61000; doc.focus = true;
  assert.equal(ctx.awayNow(), false, '有焦点 ⇒ 他在这页上,按原规则');
  doc.focus = false; doc.hidden = true;
  assert.equal(ctx.awayNow(), false, '真隐藏走原来的后台那条,不在这里算');
  assert.match(kit, /var background = \(mode === 'background' && document\.hidden\) \|\| \(mode !== 'hint-only' && awayNow\(\)\);/);
  assert.match(kit, /voiceOrInputBusy\(\) \|\| \(!awayNow\(\) && \(window\.scrollY > 120 \|\| Date\.now\(\) - lastAct < UPD_IDLE\)\)/);
});

test('答卡输入停手和持续敲字都在一秒内发送', () => {
  // 否过每次敲字都往后推：连续输入期间也要更新服务端草稿。
  const constants = kit.match(/\n  var ANS_SAVE_IDLE_MS = [^\n]*/)[0];
  let now = 1000, timer;
  const saves = [];
  const ctx = load({
    setTimeout(fn, delay) { timer = { at: now + delay, fn }; return timer; },
    clearTimeout(id) { if (timer === id) timer = null; }
  }, ['ansTypeTick']);
  vm.runInContext(constants, ctx);
  const rec = { saveDelay: 750 };
  const step = (time, input) => {
    if (timer && timer.at <= time) {
      const next = timer;
      timer = null;
      now = next.at;
      next.fn();
    }
    now = time;
    if (input) ctx.ansTypeTick(rec, now, () => saves.push(now));
  };
  step(1000, true);
  step(1300, true);
  step(1600, true);
  step(1900, true);
  step(2700, false);
  assert.deepEqual(saves, [1750, 2650]);
});

// copycard1208:要他粘贴发出去的卡(--do + --copy),复制块和「复制」按钮必须在首屏、答题框上方;
// 选项是「做完了 / 没做成」,不是三选一。负责人 12-08 原话:「你这个话在哪啊？……让我能复制粘贴吗？」
test('copycard1208 粘贴发出去的卡:复制块首屏可见在答题框上方,只有做完了', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now();
  const words = '测试·读一下桌面「AI搭建」文件夹里任意一个 Excel,告诉我有几个工作表、第一张表有几行。copycard1208';
  const card = `<article class="card" data-ack="ask-copycard1208" data-since="${stamp(now - 60000)}"><div class="stripe s-warn"></div><div class="body">
    <div class="top"><div class="chips"><span class="chip id">无卡号</span></div><h2 class="q">在人事电脑智枢 AI 助手里发一句读 Excel 的话？</h2>
    <p class="lede">在人事电脑智枢 AI 助手里发一句读 Excel 的话？</p><div class="checks">
    <div class="crow"><span class="mk">·</span><span class="txt"><b>前因后果</b><span class="res">1.5.19 已装好并在这台启动。发完我查这台的运行记录,核实是在这台电脑上跑的。copycard1208 ${'背景说明很长。'.repeat(30)}</span></span></div>
    <div class="crow"><span class="mk">·</span><span class="txt"><b>要你做的步骤</b><ul class="sub"><li>起始界面:人事电脑上的智枢本机助手</li>
    <li>怎么做:点下面「要发的话」那一块的「复制」,粘到输入框,回车</li><li>等多久:一两分钟</li><li>结果怎么给我:回一句「发了」</li></ul></span></div></div>
    <div class="otext ocopy"><div class="otext-h">要你复制粘贴的:要发的话</div><div class="otext-b ocode">${words}</div></div></div></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  const errors = [], posts = [], answers = {};
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/copycard1208.html') return route.fulfill({ contentType: 'text/html', body: shell(card, [], now) });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answers') return route.fulfill({ json: { answers } });
    if (pathname === '/_answer' && req.method() === 'POST') {
      const body = JSON.parse(req.postData()); posts.push(body); answers[body.id] = body;
      return route.fulfill({ json: { answers } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('https://copycard1208.test/copycard1208.html');
  const c = page.locator('article[data-ack="ask-copycard1208"]');
  await c.locator('.ans-note').waitFor();
  const copyBody = c.locator('.ocopy .otext-b');
  const copyBtn = c.locator('.ocopy').getByRole('button', { name: '复制' });
  assert.equal(await copyBody.count(), 1, '复制块只出现一次');
  assert.equal(await copyBody.evaluate(el => el.checkVisibility()), true, '复制块不折叠');
  assert.equal(await copyBtn.evaluate(el => el.checkVisibility()), true, '复制按钮可见');
  const vh = page.viewportSize().height;
  const box = await copyBody.boundingBox(), btn = await copyBtn.boundingBox(), note = await c.locator('.ans-note').boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= vh, `复制块在首屏内:${box.y}+${box.height} ≤ ${vh}`);
  assert.ok(btn.y + btn.height <= vh, '复制按钮在首屏内');
  assert.ok(box.y + box.height <= note.y, '复制块在答题框上方');
  assert.match(await copyBody.textContent(), /copycard1208/);
  assert.equal(await c.getByText('照建议做', { exact: true }).count(), 0, '没有三选一');
  assert.equal(await c.getByText('不这样做', { exact: true }).count(), 0, '没有三选一');
  const done = c.getByText('做完了', { exact: true });
  assert.equal(await done.isVisible(), true, '有「做完了」');
  await done.click();
  const posted = page.waitForResponse(r => new URL(r.url()).pathname === '/_answer');
  await c.getByRole('button', { name: '保存并发送' }).click();
  await posted;
  assert.equal(posts.at(-1).id, 'ask-copycard1208');
  assert.equal(posts.at(-1).choice, '做完了');
  assert.deepEqual(errors, []);
});

// copycard1208 多行复制:负责人 12:34 把十几条命令粘进 Windows 管理员终端,全挤成一行。
//   ① 复制出来的字和写卡时的 --copy 原串逐字相同(<br> 还原成换行,缩进、空行、<>&、$ 都不丢),行数一致;
//   ② 要粘进 Windows 的块(PowerShell 命令 / 卡上写了 Windows / 打开板的是 Windows)换行是 \r\n —— 老控制台只认 CR 当回车;
//   ③ Mac 上的块仍是 \n —— zsh 粘 \r\n 会在 heredoc 里多插空行。
test('copycard1208 多行复制块:复制结果含换行、行数与原文一致,Windows 用 \\r\\n', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now();
  const esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const block = (title, body) => `<div class="otext ocopy"><div class="otext-h">要你复制粘贴的:${esc(title)}</div><div class="otext-b ocode">${esc(body).replace(/\n/g, '<br>')}</div></div>`;
  const card = (id, q, title, body) => `<article class="card" data-ack="${id}" data-since="${stamp(now - 60000)}"><div class="stripe s-warn"></div><div class="body">
    <div class="top"><h2 class="q">${q}</h2><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>要你做的步骤</b><ul class="sub">
    <li>起始界面:终端</li><li>怎么做:点复制,粘进去回车</li><li>等多久:一分钟</li><li>结果怎么给我:回一句好了</li></ul></span></div></div>${block(title, body)}</div></div></article>`;
  const mac = ['cat <<\'E\' > /tmp/copycard1208.txt', '  缩进两格 a<b && c>d', '', 'E', 'echo "$HOME" done copycard1208'].join('\n');
  const win = ['Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0', 'Set-Service sshd -StartupType Automatic; Start-Service sshd',
    '$f="$env:ProgramData\\ssh\\administrators_authorized_keys"', 'Write-Host "完成 copycard1208"'].join('\n');
  const said = ['第一行 copycard1208', '第二行'].join('\n');
  const cards = card('ask-cc1208-mac', '在 Mac 终端里粘一段命令？', '要跑的命令', mac)
    + card('ask-cc1208-win', '在笔记本上用管理员身份粘一段命令？', '整段粘进去', win)
    + card('ask-cc1208-said', '在 Windows 笔记本的命令提示符里粘两行？', '两行', said);
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  async function copied(userAgent) {
    const context = await browser.newContext(userAgent ? { userAgent } : {});
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://copycard1208.test' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(String(e)));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/copycard1208.html') return route.fulfill({ contentType: 'text/html', body: shell(cards, [], now) });
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      return route.fulfill({ json: {} });
    });
    await page.goto('https://copycard1208.test/copycard1208.html');
    const out = {};
    for (const id of ['ask-cc1208-mac', 'ask-cc1208-win', 'ask-cc1208-said']) {
      const btn = page.locator(`article[data-ack="${id}"] .ocopy`).getByRole('button', { name: '复制' });
      await btn.click();
      await page.locator(`article[data-ack="${id}"] .ocopy`).getByRole('button', { name: '已复制' }).waitFor();
      out[id] = await page.evaluate(() => navigator.clipboard.readText());
    }
    assert.deepEqual(errors, []);
    await context.close();
    return out;
  }
  const lines = x => x.split(/\r\n|\n/).length;
  const onMac = await copied();
  assert.equal(onMac['ask-cc1208-mac'], mac, 'Mac 块逐字等于原文、只用 \\n');
  assert.equal(lines(onMac['ask-cc1208-mac']), 5);
  assert.equal(onMac['ask-cc1208-win'], win.replace(/\n/g, '\r\n'), 'PowerShell 块即使在 Mac 上复制也用 \\r\\n');
  assert.equal(onMac['ask-cc1208-win'].split('\r\n').length, win.split('\n').length, '行数与原文一致');
  assert.equal(onMac['ask-cc1208-said'], said.replace(/\n/g, '\r\n'), '卡上写了 Windows / 命令提示符 ⇒ \\r\\n');
  const onWin = await copied('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36');
  assert.equal(onWin['ask-cc1208-mac'], mac.replace(/\n/g, '\r\n'), '在 Windows 上打开板 ⇒ 一律 \\r\\n');
  assert.equal(onWin['ask-cc1208-mac'].replace(/\r\n/g, '\n'), mac, '换行之外一字不差');
});

// owe1208:方案 sink-rootfix-1207 第一步 —— ④ 普通卡停手到点(写了字 10 分钟)页面要跟伺服一样算「交给这条线了」,点过「记下」的写明这条线看得到;
//   欠账行上的小标:改稿中灰、过约定时间琥珀(不标红)、新稿已交写「等你看」。
test('owe1208 普通卡停手到点显示已交、记下写明看得到;欠账行小标三态且不标红', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  const card = id => `<article class="card" data-ack="${id}" data-since="${stamp(now - 3600e3)}"><div class="stripe s-warn"></div><div class="body">
    <div class="top"><div class="chips"><span class="chip id">无卡号</span></div><h2 class="q">主图换白底这样行吗 owe1208 ${id}?</h2>
    <p class="lede">主图换白底这样行吗?</p></div></div></article>`;
  const yours = ['ask-owe-idle', 'ask-owe-kept', 'ask-owe-draft'].map(card).join('\n');
  const answers = {
    'ask-owe-idle': { choice: '', note: '背景再白一点 owe1208', ts: iso(now - 12 * 60e3) },
    'ask-owe-kept': { choice: '', note: '标题改中文 owe1208', ts: iso(now - 30e3), keep: iso(now - 30e3) },
    'ask-owe-draft': { choice: '', note: '还在写 owe1208', ts: iso(now - 30e3) },
  };
  const row = (ack, extra, title, eta = md(now + 864e5)) => `<div class="crow" data-status="doing" data-ack="${ack}"${eta ? ` data-eta="${eta}"` : ''} data-created="${stamp(now - 864e5)}" ${extra}>
    <span class="mk"></span><span class="txt"><b>${title}</b><span class="why">在改。下一步:本线交新稿</span></span></div>`;
  const rows = [
    row('r-owe-doing', `data-owe="${stamp(now + 5 * 36e5)}" data-owe-kind="打回"`, '主图换白底 owe1208'),
    row('r-owe-noeta', `data-owe="${stamp(now + 5 * 36e5)}" data-owe-kind="打回"`, '没写预计日 owe1208', ''),
    row('r-owe-late', `data-owe="${stamp(now + 5 * 36e5)}" data-owe-kind="补充"`, '标题改中文 owe1208', md(now - 2 * 864e5)),
    row('r-owe-sent', `data-owe="${stamp(now - 36e5)}" data-owe-kind="打回" data-owe-sent="${stamp(now - 60e3)}" data-you="decide"`, '价格改上限 owe1208'),
    row('r-owe-sent2', `data-owe="${stamp(now - 36e5)}" data-owe-kind="打回" data-owe-sent="${stamp(now - 60e3)}"`, '新稿已交但没标要你 owe1208'),
    row('r-owe-none', '', '没欠账的行 owe1208'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 1400 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/owe1208.html') return route.fulfill({ contentType: 'text/html', body: shell(yours, rows, now) });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answers') return route.fulfill({ json: { answers } });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://owe1208.test/owe1208.html');
  const mark = id => page.locator(`article[data-ack="${id}"] .ans-mark`);
  await mark('ask-owe-idle').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.ans-mark').length >= 3 && [...document.querySelectorAll('.ans-mark')].every(m => m.textContent));
  assert.match(await mark('ask-owe-idle').textContent(), /草稿未发/, '未显式发送即使超过 10 分钟也绝不自动算交');
  assert.match(await mark('ask-owe-kept').textContent(), /草稿未发/);
  assert.equal(await page.locator('article[data-ack="ask-owe-idle"] .ans-save').textContent(), '保存并发送', '卡片保留显式「保存并发送」按钮');
  assert.equal(await page.locator('article[data-ack="ask-owe-draft"] .ans-save').textContent(), '保存并发送');
  assert.ok(Number(await page.locator('article[data-ack="ask-owe-idle"]').evaluate(el => getComputedStyle(el).opacity)) >= 0.9, '卡片别淡到读不清');
  assert.match(await mark('ask-owe-draft').textContent(), /草稿未发/);
  const badge = ack => page.locator(`.crow[data-ack="${ack}"] .rowe`);
  assert.equal(await badge('r-owe-doing').textContent(), '你打回了 · 在改', '行上有预计日 ⇒ 小标不另写时刻(一行一个时间)');
  assert.match(await badge('r-owe-noeta').textContent(), /^你打回了 · 在改,\d\d-\d\d \d\d:\d\d 前交$/);
  assert.equal(await badge('r-owe-late').textContent(), '你补充了 · 已过约定时间', '逾期按行的预计日算,不按欠账时刻');
  assert.equal(await badge('r-owe-sent').textContent(), '你打回了 · 新稿已交,等你看');
  assert.equal(await badge('r-owe-sent2').textContent(), '你打回了 · 新稿已交', '行上没标要你就不写等你看');
  assert.doesNotMatch(await badge('r-owe-doing').evaluate(el => getComputedStyle(el).fontFamily), /mono/i, '小标不用等宽字体');
  assert.equal(await page.locator('.crow[data-ack="r-owe-none"] .rowe').count(), 0);
  assert.equal(await badge('r-owe-late').evaluate(el => el.classList.contains('rowe-late')), true);
  assert.equal(await badge('r-owe-sent').evaluate(el => el.classList.contains('rowe-late')), false, '新稿已交不再算逾期');
  const colors = await page.evaluate(() => {
    const probe = document.createElement('span'); probe.className = 'rmiss'; document.body.appendChild(probe);
    const crit = getComputedStyle(probe).color; probe.remove();
    return { crit, doing: getComputedStyle(document.querySelector('.crow[data-ack="r-owe-doing"] .rowe')).color,
             late: getComputedStyle(document.querySelector('.crow[data-ack="r-owe-late"] .rowe')).color };
  });
  assert.notEqual(colors.doing, colors.crit, '改稿中不标红');
  assert.notEqual(colors.late, colors.crit, '逾期也只是琥珀,不标红(第一步不上他的首屏)');
  assert.notEqual(colors.doing, colors.late);
  assert.deepEqual(errors, []);
});

// acc1208:验收按「谁提的谁验」(负责人卡 ask-bd176fa0)—— 线之间的内部事 / 机器派生的,行上写「等 X 线验收 · 不用你 / 已由 X 线验收」,
//   他随时能点「我不认,打回」写一句 ⇒ 记成回答 acc-<行号>(不通过),board.py 叫醒循环把行打开、以后验收归他。
test('acc1208 已由 X 线验收的行:小标两态、打回写一句记成 acc-<行号> 不通过', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now();
  const row = (ack, extra, title) => `<div class="crow" data-status="done" data-ack="${ack}" data-eta="${md(now)}" data-created="${stamp(now - 864e5)}" ${extra}>
    <span class="mk"></span><span class="txt"><b>${title}</b><span class="why">做完了。</span></span></div>`;
  const rows = [
    row('r-acc-wait', 'data-accept-by="示例-基建" data-accept-kind="line" data-accept-wait="1"', '修同步脚本的时区 acc1208'),
    row('r-acc-done', 'data-accept-by="状态板" data-accept-kind="machine" data-accept-note="重跑三次都过了"', '告警误报修掉 acc1208'),
    row('r-acc-none', '', '普通完成行 acc1208'),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 1400 } });
  const errors = [], posted = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/acc1208.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answer' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}'); posted.push(b);
      return route.fulfill({ json: { answers: { [b.id]: { choice: b.choice, note: b.note, ts: b.ts } } } });
    }
    if (pathname === '/_answers') return route.fulfill({ json: { answers: {} } });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://acc1208.test/acc1208.html');
  const chip = ack => page.locator(`.crow[data-ack="${ack}"] .racc`);
  await chip('r-acc-done').waitFor({ state: 'attached' });
  await page.evaluate(() => document.querySelectorAll('details').forEach(d => { d.open = true; }));   // 做完的行在折叠抽屉里,他点开才看到
  assert.equal(await chip('r-acc-wait').textContent(), '等 示例-基建 线验收 · 不用你');
  assert.equal(await page.locator('.crow[data-ack="r-acc-wait"] > .mk').textContent(), '○', '没验完不给绿勾');
  assert.equal(await page.locator('.crow[data-ack="r-acc-done"] > .mk').textContent(), '✓');
  assert.equal(await page.locator('.crow[data-ack="r-acc-done"] .racc-back').textContent(), '我不认,打回');
  assert.equal(await page.locator('.crow[data-ack="r-acc-done"] .racc-back').getAttribute('title'), '点了这件重新打开,以后验收归你');
  assert.equal(await chip('r-acc-done').textContent(), '已由 状态板 线验收');
  assert.match(await chip('r-acc-done').getAttribute('title'), /重跑三次都过了/);
  assert.equal(await page.locator('.crow[data-ack="r-acc-none"] .racc').count(), 0);
  assert.equal(await page.locator('.crow[data-ack="r-acc-done"] .racc-box').isVisible(), false, '没点打回前不出输入框');
  await page.locator('.crow[data-ack="r-acc-done"] .racc-back').click();
  await page.locator('.crow[data-ack="r-acc-done"] .racc-box input').fill('还是误报 acc1208');
  await page.locator('.crow[data-ack="r-acc-done"] .racc-box button').click();
  await page.waitForFunction(() => /你打回了/.test(document.querySelector('.crow[data-ack="r-acc-done"] .racc').textContent));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].id, 'acc-r-acc-done');
  assert.equal(posted[0].choice, '不通过');
  assert.equal(posted[0].note, '还是误报 acc1208');
  assert.equal(posted[0].q, '告警误报修掉 acc1208');
  assert.equal(await page.locator('.crow[data-ack="r-acc-done"] .racc-back').isVisible(), false, '打回后按钮收起');
  assert.doesNotMatch(await chip('r-acc-wait').evaluate(el => getComputedStyle(el).fontFamily), /mono/i);
  assert.deepEqual(errors, []);
});

// ⭐ 1208 没在真入口试过 / 答应的钟点(tried1208,board.py _tried_row_apply 记在行上,kit paintTried / promiseLate 现画):
//   ① data-untried 的行出「没在真入口试过」,链着这一行的卡顶同一枚;没有 data-untried 的不出(补 --tried 后摘掉)
//   ② data-eta-at 的行出「答应 HH:MM」;过了钟点、球不在他身上 ⇒ 行上和首屏都红「过了答应的时刻 HH:MM」;
//      说过赶不上、新钟点没到 ⇒ 橙「原定 HH:MM 已过,改到 HH:MM」;新钟点也过了 ⇒ 红「过了答应的时刻 新(原定 旧)」
//   ③ 首屏「最近的进展」那一行也挂「没在真入口试过」;头部过了答应时刻单独一句「不用你,机器已追」,不算进「标红的共 N 件」
test('tried1208 没在真入口试过的牌子(行 + 卡顶)与答应的钟点(行上 + 首屏标红)', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, hm, shell } = s;
  const now = new Date(2026, 11, 8, 23, 30).getTime(), D = 864e5;
  const row = (ack, eta, title, extra = '') => `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(eta)}" data-you="wait"
    data-created="${stamp(now - D)}" data-fp0="${stamp(now - D)}" data-upd="${stamp(now - 60e3)}" data-txt-at="${stamp(now - 60e3)}" ${extra}><span class="mk"></span>
    <span class="txt"><b>${title}</b><span class="why">现状:改了,还没在真入口试。下一步:今天装上看</span></span></div>`;
  const late = now - 5 * 60e3, soon = now + 90 * 60e3, early = now - 40 * 60e3, mid = now - 10 * 60e3;
  const rows = [
    row('tr-untried', now + D, '点重启更新没反应 tried1208', 'data-untried="没有 Windows 机器,等同事明早装"'),
    row('tr-tried', now + D, '向导能走完 tried1208', 'data-tried="在真手机上走完向导 → 最后一页显示已连上"'),
    row('tr-late', late, '给能装的版本 tried1208', `data-eta-at="${hm(late)}"`),
    row('tr-miss', late, '换上新版 tried1208', `data-eta-at="${hm(late)}" data-eta-at-new="${hm(soon)}" data-ontime-at="${stamp(now)}" data-ontime="miss" data-ontime-why="同事的笔记本还没装上"`),
    row('tr-soon', soon, '晚点交的事 tried1208', `data-eta-at="${hm(soon)}"`),
    row('tr-miss2', early, '改过钟点又过了 tried1208', `data-eta-at="${hm(early)}" data-eta-at-new="${hm(mid)}" data-ontime="miss" data-ontime-why="打包机坏了"`),
  ];
  const yours = `<article class="card" data-ack="ask-tr1208"><div class="body"><h2 class="q">点重启更新没反应:你看要不要先告诉同事</h2>
    <p>说的是 <a href="#row-tr-untried">那一行</a></p></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 460, height: 1600 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/tr.html') return route.fulfill({ contentType: 'text/html', body: shell(yours, rows, now) });
    return route.fulfill({ json: {} });
  });
  await page.clock.setFixedTime(now);
  await page.goto('https://tried1208.test/tr.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const mark = (ack, sel) => page.locator(`.crow[data-ack="${ack}"] ${sel}`);
  assert.equal(await mark('tr-untried', '.tried-mark').textContent(), '没在真入口试过');
  assert.equal(await mark('tr-tried', '.tried-mark').count(), 0, '有 --tried 的行不挂牌子');
  assert.equal(await page.locator('article[data-ack="ask-tr1208"] .tried-card-mark').textContent(), '没在真入口试过', '链着这一行的卡顶同一枚');
  assert.match(await page.locator('article[data-ack="ask-tr1208"] .tried-card-mark').getAttribute('title'), /没有 Windows 机器/);
  assert.equal(await mark('tr-soon', '.promise-mark').textContent(), '答应 ' + hm(soon));
  assert.equal(await mark('tr-soon', '.promise-late').count(), 0);
  assert.equal(await mark('tr-late', '.promise-mark.promise-late').textContent(), '过了答应的时刻 ' + hm(late));
  assert.equal(await mark('tr-miss', '.promise-mark.promise-moved').textContent(), `原定 ${hm(late)} 已过,改到 ${hm(soon)}`, '新钟点没到 ⇒ 橙,不红');
  assert.equal(await mark('tr-miss', '.promise-late').count(), 0);
  assert.equal(await mark('tr-miss2', '.promise-mark.promise-late').textContent(), `过了答应的时刻 ${hm(mid)}(原定 ${hm(early)})`);
  const red = await page.evaluate(() => Array.from(document.querySelectorAll('#fsx-host-digest a.fsx-row')).map(a => ({
    t: a.textContent, tag: ((a.querySelector('.nx-tag.nx-red') || {}).textContent || ''),
    amber: ((a.querySelector('.nx-tag.nx-amber') || {}).textContent || ''), tried: ((a.querySelector('.tried-mark') || {}).textContent || '') })));
  const by = k => red.find(x => x.t.includes(k)) || {};
  assert.equal(by('给能装的版本').tag, '过了答应的时刻 ' + hm(late), JSON.stringify(red));
  assert.equal(by('换上新版').tag || '', '', '改了钟点、新钟点没到 ⇒ 首屏不红');
  assert.equal(by('换上新版').amber, `原定 ${hm(late)} 已过,改到 ${hm(soon)}`);
  assert.equal(by('改过钟点又过了').tag, `过了答应的时刻 ${hm(mid)}(原定 ${hm(early)})`);
  assert.equal(by('点重启更新没反应').tried, '没在真入口试过', '首屏那一行也挂牌子');
  const say = await page.locator('#fsx-host-digest .fsx-dg-say').textContent();
  assert.match(say, /过了答应时刻 2 件 · 不用你,机器已追/, say);
  assert.doesNotMatch(say, /标红的共/, '过了答应时刻的不算进「标红」件数:' + say);
  assert.equal(by('晚点交的事').tag || '', '', '钟点没到不红');
  await page.clock.setFixedTime(soon + 60e3);
  await page.reload();
  assert.equal(await mark('tr-miss', '.promise-mark.promise-late').textContent(), '过了答应的时刻 01:00(原定 23:25)');

  assert.deepEqual(errors, []);
});

// ⭐ 1208 冷读老毛病(disp1208,没看过改动的人只看截图指出)+ 收卡后板顶残字。每条换回旧 kit.js 都会红。
//   ① 做完的行「卡在:」→ 有结论的标「经过:」、没结论的标「结果:」;「卡在:」只留给没做完的
//   ② / ④ 做完没写结论:灰标写明哪条线补、不用你管(与 board.py _NORES_TAG_FMT 同一句),不用红
//   ② 「要你的」空态人称统一「你」,写给 AI 的「⚠ 这一区每轮从零重建」不显示
//   ③ 排队区:只有空态 ⇒ 不折、空态在区头正下方;有内容 ⇒ 折叠那一行只说一次「点开看」,折进去的区头不再显示
//   收卡残字:--wait-for 等他、「要你的」里没有它的卡 ⇒ 首屏不说「在等你…」;板顶被 touch 收起的 .stale-you 不显示
test('disp1208 做完的行不像卡住 · 人称统一 · 排队区不重复 · 收卡后板顶不留旧话', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md } = s;
  const now = Date.now(), H = 36e5, D = 864e5;
  const crow = (ack, st, inner, extra = '') => `<div class="crow" data-status="${st}" data-ack="${ack}" data-eta="${md(now + D)}"
    data-created="${stamp(now - 2 * D)}" data-fp0="${stamp(now - 2 * D)}" data-upd="${stamp(now - H)}" data-txt-at="${stamp(now - H)}" ${extra}><span class="mk"></span>
    <span class="txt">${inner}</span></div>`;
  const rows = [
    crow('d-res', 'done', '<b>有结论的做完 disp1208</b><span class="res">合进主干了</span><span class="why">先查了日志</span>'),
    crow('d-nores', 'done', '<b>没结论的做完 disp1208</b><span class="why">改了两处配置</span>'),
    crow('b-stuck', 'blocked', '<b>真卡住的 disp1208</b><span class="why">接口还在报错</span>'),
    crow('w-wait', 'blocked', '<b>等同事的 disp1208</b><span class="why">等同事回报价</span>', 'data-you="wait" data-wait-for="同事回报价"'),
    crow('w-him', 'blocked', '<b>卡收了还写着等他 disp1208</b><span class="why">网关准备好了</span>', 'data-you="wait" data-wait-for="你拍「查记忆时把内容发给网关」那张隐私卡"'),
  ];
  const page = (title, queue) => `<!doctype html><html lang="zh"><meta charset="utf-8"><title>${title} 状态板</title>
    <link rel="stylesheet" href="/kit.css"><main class="wrap">
      <p data-gen="${Math.floor(now / 1000)}">disp1208</p>
      <div class="northstar"><span class="lab">大方向</span><p><b>资料搬出本地 disp1208</b></p>
        <span class="sub2" id="sy-sub"><span class="stale-you" id="sy" data-stale-you="12-08">等你定网盘后先小批量跑通</span><!--/stale-you--></span></div>
      <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
      <div class="empty" id="yours-empty"><b>✅ 此刻没有需要他的</b>
        <span id="yours-ai">⚠ 这一区<b>每轮从零重建</b> —— 拍完 / 做完当轮拿掉;「你交代的」里对应那行改状态。</span></div>
      <div class="zone"><h2>你交代的</h2></div>
      <article class="card" data-ack="ledger"><div class="body"><div class="checks">${rows.join('\n')}</div></div></article>
      ${queue}
    </main><script src="/kit.js"></script></html>`;
  const qEmpty = '<div class="zone"><h2>排队中的活</h2></div><div class="empty" id="queue-empty">队列为空</div>';
  const qFull = '<div class="zone"><h2>排队中的活</h2><span class="n">2 张开卡</span></div>'
    + '<details class="settled" id="q-list" open><summary>完整队列</summary><div class="inner"><div class="row">① 在做 —— 甲</div><div class="row">② 等某条线 —— 乙</div></div></details>';
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const errors = [];
  const open = async (name, body) => {
    const p = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
    p.on('pageerror', error => errors.push(error.message));
    await p.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (pathname === `/${name}.html`) return route.fulfill({ contentType: 'text/html', body });
      return route.fulfill({ json: {} });
    });
    await p.goto(`https://disp1208.test/${name}.html`);
    await p.locator('#fsx-host-digest').waitFor({ state: 'visible' });
    return p;
  };
  // 每条单独记、最后一起报:换回旧 kit.js 时能看到哪几条各自红了(红绿证据)
  const bad = [];
  const soft = new Proxy(assert, { get: (o, k) => (...args) => { try { return o[k](...args); } catch (e) { bad.push(e.message.split('\n')[0]); } } });
  const a = await open('a', page('测试', qEmpty));
  // ① 做完的行:有结论 ⇒「经过：」,没结论 ⇒「结果：」;真卡住的仍是「卡在：」
  const before = await a.evaluate(() => Object.fromEntries(['d-res', 'd-nores', 'b-stuck'].map(k => {
    const w = document.querySelector(`.crow[data-ack="${k}"] .why`);
    return [k, w ? getComputedStyle(w, '::before').content.replace(/"/g, '') : null];
  })));
  soft.equal(before['d-res'], '经过：', '做完、有结论:说明那段不叫「卡在」');
  soft.equal(before['d-nores'], '结果：', '做完、没结论:那段就是结果');
  soft.equal(before['b-stuck'], '卡在：', '没做完的照旧「卡在」');
  // ②④ 没写结论:灰标说哪条线补、不用你管;不用红;与 board.py 同一句
  const miss = await a.evaluate(() => {
    const m = document.querySelector('.crow[data-ack="d-nores"] .rlinemiss');
    const p = document.createElement('span'); p.style.color = 'var(--crit)'; document.body.appendChild(p); const crit = getComputedStyle(p).color; p.remove();
    return m ? { text: m.textContent, crit: getComputedStyle(m).color === crit, vis: m.checkVisibility({ checkVisibilityCSS: true }) } : null;
  });
  soft.ok(miss, '没结论的做完行挂着说明标');   // 做完的行默认收在抽屉里,这里只看有没有、说什么、什么色
  const fmt = (/^_NORES_TAG_FMT = "([^"]+)"/m.exec(fs.readFileSync(path.join(__dirname, '..', 'board.py'), 'utf8')) || [])[1];
  soft.ok(fmt, 'board.py 有 _NORES_TAG_FMT');
  soft.equal((miss || {}).text, String(fmt).replace('%s', '测试'), 'kit 与 board.py lint 同一句');
  soft.equal((miss || {}).crit, false, '不用红');
  soft.equal(await a.locator('.crow[data-ack="d-res"] .rlinemiss').count(), 0, '有结论的不挂');
  // ② 空态人称「你」,写给 AI 的那句不显示
  const yt = await a.locator('#yours-empty').innerText();
  soft.match(yt, /此刻没有需要你的/); soft.doesNotMatch(yt, /需要他的|每轮从零重建/);
  soft.equal(await a.locator('#yours-ai').isVisible(), false, '写给 AI 的那句不显示');
  // ③ 只有空态的排队区:不折,空态在区头正下方看得见,区头只一个
  soft.equal(await a.locator('#queue-empty').isVisible(), true);
  soft.equal(await a.locator('details.fold1:has(#queue-empty)').count(), 0, '只有空态 ⇒ 不折');
  soft.equal(await a.evaluate(() => { const z = document.getElementById('zone-排队中的活'); return !!z && z.nextElementSibling === document.getElementById('queue-empty'); }), true);
  // 收卡残字:首屏不说「在等你…」;等同事的照常
  const dg = await a.locator('#fsx-host-digest').innerText();
  soft.match(dg, /卡收了还写着等他 disp1208/, '那一行还在首屏');
  soft.doesNotMatch(dg, /你拍|在等你|隐私卡/, '卡收了:首屏不再说在等你拍');
  soft.match(dg, /等同事回报价/, '等别人的照常写');
  // 板顶 touch 收起的旧话不显示,大方向主句照常
  soft.equal(await a.locator('#sy').isVisible(), false, '.stale-you 不显示');
  soft.equal(await a.getByText('资料搬出本地 disp1208').isVisible(), true);
  // ③ 有内容的排队区:折叠那一行只说一次「点开看」;点开后区头不再显示一遍
  const b = await open('b', page('测试', qFull));
  const sum = await b.locator('details.fold1:has(#q-list) > summary').textContent();
  soft.equal((sum.match(/点开看/g) || []).length, 1, `折叠那一行:${sum}`);
  soft.match(sum, /排队中的活 · 2 张开卡/);
  await b.locator('details.fold1:has(#q-list) > summary').click();
  soft.equal(await b.locator('#q-list').isVisible(), true);
  soft.equal(await b.locator('#zone-排队中的活').isVisible(), false, '点开后不再出第二个「排队中的活」大标题');
  // 区头没写件数(只有内容)⇒ 折叠那一行不出「点开看 —— 点开看全集」
  const c = await open('c', page('测试', qFull.replace('<span class="n">2 张开卡</span>', '')));
  const sum2 = await c.locator('details.fold1:has(#q-list) > summary').textContent();
  soft.equal((sum2.match(/点开看/g) || []).length, 1, `折叠那一行:${sum2}`);
  soft.deepEqual(errors, []);
  assert.deepEqual(bad, [], '没过的:\n' + bad.join('\n'));
});

async function fde1209OpenCard(t, { playwright, css, shell }, card, now, viewport) {
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/board.html') {
      const html = shell(card, [], now).replace('<meta charset="utf-8">',
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">');
      return route.fulfill({ contentType: 'text/html', body: html });
    }
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://fde1209.test/board.html');
  return page;
}

test('客户项目甲1209 动手卡编号各占一行，原文放在图和按钮之间', { timeout: 60000 }, async t => {
  const setup = hf1205Setup();
  if (!setup) return t.skip('安装 Playwright 后运行浏览器用例');
  const { stamp } = setup;
  const now = Date.now();
  const card = `<article class="card" data-ack="ask-fde12090" data-since="${stamp(now)}"><div class="body"><div class="top">
    <h2 class="q">客户项目甲1209-e4c71a 动手回归</h2><div class="checks">
    <div class="crow"><span class="txt"><b>要你做的步骤</b><ul class="sub">
    <li>起始界面:设置页</li><li>怎么做:①打开设置 ②选账号 ③检查名称 ④打开权限 ⑤保存 ⑥回首页 ⑦核对</li>
    <li>等多久:一分钟</li><li>结果怎么给我:点做完了</li></ul></span></div></div>
    <div class="cimgs"><img alt="占位图"></div>
    <div class="otext"><div class="otext-h">背景</div><div class="otext-b">第一段<br>第二段</div></div>
    </div></div></article>`;
  const page = await fde1209OpenCard(t, setup, card, now, { width: 1120, height: 850 });
  const displayed = page.locator('[data-ack="ask-fde12090"]');
  const steps = displayed.locator('.vz-do-steps');
  await steps.waitFor();
  assert.equal(await steps.locator('.vz-step-how > div').count(), 7);
  const layout = await steps.evaluate(el => [...el.children].map(tile => ({
    top: tile.offsetTop, left: tile.offsetLeft, width: tile.offsetWidth, gridWidth: el.offsetWidth
  })));
  const [start, how, wait, result] = layout;
  assert.ok(start.top < how.top && how.top < wait.top && wait.top === result.top, JSON.stringify(layout));
  assert.equal(start.width, start.gridWidth);
  assert.equal(how.width, how.gridWidth);
  assert.ok(wait.left < result.left);
  assert.equal(await displayed.locator('.otext').evaluate(el => el.previousElementSibling.classList.contains('cimgs')), true);
  assert.equal(await displayed.locator('.otext').evaluate(el => el.nextElementSibling.classList.contains('checks')), true);
  await page.setViewportSize({ width: 375, height: 800 });
  assert.equal(await steps.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 1);
});

test('客户项目甲1209 原文卡在桌面首屏显示建议和选项，全文照显不折叠', { timeout: 60000 }, async t => {
  // 12-11 负责人卡 ask-de624d08「根本不需要考虑手机的」⇒ 原 375×812 改成桌面视口。
  const setup = hf1205Setup();
  if (!setup) return t.skip('安装 Playwright 后运行浏览器用例');
  const now = Date.now();
  const lines = Array.from({ length: 48 }, (_, i) => `第 ${i + 1} 行：客户项目甲1209-e4c71a 待核对的原文`);
  const card = `<article class="card" data-ack="ask-fde12091" data-since="${setup.stamp(now)}"><div class="body"><div class="top">
    <h2 class="q">要按这个建议做吗？请核对下面的原文后选一个</h2>
    <div class="checks">
      <div class="crow"><span class="txt"><b>我的建议</b><span class="res">先按建议试一遍</span></span></div>
      <div class="crow"><span class="txt"><b>选一个</b><div class="opts">
        <div class="opt pick" data-val="照建议做"><b>照建议做</b></div>
        <div class="opt" data-val="先等等"><b>先等等</b></div>
      </div></span></div>
    </div>
    <div class="otext"><div class="otext-h">背景</div><div class="otext-b">${lines.join('<br>')}</div></div>
    </div></div></article>`;
  const page = await fde1209OpenCard(t, setup, card, now, { width: 1280, height: 800 });
  const displayed = page.locator('[data-ack="ask-fde12091"]');
  const firstOption = displayed.locator('.vz-action .opt').first();
  await firstOption.waitFor();
  // 从打开的卡顶量首屏，避免总览区或其他卡的高度替代卡面断言。
  await displayed.evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
  const optionTop = await firstOption.evaluate(el => el.getBoundingClientRect().top);
  assert.ok(optionTop >= 0 && optionTop < 800, `选项顶边 ${optionTop}px`);
  for (const label of ['要你选一个', '我的建议']) {
    const bounds = await displayed.getByText(label, { exact: label === '我的建议' }).boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 800, `${label} ${JSON.stringify(bounds)}`);
  }
  assert.equal(await displayed.getByText(/展开全文|收起全文/).count(), 0);
  const text = displayed.locator('.otext-b');
  assert.ok(await text.isVisible());
  assert.ok((await text.textContent()).includes(lines.at(-1)));
  const bounds = await text.boundingBox();
  const action = await displayed.locator('.vz-action').boundingBox();
  assert.ok(bounds.y >= action.y + action.height, '长原文应在建议和选项之后');
  assert.ok(await text.evaluate(el => el.clientHeight === el.scrollHeight), '原文应完整显示');
});

test('accept-note1212 验收卡可选补充框与旧会话面板接班提示', { timeout: 60000 }, async t => {
  const s = hf1205Setup();
  if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now();
  const card = `<article class="card" data-ack="ask-an121201" data-since="${stamp(now)}" data-accept="1" data-accept-fmt="2" data-done-state="done">
    <div class="body"><div class="top"><h2 class="q">accept-note-5e19 验收测试做好了,验收通过吗?</h2>
    <div class="checks"><div class="crow"><span class="txt"><div class="opts">
    <div class="opt pick" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div>
    </div></span></div></div></div></div></article>`;
  const html = shell(card, [], now);
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());

  async function runCase(sMark, handoffPayload) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await ctx.newPage();
    const posts = [];
    const answers = {};
    await page.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (u.pathname === '/board.html') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (u.pathname === '/kit.css') return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: css });
      if (u.pathname === '/kit.js') return route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: kit });
      if (u.pathname === '/_pane-handoff') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(handoffPayload) });
      if (u.pathname === '/_answers') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answers }) });
      if (u.pathname === '/_answer') {
        const body = route.request().postDataJSON();
        posts.push(body);
        answers[body.id] = { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answers }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://board.test/board.html' + (sMark ? '?s=' + sMark : ''), { waitUntil: 'networkidle' });
    return { ctx, page, posts, answers };
  }

  // 1) 未换棒会话：不显示接班横幅；填补充后点「不通过」带出补充
  const c1 = await runCase('aaaaaaaaaa', { handed_off: false });
  assert.equal(await c1.page.locator('.pane-handoff-banner').count(), 0);
  const accCard = c1.page.locator('article[data-ack="ask-an121201"]');
  await accCard.locator('.ans-accept-lab').waitFor();
  await accCard.locator('.ans-note').fill('介于通过和不通过之间：样式可以，文案再改短');
  if (process.env.KIT_TEST_SHOTS) await accCard.screenshot({ path: path.join(process.env.KIT_TEST_SHOTS, 'accept-note-1.png') });
  await accCard.locator('.opt.ans-opt', { hasText: '不通过' }).click();
  await accCard.getByRole('button', { name: '保存并发送' }).click();
  await c1.page.waitForFunction(() => /已发送.*未接手/.test(document.querySelector('article[data-ack="ask-an121201"] .ans-foot-status')?.textContent || ''));
  assert.equal(c1.posts.at(-1).choice, '不通过');
  assert.equal(c1.posts.at(-1).note, '介于通过和不通过之间：样式可以，文案再改短');
  assert.equal((await accCard.locator('.ans-hint').textContent()).includes('由 客户项目甲-总控 v1.6 处理'), false);
  await c1.ctx.close();

  // 2) 不填补充点「不通过」+「保存并发送」
  const c2 = await runCase('aaaaaaaaaa', { handed_off: false });
  const accCard2 = c2.page.locator('article[data-ack="ask-an121201"]');
  await accCard2.locator('.opt.ans-opt', { hasText: '不通过' }).click();
  await accCard2.getByRole('button', { name: '保存并发送' }).click();
  await c2.page.waitForFunction(() => /已发送.*未接手/.test(document.querySelector('article[data-ack="ask-an121201"] .ans-foot-status')?.textContent || ''));
  assert.equal(c2.posts.at(-1).choice, '不通过');
  assert.equal(c2.posts.at(-1).note, '');
  await c2.ctx.close();

  // 先写补充，再点通过应只发一次，带上完整补充。
  const c2b = await runCase('aaaaaaaaaa', { handed_off: false });
  const accCard2b = c2b.page.locator('article[data-ack="ask-an121201"]');
  await accCard2b.locator('.ans-note').fill('先通过,下次文案再短一点');
  await accCard2b.locator('.opt.ans-opt[data-val="通过"]').click();
  await c2b.page.waitForFunction(() => /已发送/.test(document.querySelector('article[data-ack="ask-an121201"] .ans-foot-status')?.textContent || ''), null, {timeout: 3500});
  assert.equal(c2b.posts.filter(p=>p.intent==='send').length,1);
  assert.ok(c2b.answers['ask-an121201'].sub);
  assert.equal(c2b.posts.at(-1).choice, '通过');
  assert.equal(c2b.posts.at(-1).note, '先通过,下次文案再短一点');
  if (process.env.KIT_TEST_SHOTS) await accCard2b.screenshot({ path: path.join(process.env.KIT_TEST_SHOTS, 'accept-note-pass.png') });
  await c2b.ctx.close();

  // 3) 旧会话面板：顶部显示接班横幅，提交答复时当场提示由接班会话处理
  const c3 = await runCase('bbbbbbbbbb', { handed_off: true, to_title: '客户项目甲-总控 v1.6', to_baton: 'v1.6', to_mark: 'aaaaaaaaaa' });
  const banner = c3.page.locator('.pane-handoff-banner');
  await banner.waitFor();
  assert.equal((await banner.textContent()).trim(), '已交给 客户项目甲-总控 v1.6,在那边的对话右侧看');
  const accCard3 = c3.page.locator('article[data-ack="ask-an121201"]');
  await accCard3.locator('.opt.ans-opt', { hasText: /^\s*通过/ }).click();
  await accCard3.getByRole('button', { name: '保存并发送' }).click();
  await c3.page.waitForFunction(() => document.querySelector('article[data-ack="ask-an121201"] .ans-hint')?.textContent?.includes('答复已送到这块板,由 客户项目甲-总控 v1.6 处理'));
  if (process.env.KIT_TEST_SHOTS) await c3.page.screenshot({ path: path.join(process.env.KIT_TEST_SHOTS, 'accept-note-2.png') });
  await c3.ctx.close();
});

test('acc-batch1212 去掉 2 小时窗口合组与板级全部通过横条', { timeout: 60000 }, async t => {
  const s = hf1205Setup();
  if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now(), D = 864e5, H = 36e5;
  const accCard = (id, since, title, extra = '') => `<article class="card" data-ack="${id}" data-since="${stamp(since)}" data-accept="1" data-accept-fmt="2" data-done-state="done"${extra}>
    <div class="body"><div class="top"><h2 class="q">${title}</h2>
    <div class="checks"><div class="crow"><span class="txt"><div class="opts">
    <div class="opt pick" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div>
    </div></span></div></div></div></div></article>`;
  const askedCard = (id, since) => `<article class="card" data-ack="${id}" data-since="${stamp(since)}" data-accept="1" data-asked="1" data-accept-fmt="2">
    <div class="body"><div class="top"><h2 class="q">你问的问题已有答复</h2>
    <div class="checks"><div class="crow"><span class="txt"><div class="opts">
    <div class="opt" data-val="通过"><b>看过了</b></div><div class="opt" data-val="不通过"><b>没答到点上</b></div>
    </div></span></div></div></div></div></article>`;
  const dropCard = (id, since) => `<article class="card" data-ack="${id}" data-since="${stamp(since)}" data-accept="1" data-drop="1" data-accept-fmt="2">
    <div class="body"><div class="top"><h2 class="q">这件建议不做了</h2>
    <div class="checks"><div class="crow"><span class="txt"><div class="opts">
    <div class="opt" data-val="同意不做"><b>同意不做</b></div><div class="opt" data-val="接着做"><b>接着做</b></div>
    </div></span></div></div></div></div></article>`;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());

  async function openBoard(cardsHtml) {
    const html = shell(cardsHtml, [], now);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 960 } });
    const page = await ctx.newPage();
    const errors = [];
    const posts = [];
    const answers = {};
    page.on('pageerror', err => errors.push(err.message));
    await page.route('**/*', async route => {
      const u = new URL(route.request().url());
      if (u.pathname === '/board.html') return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      if (u.pathname === '/kit.css') return route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: css });
      if (u.pathname === '/kit.js') return route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: kit });
      if (u.pathname === '/_answers') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answers }) });
      if (u.pathname === '/_answer') {
        const body = route.request().postDataJSON();
        posts.push(body);
        if (body.clear) delete answers[body.id];
        else answers[body.id] = { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ answers }) });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    await page.goto('http://acc-batch-1212.test/board.html', { waitUntil: 'networkidle' });
    return { ctx, page, posts, answers, errors };
  }

  // 1) 同一条线 5 张验收卡，挂出时间分散在 3 天 ⇒ 合成 1 张组卡
  const c1 = await openBoard([
    accCard('ask-ab-1', now - 3 * D, 'acc-batch-1212 改动 1'),
    accCard('ask-ab-2', now - 2 * D - 5 * H, 'acc-batch-1212 改动 2'),
    accCard('ask-ab-3', now - 2 * D, 'acc-batch-1212 改动 3'),
    accCard('ask-ab-4', now - 1 * D, 'acc-batch-1212 改动 4'),
    accCard('ask-ab-5', now - 2 * H, 'acc-batch-1212 改动 5'),
  ].join('\n'));
  assert.equal(await c1.page.locator('section.acc-grp').count(), 1);
  assert.equal(await c1.page.locator('section.acc-grp .acc-grp-t').textContent(), '测试 这批 5 件改动等你验收');
  assert.equal(await c1.page.locator('section.acc-grp article.card').count(), 5);
  assert.match(await c1.page.locator('#fsx-host-you .fsx-ht small').textContent(), /5 件验收可一键全过/);
  assert.deepEqual(c1.errors, []);
  await c1.ctx.close();

  // 2 & 3) 两条线各 3 张 + 1 张单张 + 1 张回答卡 + 1 张想不做卡 ⇒ 横条显示 7 件；
  //        先在其中 1 张写补充点「不通过」，再点「全部通过」⇒ POST 共 6 次 choice=通过 带 sub、
  //        那 1 张保持不通过、回答卡与想不做卡无 POST、横条提示含「你答过的 1 件照你答的」
  const c2 = await openBoard([
    accCard('ask-ab-a1', now - 3 * D, '线甲改动 1', ' data-proj-from="线甲"'),
    accCard('ask-ab-a2', now - 2 * D, '线甲改动 2', ' data-proj-from="线甲"'),
    accCard('ask-ab-a3', now - 1 * D, '线甲改动 3', ' data-proj-from="线甲"'),
    accCard('ask-ab-b1', now - 3 * D, '线乙改动 1', ' data-proj-from="线乙"'),
    accCard('ask-ab-b2', now - 1 * D, '线乙改动 2', ' data-proj-from="线乙"'),
    accCard('ask-ab-b3', now - 3 * H, '线乙改动 3', ' data-proj-from="线乙"'),
    accCard('ask-ab-s1', now - 2 * H, '本线单张改动'),
    askedCard('ask-ab-asked', now - 1 * H),
    dropCard('ask-ab-drop', now - 1 * H),
  ].join('\n'));
  const bar = c2.page.locator('.acc-board-bar');
  await bar.waitFor({ state: 'visible' });
  assert.equal(await bar.locator('.acc-board-t').textContent(), '这块板 7 件改动等你验收');
  assert.match(await c2.page.locator('#fsx-host-you .fsx-ht small').textContent(), /7 件验收可一键全过/);
  const rejectCard = c2.page.locator('article[data-ack="ask-ab-a2"]');
  await rejectCard.locator('.ans-note').fill('这一件文案还要再改');
  await rejectCard.locator('.opt.ans-opt', { hasText: '不通过' }).click();
  await rejectCard.getByRole('button', { name: '保存并发送' }).click();
  await c2.page.waitForFunction(() => /已发送.*未接手/.test(document.querySelector('article[data-ack="ask-ab-a2"] .ans-foot-status')?.textContent || ''));
  const postsBeforeBatch = c2.posts.length;
  await bar.locator('.acc-board-all').click();
  await c2.page.waitForFunction(() => /你答过的 1 件照你答的/.test(document.querySelector('.acc-board-hint')?.textContent || ''));
  const batchPosts = c2.posts.slice(postsBeforeBatch);
  assert.equal(batchPosts.length, 6);
  assert.deepEqual(batchPosts.map(p => p.id).sort(), ['ask-ab-a1', 'ask-ab-a3', 'ask-ab-b1', 'ask-ab-b2', 'ask-ab-b3', 'ask-ab-s1']);
  for (const p of batchPosts) {
    assert.equal(p.choice, '通过');
    assert.ok(p.sub, '批量通过应带 sub');
  }
  assert.equal(c2.answers['ask-ab-a2'].choice, '不通过');
  assert.equal(c2.answers['ask-ab-a2'].note, '这一件文案还要再改');
  assert.equal(c2.posts.some(p => p.id === 'ask-ab-asked' || p.id === 'ask-ab-drop'), false);
  assert.match(await bar.locator('.acc-board-hint').textContent(), /已替你逐张点了 6 件通过;你答过的 1 件照你答的/);
  assert.deepEqual(c2.errors, []);
  await c2.ctx.close();

  // 4) 只有 3 张可合卡 ⇒ 没有横条（组卡照旧）
  const c3 = await openBoard([
    accCard('ask-ab-t1', now - 2 * D, '三张改动 1'),
    accCard('ask-ab-t2', now - 1 * D, '三张改动 2'),
    accCard('ask-ab-t3', now - 1 * H, '三张改动 3'),
  ].join('\n'));
  assert.equal(await c3.page.locator('section.acc-grp').count(), 1);
  assert.equal(await c3.page.locator('.acc-board-bar').count(), 0);
  assert.deepEqual(c3.errors, []);
  await c3.ctx.close();
});


test('旧方案页隐藏后仍保护输入焦点、草稿和零尺寸布局，安全后才保存滚动并换页', async () => {
  const source = require('node:child_process').execFileSync('python3', ['-B', '-c',
    "import runpy; print(runpy.run_path('boards-server.py')['Handler'].PLAN_REFRESH_JS)"],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  let now = 0, reloads = 0, dirty = false;
  const intervals = {}, events = {}, storage = new Map([['plan-scroll:a.html', '320']]);
  const layout = { clientWidth: 800, clientHeight: 600 };
  const document = {
    hidden: true, activeElement: { tagName: 'TEXTAREA' }, documentElement: layout,
    querySelectorAll: () => [], querySelector: s => s.includes(".float") || dirty, getElementById: () => ({}),
    addEventListener: (name, cb) => { events[name] = cb; }
  };
  const ctx = {
    document, Date: { now: () => now }, location: { pathname: '/proposals/a.html', reload: () => reloads++ },
    fetch: async () => ({ ok: true, json: async () => ({ mtime: now, answers: {} }) }),
    setInterval: (cb, ms) => { intervals[ms] = cb; }, addEventListener() {},
    history: {}, requestAnimationFrame: cb => cb(), scrollTo: (_, y) => { ctx.scrollY = y; },
    sessionStorage: { getItem: k => storage.get(k), removeItem: k => storage.delete(k), setItem: (k,v) => storage.set(k,v) }
  };
  ctx.window = ctx;
  vm.runInNewContext(source, ctx);
  await flush();
  assert.equal(ctx.scrollY, 320);
  assert.equal(storage.size, 0);
  now = 61000;
  intervals[15000]();
  await flush();
  assert.equal(reloads, 0, '隐藏时输入框仍有焦点');
  document.activeElement = null;
  dirty = true;
  events.visibilitychange();
  intervals[1000]();
  assert.equal(reloads, 0, '还有未交编辑');
  dirty = false;
  layout.clientWidth = 0;
  intervals[1000]();
  assert.equal(reloads, 0, '布局不可用');
  layout.clientWidth = 800;
  ctx.scrollY = 510;
  intervals[1000]();
  assert.equal(reloads, 1);
  assert.equal(storage.get('plan-scroll:a.html'), '510');
});

test('旧方案页默认推荐不挡刷新，改选或取消默认项才挡刷新', async () => {
  const source = require('node:child_process').execFileSync('python3', ['-B', '-c',
    "import runpy; print(runpy.run_path('boards-server.py')['Handler'].PLAN_REFRESH_JS)"],
    { cwd: path.resolve(__dirname, '..'), encoding: 'utf8' });
  for (const type of ['radio', 'checkbox']) {
    let now = 0, reloads = 0;
    const intervals = {};
    const decision = { id: 'pick', classList: { contains: () => false },
      querySelectorAll: () => [recommended, other].filter(input => input.checked) };
    const recommended = { type, value: '推荐', checked: true, defaultChecked: true, closest: () => decision };
    const other = { ...recommended, value: '另一项', checked: false, defaultChecked: false };
    const document = {
      hidden: true, documentElement: { clientWidth: 800, clientHeight: 600 },
      querySelector: selector => selector.includes('.float'),
      querySelectorAll: selector => selector.includes('input:checked') ?
        [recommended, other].filter(input => input.checked) : [recommended, other],
      addEventListener() {}, getElementById: () => ({}),
    };
    const ctx = {
      document, Date: { now: () => now }, location: { pathname: '/proposals/a.html', reload: () => reloads++ },
      fetch: async () => ({ ok: true, json: async () => ({ mtime: now, answers: {} }) }),
      setInterval: (cb, ms) => { intervals[ms] = cb; }, addEventListener() {},
    };
    ctx.window = ctx;
    vm.runInNewContext(source, ctx);
    await flush();
    now = 61000;
    recommended.checked = false;
    other.checked = type === 'radio';
    intervals[15000]();
    await flush();
    assert.equal(reloads, 0, type + ' 更改后应保留未提交选择');
    recommended.checked = true;
    other.checked = false;
    intervals[1000]();
    assert.equal(reloads, 1, type + ' 恢复原选择后应等同默认勾选');
  }
});

test('组内与全板单张按真实回执汇总，保留已答和本地选择', async () => {
  const sent = [], groupHint = {}, hint = {};
  const ctx = load({
    ACC_PASS_INFLIGHT: new Map(), ANS: { answered: { note: '有补充' } },
    accRecOf: id => ({ id, opts: id === 'missing' ? [] : [{ title: '通过' }],
      localEdit: id === 'draft', pick: '不通过' }),
    ansPick: async rec => { sent.push(rec.id); return rec.id === 'ok'; }
  }, ['accAllPass', 'accBoardAllPass']);
  const cards = ['ok', 'answered', 'missing'];
  await ctx.accBoardAllPass({ list: [{ cards, host: { querySelector: () => groupHint } }],
    passable: [...cards, 'draft', 'failed'], byCard: new Set(cards) }, hint);
  assert.deepEqual(sent, ['ok', 'failed']);
  assert.match(groupHint.textContent, /1 件「通过」.*答过的 1 件.*1 件没点上/);
  assert.match(hint.textContent, /1 件通过.*答过的 2 件.*2 件没交上/);
});

test('sweepfix-ui-1213 组内与全板重叠点击共用在途回执', async () => {
  const cards = ['pending', 'answered', 'missing', 'single'].map(id => ({ id }));
  const records = cards.filter(cd => cd.id !== 'missing').map(cd => ({
    cd, id: cd.id, opts: [{ title: '通过' }],
  }));
  const writes = [];
  let finish;
  const delayed = new Promise(resolve => { finish = resolve; });
  const context = { ANS_CARDS: records, ANS: { answered: { choice: '不通过' } },
    ACC_PASS_INFLIGHT: new Map(),
    ansPick(rec) {
      writes.push(rec.id);
      return rec.id === 'pending' ? delayed : Promise.resolve(true);
    },
  };
  const helpers = ['accRecOf', 'accAllPass', 'accBoardAllPass'];
  load(context, helpers);
  const groupHint = {}, boardHint = {};
  const group = { cards: cards.slice(0, 3), host: { querySelector: () => groupHint } };
  const groupRun = context.accAllPass(group, groupHint);
  const boardRun = context.accBoardAllPass({
    list: [group], passable: cards, byCard: new Map(group.cards.map(cd => [cd, group])),
  }, boardHint);
  finish(false);
  await Promise.all([groupRun, boardRun]);
  assert.deepEqual(writes, ['pending', 'single']);
  assert.match(groupHint.textContent, /1 件照你答的;1 件没交上.*;1 件没点上/);
  assert.match(boardHint.textContent, /点了 1 件通过;.*1 件照你答的;2 件没交上/);
});

test('sweepfix-ui-1213 全文直显路径移除折叠实现', () => {
  assert.doesNotMatch(kit, /\b(?:vzBig|VZ_CIRC|tameBlock|wShort)\b/);
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  assert.doesNotMatch(css, /\.tame-(?:more|full|log|numhead|num|date|sum)\b/);
});

test('sweepfix-ui-1213 旧方案页隐藏时也检查输入、草稿和布局，安全后恢复滚动', { timeout: 30000 }, async t => {
  const setup = hf1205Setup();
  if (!setup) return t.skip('安装 Playwright 后运行浏览器用例');
  const server = path.join(__dirname, '..', 'boards-server.py');
  const refresh = require('node:child_process').execFileSync('python3', ['-B', '-c', [
    'import runpy, sys',
    "handler = runpy.run_path(sys.argv[1])['Handler']",
    'request = handler.__new__(handler)',
    "request.path = '/_plan-refresh.js'",
    "request._send_bytes = lambda code, body, *_: sys.stdout.buffer.write(body) if code == 200 else sys.exit(code)",
    'request.do_GET()',
  ].join('\n'), server], { encoding: 'utf8' });
  const browser = await setup.playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'https://sweepfix-ui-1213.invalid/proposals/legacy.html';
  let visits = 0, mtime = 1000, prev = {};
  await page.clock.install();
  await page.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/_plan-refresh.js') {
      return route.fulfill({ contentType: 'application/javascript', body: refresh });
    }
    if (pathname === '/_answers') return route.fulfill({ json: { mtime, answers: {}, prev } });
    if (route.request().url() !== url) return route.abort();
    visits++;
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <div class="decision" id="pick"><textarea class="note"></textarea></div>
      <div style="height:2200px"></div><script src="/_plan-refresh.js" defer></script>` });
  });
  const first = page.waitForResponse('**/_answers?*');
  await page.goto(url);
  await first;
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.hasFocus = () => false;
  });
  await page.locator('textarea').focus();
  mtime = 2000;
  await page.clock.runFor(61000);
  assert.equal(visits, 1, '隐藏页有输入焦点时不得换页');
  await page.locator('textarea').fill('sweepfix-ui-1213 草稿');
  await page.locator('textarea').blur();
  await page.clock.runFor(16000);
  assert.equal(visits, 1, '失焦后仍未收到草稿回执');
  await page.evaluate(() => {
    window.scrollTo(0, 420);
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 0 });
  });
  prev = { pick: { note: 'sweepfix-ui-1213 草稿' } };
  await page.clock.runFor(16000);
  assert.equal(visits, 1, '布局不可用时不得换页');
  const reloaded = page.waitForEvent('load');
  await page.evaluate(() => { delete document.documentElement.clientHeight; });
  await page.clock.runFor(1500);
  await reloaded;
  await page.clock.runFor(200);
  assert.equal(visits, 2);
  assert.equal(await page.evaluate(() => window.scrollY), 420);
});

test('大卡七段长正文逐段全文直显', async t => {
  const setup = hf1205Setup();
  if (!setup) return t.skip('安装 Playwright 后运行浏览器用例');
  const now = Date.now();
  const texts = Array.from({ length: 7 }, (_, i) => '第' + (i + 1) + '段。' + '完整保留背景。'.repeat(25) + '段末');
  const rows = texts.map(text => `<div class="crow"><span class="txt"><b>背景</b><span class="why">${text}</span></span></div>`);
  const card = `<article class="card" data-ack="ask-long1213" data-since="${setup.stamp(now)}">
    <div class="body"><div class="top"><h2 class="q">核对全文</h2>
    <div class="checks">${rows.join('')}</div></div></div></article>`;
  const page = await fde1209OpenCard(t, setup, card, now, { width: 1120, height: 850 });
  const visible = page.locator('[data-ack="ask-long1213"] .why:visible');
  assert.deepEqual(await visible.allInnerTexts(), texts);
  assert.equal(await visible.evaluateAll(nodes => nodes.every(el => el.scrollHeight <= el.clientHeight + 1)), true);
});

test('selfclose1213 当天后台自收汇总行展开与重开发出知会请求', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now();
  const dNow = new Date(now);
  const pad = n => ('0' + n).slice(-2);
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayIso1 = `${ymd(dNow)}T14:20:00+08:00`;
  const todayIso2 = `${ymd(dNow)}T10:05:00+08:00`;
  const yestIso = `${ymd(new Date(now - 864e5))}T19:30:00+08:00`;
  const mkRow = (ack, name, sum, tested, scIso) =>
    `<div class="crow" data-status="done" data-ack="${ack}" data-eta="${md(now)}" data-name="${name}" data-sum="${sum}" data-selfclosed="${scIso}" data-selfclose-tested="${tested}">` +
    `<span class="mk"></span><span class="txt"><b>${name}</b><span class="res">自收:${sum}</span></span></div>`;
  const rows = [
    mkRow('r-sc-1', '钩子计数修正', '修正钩子内部重复累加', '12/12 passed', todayIso1),
    mkRow('r-sc-2', '日志清理加速', '改用增量截断减少 IO', '自检 8/8', todayIso2),
    mkRow('r-sc-old', '昨日后台整理', '清理过期缓存键', '5/5', yestIso),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 1400 } });
  const errors = [], posted = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (pathname === '/selfclose1213.html') return route.fulfill({ contentType: 'text/html', body: shell('', rows, now) });
    if (pathname === '/selfclose1213-empty.html') return route.fulfill({ contentType: 'text/html', body: shell('', [rows[2]], now) });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answer' && req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}'); posted.push(b);
      return route.fulfill({ json: { answers: { [b.id]: { choice: b.choice, note: b.note, ts: b.ts, sub: b.sub } } } });
    }
    if (pathname === '/_answers') return route.fulfill({ json: { answers: {} } });
    return route.fulfill({ json: {} });
  });
  await page.goto('https://selfclose1213.test/selfclose1213.html');
  const bar = page.locator('.rselfclose');
  await bar.waitFor({ state: 'attached' });
  // 首屏折叠账本时展开账本以便点击
  await page.evaluate(() => {
    const l = document.querySelector('.fsx-ledger');
    if (l) l.open = true;
  });
  assert.equal(await bar.locator('summary').textContent(), '今天线自己收了 2 件后台改动');
  assert.equal(await bar.evaluate(el => el.open), false, '汇总行默认折叠');
  await bar.locator('summary').click();
  assert.equal(await bar.evaluate(el => el.open), true, '点开后展开');
  const items = bar.locator('.rselfclose-item');
  assert.equal(await items.count(), 2, '只算当天 2 条，昨日不计入');
  const firstText = await items.nth(0).textContent();
  assert.match(firstText, /钩子计数修正/);
  assert.match(firstText, /修正钩子内部重复累加/);
  assert.match(firstText, /12\/12 passed/);
  assert.match(firstText, /14:20/);
  const resp = page.waitForResponse(r => new URL(r.url()).pathname === '/_answer');
  await items.nth(0).locator('.rselfclose-reopen').click();
  await resp;
  assert.equal(posted.length, 1);
  assert.equal(posted[0].page, 'selfclose1213.html');
  assert.equal(posted[0].id, 'selfclose-r-sc-1');
  assert.equal(posted[0].choice, '重开');
  assert.ok(posted[0].sub, '重开应带 sub 触发通知');
  assert.equal(await items.nth(0).locator('.rselfclose-reopen').textContent(), '已重开 · 已通知这条线');
  assert.equal(await items.nth(0).locator('.rselfclose-reopen').isDisabled(), true);

  await page.goto('https://selfclose1213.test/selfclose1213-empty.html');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.rselfclose').count(), 0, '无当天自收记录时不显示汇总行');
  assert.deepEqual(errors, []);
});

test('selfclose-vis-1213 首屏折叠排版下自收汇总行在要你的区可见且紧跟 passed-sum', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now();
  const dNow = new Date(now);
  const pad = n => ('0' + n).slice(-2);
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayIso = `${ymd(dNow)}T15:10:00+08:00`;
  const mkDone = (ack, name, sum, tested) =>
    `<div class="crow" data-status="done" data-ack="${ack}" data-eta="${md(now)}" data-name="${name}" data-sum="${sum}" data-selfclosed="${todayIso}" data-selfclose-tested="${tested}">` +
    `<span class="mk"></span><span class="txt"><b>${name}</b><span class="res">自收:${sum}</span></span></div>`;
  const mkDoing = (ack, name) =>
    `<div class="crow" data-status="doing" data-ack="${ack}" data-eta="${md(now)}" data-upd="${stamp(now)}" data-name="${name}">` +
    `<span class="mk"></span><span class="txt"><b>${name}</b><span class="why">现状:推进中。</span></span></div>`;
  const yourCard = `<article class="card" data-ack="ask-scvis-1" data-since="${stamp(now - 6e5)}" data-accept="1">` +
    `<div class="body"><div class="top"><h2 class="q">后台定时巡检策略已更新，请验收</h2></div>` +
    `<div class="checks"><div class="crow"><span class="mk"></span><span class="txt"><b>验收</b>` +
    `<div class="opts"><div class="opt" data-val="通过"><b>通过</b></div></div></span></div></div></div></article>`;
  const passedMark = `<div class="passed-mark" data-passed-at="${now - 12 * 60 * 1000}" data-passed-title="旧任务已通过">旧任务已通过</div>`;
  const rows = [
    mkDone('r-scvis-1', '后台索引重建', '改为增量构建减少锁表', '18/18 passed'),
    mkDoing('r-scvis-2', '队列清理任务'),
  ];
  const htmlNoPass = shell(yourCard, rows, now);
  const htmlWithPass = shell(yourCard + passedMark, rows, now);

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 1200 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('**/*', route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/scvis-nopass.html') return route.fulfill({ contentType: 'text/html', body: htmlNoPass });
    if (pathname === '/scvis-pass.html') return route.fulfill({ contentType: 'text/html', body: htmlWithPass });
    if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_answers') return route.fulfill({ json: { answers: {} } });
    return route.fulfill({ json: {} });
  });

  const inspect = () => page.evaluate(() => {
    const bar = document.querySelector('.rselfclose');
    const led = document.querySelector('#fsx-ledger');
    const ps = document.querySelector('details.passed-sum');
    let closedAncestor = false;
    if (bar) {
      for (let p = bar.parentElement; p; p = p.parentElement) {
        if (p.tagName === 'DETAILS' && !p.open) { closedAncestor = true; break; }
      }
    }
    return {
      fsxOn: document.body.classList.contains('fsx-on'),
      ledgerExists: !!led,
      ledgerOpen: led ? led.open : null,
      barExists: !!bar,
      inLedger: bar ? !!bar.closest('.fsx-ledger') : null,
      closedAncestor,
      visible: bar ? bar.offsetParent !== null : false,
      text: bar ? bar.innerText : '',
      psExists: !!ps,
      psVisible: ps ? ps.offsetParent !== null : false,
      rightAfterPassedSum: !!(bar && ps && bar.previousElementSibling === ps),
    };
  });

  // 1) 首屏折叠开启、无 passed-sum：不点开任何折叠即可见
  await page.goto('https://scvis1213.test/scvis-nopass.html');
  await page.locator('.rselfclose').waitFor({ state: 'attached' });
  const r1 = await inspect();
  assert.equal(r1.fsxOn, true, '样例页应启用首屏折叠排版 body.fsx-on');
  assert.equal(r1.ledgerExists, true, '样例页应生成折叠台账 #fsx-ledger');
  assert.equal(r1.ledgerOpen, false, '台账默认保持折叠');
  assert.equal(r1.inLedger, false, '自收汇总行不能落进 .fsx-ledger');
  assert.equal(r1.closedAncestor, false, '自收汇总行不能落进任何默认关着的 details');
  assert.equal(r1.visible, true, '自收汇总行 offsetParent 必须不为空');
  assert.match(r1.text, /今天线自己收了 1 件/);

  // 2) 页面已有 details.passed-sum：汇总行紧跟在它后面且均可见
  await page.goto('https://scvis1213.test/scvis-pass.html');
  await page.locator('.rselfclose').waitFor({ state: 'attached' });
  const r2 = await inspect();
  assert.equal(r2.fsxOn, true);
  assert.equal(r2.ledgerOpen, false);
  assert.equal(r2.psExists, true, '应渲染 details.passed-sum');
  assert.equal(r2.psVisible, true, 'passed-sum 应可见');
  assert.equal(r2.inLedger, false, '有 passed-sum 时自收汇总行也不能落进 .fsx-ledger');
  assert.equal(r2.closedAncestor, false);
  assert.equal(r2.visible, true, '有 passed-sum 时自收汇总行 offsetParent 必须不为空');
  assert.equal(r2.rightAfterPassedSum, true, '有 passed-sum 时汇总行须紧跟在 details.passed-sum 后面');
  assert.match(r2.text, /今天线自己收了 1 件/);
  assert.deepEqual(errors, []);
});

// ⭐ 1214 今天交代的先露、当天做完的结论看得见、同一件只露一行(dg1214;负责人 12-14 卡 ask-4e5bf656:
//   「最近的进展？那肯定要放在最前面啊……里面东西太乱太多了，而且根本看不懂……你给我16件事情，我怎么看得清楚啊？」)。
//   锁住:① 等你的真卡行 → 今天亲口交代的(新的在前)→ 过了预计 → 旧的他说的;旧事没结论不挤掉今天的 ② 今天做完的标「今天做完」+ 作者结论,
//   去掉派件编号和提交号;不是今天交代的做完行不挤占 ③ 同名 / 「你已验收通过「…」那一行」只露一行,另一行收在「其余」、点开跳原行
//   ④ 露出不超过 7 行,其余带件数、默认收起 ⑤ 1280×800 和 460 窄栏都不横向溢出,块在「要你做的」后面 ⑥ 空板不出块、不报错。
test('dg1214 最近的进展:今天交代的先露、新旧混排、同一件合并、今天做完有结论、展开与跳转、空数据', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = new Date(2026, 11, 14, 14, 30, 0).getTime(), H = 36e5, D = 864e5, t0 = new Date(now).setHours(0, 0, 0, 0);
  const ago = min => Math.max(now - min * 60e3, t0 + (300 - min) * 1000);   // 固定测试时钟在 14:30，按分钟先后落在今天
  const row = (ack, { st = 'doing', created, upd = now - 30 * 60e3, eta = now, title, why = '', res = '', extra = '' }) =>
    `<div class="crow" id="row-${ack}" data-status="${st}" data-ack="${ack}" data-eta="${md(eta)}" data-created="${stamp(created)}" data-fp0="${stamp(created)}"
    data-upd="${stamp(upd)}" data-txt-at="${stamp(upd)}" ${extra}><span class="mk"></span><span class="txt"><b>${title}</b>`
    + (why ? `<span class="why">${why}</span>` : '') + (res ? `<span class="res">${res}</span>` : '') + '</span></div>';
  const rows = [
    // 等你:挂在「要你的」那张真卡上
    row('r1214-card', { created: ago(15), title: '12-14 你说:后台帮手状态放哪 dg1214', why: '现状:查到右栏能读状态。下一步:你定位置。',
      extra: 'data-origin="you" data-name="后台帮手状态放哪" data-you="decide" data-you-card="ask-1214card"' }),
    // 今天交代的(按落行时刻:t2 20 分钟前、t3 做完 40 分钟前、t1 50 分钟前);t4 和 t2 同名、t5 指名 t1
    row('r1214-t2', { created: ago(20), title: '12-14 你说:导出页改版要快 dg1214', why: '现状:新版页面已画好(a1b2c3d4、/tmp/sample/runs/abc)。',
      extra: `data-origin="you" data-name="导出页改版" data-eta-what="测试线 ${md(now)} 交回改好的页面"` }),
    row('r1214-t3', { st: 'done', created: ago(40), upd: ago(5), title: '12-14 你说:导出按钮失灵 dg1214',
      res: '自收:导出改好了', extra: 'data-origin="you" data-name="导出按钮失灵" data-sum="导出改好了,已在真入口试过 #ab12;已回执状态板 #9c3d(3b41692a 在远端)"' }),
    row('r1214-t1', { created: ago(50), title: '12-14 你问:同步为什么慢 dg1214', why: '现状:找到慢在第二步。',
      extra: 'data-origin="you" data-asked="1" data-name="同步为什么慢" data-wait-for="同事补日志"' }),
    row('r1214-t4', { created: ago(60), title: '12-14 你说:导出页改版那件再催一下 dg1214', why: '现状:已转给测试线。', extra: 'data-origin="you" data-name="导出页改版"' }),
    row('r1214-t5', { st: 'done', created: ago(70), upd: ago(6), title: '可以 dg1214', res: '不用再验:你已验收通过「12-14 你问:同步为什么…」那一行',
      extra: 'data-origin="you" data-sum="同步那件你已点通过"' }),
    // 12-14 派活线插话:刚说的原话里整段写着别的行唯一的事名「同步为什么慢」⇒ 同一件,由真叫这个名字的 t1 当代表;
    //   只写了「导出按钮」(另一行事名「导出按钮失灵」的一截)⇒ 不是精确事名,不并
    row('r1214-t7', { created: ago(10), title: '你这个消息,同步为什么慢这事得赶紧弄完啊 dg1214', why: '你说 · 13:41 · 你的原话:「同步为什么慢这事得赶紧弄完啊」' , extra: 'data-origin="you"' }),
    row('r1214-t8', { created: ago(30), title: '12-14 你说:导出按钮颜色改一下 dg1214', why: '现状:颜色已改。', extra: 'data-origin="you"' }),
    // 12-14 派活线插话(第二轮):今天早上交代、早已做完的行,不能因「说了超过 2 小时」被当成没结论排到今天没做完的前面
    row('r1214-t9', { st: 'done', created: ago(250), upd: ago(4), title: '12-14 你说:早上的事 dg1214', res: '自收:做完了', extra: 'data-origin="you" data-name="早上的事" data-sum="早上的事已做完"' }),
    // 过了预计(不是今天交代的)
    row('r1214-late', { created: now - 3 * D, eta: now - D, title: '接口改造 dg1214', why: '现状:接口改好了,在等部署。' }),
    // 旧的他问的、没结论(3 天前,超过 2 小时没卡)× 6
    ...Array.from({ length: 6 }, (_, i) => row(`r1214-old${i}`, { created: now - 3 * D, upd: now - 5 * 60e3, eta: now + D,
      title: `旧事${i}还没结论 dg1214`, why: '现状:在查。', extra: 'data-asked="1"' + (i ? '' : ' data-name="constructor"') })),   // 事名叫 constructor 也不崩
    // 不是今天交代的做完行、以及 3 天前做完的:都不该挤进首屏
    row('r1214-doneo', { st: 'done', created: now - 3 * D, upd: ago(3), title: '经 别线:别人的活做完了 dg1214', res: '自收:做完了', extra: 'data-sum="别线的活做完了"' }),
    row('r1214-doneold', { st: 'done', created: now - 5 * D, upd: now - 3 * D, title: '三天前做完的 dg1214', res: '做完了', extra: 'data-origin="you" data-sum="早就做完了"' }),
  ];
  const card = `<article class="card" data-ack="ask-1214card" data-since="${stamp(now - 10 * 60e3)}"><div class="body"><div class="top">
    <h2 class="q">后台帮手状态放在右栏标题旁吗？</h2><a href="#row-r1214-card">那一行</a></div>
    <div class="checks"><div class="crow"><span class="mk"></span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="放">
    <b>放</b></div></div></span></div></div></div></article>`;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const errors = [];
  const open = async (w, h, body) => {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    await page.addInitScript(fixed => {
      const OrigDate = Date;
      function FixedDate(...args) {
        if (!(this instanceof FixedDate)) return new OrigDate(fixed).toString();
        return args.length ? new OrigDate(...args) : new OrigDate(fixed);
      }
      FixedDate.prototype = OrigDate.prototype;
      FixedDate.now = () => fixed;
      FixedDate.parse = OrigDate.parse;
      FixedDate.UTC = OrigDate.UTC;
      window.Date = FixedDate;
    }, now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (pathname === '/b.html') return route.fulfill({ contentType: 'text/html', body });
      return route.fulfill({ json: {} });
    });
    await page.goto('https://dg1214.test/b.html');
    return page;
  };
  const read = (page, sel) => page.evaluate(sel => Array.from(document.querySelectorAll(sel)).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
    const name = a.querySelector('.nx-t').cloneNode(true); name.querySelectorAll('.nx-tag, .fsx-dg-when, .fsx-dg-dup, .tried-mark').forEach(x => x.remove());
    const tag = a.querySelector('.nx-tag'), sub = a.querySelector('.fsx-dg-now'), dup = a.querySelector('.fsx-dg-dup');
    return { name: name.textContent.trim(), tag: tag ? tag.textContent : '', sub: sub ? sub.textContent : '', dup: dup ? dup.textContent : '',
      href: a.getAttribute('href'), done: a.classList.contains('fsx-dg-done'), overflow: a.scrollWidth > a.clientWidth + 1 };
  }), sel);
  const body = shell(card, rows, now);
  for (const [w, h] of [[1280, 800], [460, 900]]) {
    const page = await open(w, h, body);
    await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
    const vis = await read(page, '#fsx-host-digest a.fsx-row');
    // ④ 露出不超过 DG_VIS 7 行
    assert.ok(vis.length <= 7, `露出 ${vis.length} 行`);
    // ① 次序:等你的真卡行 → 今天交代的新的在前 → 过了预计 → 旧的
    const names = vis.map(x => x.name.replace(/ dg1214$/, ''));
    assert.deepEqual(names, ['后台帮手状态放哪', '同步为什么慢', '导出页改版', '导出按钮颜色改一下', '导出按钮失灵', '早上的事', '接口改造'],
      '今天没做完的(新的在前)→ 今天做完的 → 过了预计;旧事没结论也挤不掉今天的 ' + JSON.stringify(names));
    assert.equal(vis[0].tag, '等你');
    assert.equal(vis[5].tag, '今天做完');
    // ② 今天做完:标签 + 作者结论,去掉派件编号、提交号、「已回执 X」
    const t3 = vis[4];
    assert.equal(t3.tag, '今天做完'); assert.equal(t3.done, true);
    assert.equal(t3.sub, '导出改好了,已在真入口试过');
    assert.equal(vis.some(x => /别人的活|三天前做完/.test(x.name)), false, '不是今天交代的做完行 / 早先做完的不挤进首屏');
    // 下一步与日子:今天交代的、有结论没标签 ⇒ 补「下一步」,今天的日子写成「今天」;在等谁写进标签
    assert.equal(vis[2].sub, '新版页面已画好 · 下一步:测试线今天交回改好的页面', '去掉提交号和本机路径');
    assert.equal(vis[1].tag, '等同事补日志');
    assert.equal(vis.some(x => /你的原话/.test(x.sub)), false, '不拿「你的原话」当进展');
    // ③ 同一件只露一行,事名后写明另有几行
    assert.equal(vis[2].dup, '同一件另有 1 行'); assert.equal(vis[1].dup, '同一件另有 2 行', 't5 指名 + t7 原话里的唯一事名');
    assert.equal(vis[3].dup, '', '只写了事名的一截 ⇒ 不并');
    assert.equal(vis.some(x => /^#row-r1214-t[457]$/.test(x.href)), false, '同名 / 指名 / 原话提到事名的那行不在首屏重复');
    // ⑤ 不横向溢出;「最近的进展」在「要你做的」后面(宽屏在右边一列,窄栏在下面)
    assert.equal(vis.some(x => x.overflow), false, `${w} 宽有行横向溢出`);
    const pos = await page.evaluate(() => {
      const y = document.getElementById('fsx-host-you').getBoundingClientRect(), d = document.getElementById('fsx-host-digest').getBoundingClientRect();
      return { after: !!(document.getElementById('fsx-host-you').compareDocumentPosition(document.getElementById('fsx-host-digest')) & 4), below: d.top >= y.bottom - 1, right: d.left >= y.right - 1,
        wide: document.documentElement.scrollWidth <= innerWidth };
    });
    assert.ok(pos.after && (w > 900 ? pos.right : pos.below), JSON.stringify(pos)); assert.ok(pos.wide, '页面不横向滚动');
    // ④ 其余默认收起、带件数;点开后同一件的另一行在里面,点它跳到台账那一行
    const rh = page.locator('.fsx-dg-rest-h');
    assert.match(await rh.textContent(), /^其余 \d+ 件 ▸$/);
    assert.equal(await page.locator('.fsx-dg-rest-l a.fsx-row').first().evaluate(a => a.checkVisibility({ checkVisibilityCSS: true })), false, '默认收起');
    await rh.click();
    const rest = await read(page, '.fsx-dg-rest-l a.fsx-row');
    assert.ok(rest.some(x => x.href === '#row-r1214-t4'), '同名那行在「其余」里,点开照旧能跳原行');
    assert.ok(rest.some(x => x.href === '#row-r1214-t7'), '原话那行也在「其余」里');
    assert.equal(rest.some(x => /别人的活|三天前做完/.test(x.name)), false, '已结和历史不塞进「其余」');
    assert.ok(rest.some(x => /^可以/.test(x.name) && x.tag === '今天做完'), '指名那行(今天做完)在「其余」里');
    assert.ok(await page.locator('.fsx-dg-rest-l .fsx-dg-grp-h', { hasText: '今天做完' }).count(), '今天做完单列一段');
    const restN = +(/其余 (\d+) 件/.exec(await rh.textContent())[1]);
    assert.equal(rest.length, restN, '件数和点开后的行数同口径');
    for (const [sel, ack] of [['.fsx-dg-rest-l a.fsx-row[href="#row-r1214-t4"]', 'r1214-t4'], ['#fsx-host-digest a.fsx-row:has-text("导出按钮失灵")', 'r1214-t3']]) {
      await page.locator(sel).first().click();
      await page.waitForFunction(ack => { const r = document.querySelector(`.crow[data-ack="${ack}"]:not(a)`); const b = r && r.getBoundingClientRect();
        return r && r.checkVisibility({ checkVisibilityCSS: true }) && b.top >= 0 && b.bottom <= innerHeight + 1; }, ack, { timeout: 5000 });
    }
    await page.close();
  }
  // ⑥ 空板:没有行 ⇒ 不出「最近的进展」、不报错;只有今天做完(他交代的)⇒ 块照出,一行「今天做完」
  const empty = await open(1280, 800, shell('', [], now));
  await empty.waitForTimeout(300);
  assert.equal(await empty.locator('#fsx-host-digest').count(), 0);
  await empty.close();
  const onlyDone = await open(1280, 800, shell('', [rows[2]], now));
  await onlyDone.locator('#fsx-host-digest').waitFor({ state: 'visible' });
  const od = await read(onlyDone, '#fsx-host-digest a.fsx-row');
  assert.deepEqual(od.map(x => [x.name, x.tag]), [['导出按钮失灵', '今天做完']]);
  await onlyDone.close();
  assert.deepEqual(errors, []);
});

// ⭐ 1214 #8af2 仅看过回答不等于今天做完:
//   锁住:① 仅看回答(data-answer-seen="1" / 看过了回答:…)不标「今天做完」、不进首屏占完成位 ② 真实完成(验收通过 / 实结 / 带 data-selfclosed)照旧标「今天做完」
//   ③ 同名或「你已看过「…」那一行的回答」关联有在做项时,保留在做项真实状态与「同一件另有 N 行」,不被仅看回答盖掉 ④ 真实点击展开「其余」可见「已看回答」分段,点行能跳回台账原记录。
test('dg1214 #8af2 仅看回答不作今天做完:仅看/真完成/关联有在做/其余展开可追原记录', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = new Date(2026, 11, 14, 14, 30, 0).getTime(), t0 = new Date(now).setHours(0, 0, 0, 0);
  const ago = min => Math.max(now - min * 60e3, t0 + (300 - min) * 1000);
  const row = (ack, { st = 'doing', created, upd = ago(5), eta = now, title, why = '', res = '', extra = '' }) =>
    `<div class="crow" id="row-${ack}" data-status="${st}" data-ack="${ack}" data-eta="${md(eta)}" data-created="${stamp(created)}" data-fp0="${stamp(created)}"
    data-upd="${stamp(upd)}" data-txt-at="${stamp(upd)}" ${extra}><span class="mk"></span><span class="txt"><b>${title}</b>`
    + (why ? `<span class="why">${why}</span>` : '') + (res ? `<span class="res">${res}</span>` : '') + '</span></div>';
  const rows = [
    // 关联在做项:真实状态在联调,同题后面来了两条仅看回答(同名 + 「你已看过…那一行」),不能被盖掉
    row('r1214-open1', { st: 'doing', created: ago(50), title: '12-14 你说:消息分档联调 seen8af2', why: '现状:第一档急件插队仍在联调。',
      extra: 'data-origin="you" data-name="消息分档联调" data-wait-for="测试线联调结果"' }),
    row('r1214-seen-dup1', { st: 'done', created: ago(10), upd: ago(2), title: '12-14 你问:消息分档联调进展如何 seen8af2',
      res: '你 12-14 14:35 看过了回答', extra: 'data-origin="you" data-asked="1" data-answer-seen="1" data-name="消息分档联调" data-sum="看过了回答: 消息分档联调进展如何"' }),
    row('r1214-seen-dup2', { st: 'done', created: ago(12), upd: ago(3), title: '追问分档进展 seen8af2',
      res: '不用再验:你已看过「12-14 你说:消息分档联调…」那一行的回答', extra: 'data-origin="you" data-asked="1" data-answer-seen="1" data-sum="看过了回答: 追问分档进展"' }),
    // 独立仅看回答(含实际答复 .res 与纯机械 .res、以及无 data-answer-seen 但 data-sum 写「看过了回答:」的旧行)
    row('r1214-seen-rich', { st: 'done', created: ago(15), upd: ago(4), title: '# Files mentioned by the user',
      res: '已答复三项进度：消息分档仍在联调；后台条已显示。',
      extra: 'data-origin="you" data-asked="1" data-answer-seen="1" data-name="分档与后台任务进度" data-sum="看过了回答: Files mentioned by the user"' }),
    row('r1214-seen-plain', { st: 'done', created: ago(18), upd: ago(5), title: '# Files mentioned by the user',
      res: '你 12-14 14:35 看过了回答',
      extra: 'data-origin="you" data-asked="1" data-answer-seen="1" data-name="后台条放哪与刷新成本" data-sum="看过了回答: Files mentioned by the user"' }),
    row('r1214-seen-legacy', { st: 'done', created: ago(25), upd: ago(6), title: '12-14 你问:旧版仅看行 seen8af2',
      res: '你 12-14 14:10 看过了回答', extra: 'data-origin="you" data-name="旧版仅看行" data-sum="看过了回答: 旧版仅看行"' }),
    // 真实完成:验收通过 + 自收(即便带 data-answer-seen 也因 data-selfclosed 保留真完成)
    row('r1214-real-acc', { st: 'done', created: ago(35), upd: ago(7), title: '12-14 你说:右栏显示后台帮手 seen8af2',
      res: '你 12-14 14:33 验收通过', extra: 'data-origin="you" data-name="右栏显示后台帮手" data-sum="验收通过: 右栏显示后台帮手"' }),
    row('r1214-real-self', { st: 'done', created: ago(40), upd: ago(8), title: '12-14 你说:记账换新对话 seen8af2',
      res: '自收:专用对话失效自动换新', extra: `data-origin="you" data-answer-seen="1" data-selfclosed="${stamp(ago(8))}" data-name="记账换新对话" data-sum="专用对话失效自动换新"` }),
  ];
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const errors = [];
  const read = (page, sel) => page.evaluate(sel => Array.from(document.querySelectorAll(sel)).filter(a => a.checkVisibility({ checkVisibilityCSS: true })).map(a => {
    const name = a.querySelector('.nx-t').cloneNode(true); name.querySelectorAll('.nx-tag, .fsx-dg-when, .fsx-dg-dup, .tried-mark').forEach(x => x.remove());
    const tag = a.querySelector('.nx-tag'), sub = a.querySelector('.fsx-dg-now'), dup = a.querySelector('.fsx-dg-dup');
    return { name: name.textContent.trim(), tag: tag ? tag.textContent : '', sub: sub ? sub.textContent : '', dup: dup ? dup.textContent : '',
      href: a.getAttribute('href'), done: a.classList.contains('fsx-dg-done'), doneTag: !!(tag && tag.classList.contains('nx-done')),
      overflow: a.scrollWidth > a.clientWidth + 1 };
  }), sel);
  const body = shell('', rows, now);
  for (const [w, h] of [[1280, 800], [460, 900]]) {
    const page = await browser.newPage({ viewport: { width: w, height: h } });
    await page.addInitScript(fixed => {
      const OrigDate = Date;
      function FixedDate(...args) {
        if (!(this instanceof FixedDate)) return new OrigDate(fixed).toString();
        return args.length ? new OrigDate(...args) : new OrigDate(fixed);
      }
      FixedDate.prototype = OrigDate.prototype;
      FixedDate.now = () => fixed;
      FixedDate.parse = OrigDate.parse;
      FixedDate.UTC = OrigDate.UTC;
      window.Date = FixedDate;
    }, now);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (pathname === '/b.html') return route.fulfill({ contentType: 'text/html', body });
      return route.fulfill({ json: {} });
    });
    await page.goto('https://seen8af2.test/b.html');
    await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
    const vis = await read(page, '#fsx-host-digest a.fsx-row');
    // ①②③ 首屏只有真实在做项 + 真实完成项,绝无仅看回答标「今天做完」
    assert.deepEqual(vis.map(x => [x.name, x.tag, x.done]), [
      ['消息分档联调', '等测试线联调结果', false],
      ['右栏显示后台帮手', '今天做完', true],
      ['记账换新对话', '今天做完', true],
    ], `${w}: 首屏应保留在做项与真完成,不把仅看回答标今天做完`);
    assert.equal(vis[0].dup, '同一件另有 2 行', '在做项挂上同名与指名两条仅看回答,状态不被盖掉');
    assert.match(vis[0].sub, /第一档急件插队仍在联调/, '在做项现状取对应行本身');
    assert.equal(vis[1].sub, '你已验收通过');
    assert.equal(vis[2].sub, '专用对话失效自动换新');
    assert.equal(vis.some(x => x.overflow), false, `${w}: 首屏无横向溢出`);
    // ④ 真实点击展开「其余」,核对「已看回答」分段、非绿色标签,并点击追回原记录
    const rh = page.locator('.fsx-dg-rest-h');
    assert.match(await rh.textContent(), /^其余 5 件 ▸$/);
    await rh.click();
    assert.ok(await page.locator('.fsx-dg-rest-l .fsx-dg-grp-h', { hasText: '已看回答 5 件' }).count(), '其余中单列「已看回答」分段');
    const rest = await read(page, '.fsx-dg-rest-l a.fsx-row');
    assert.equal(rest.length, 5);
    assert.ok(rest.every(x => x.tag === '已看回答' && !x.done && !x.doneTag), '仅看回答统一标「已看回答」且不套绿完成样式');
    const rich = rest.find(x => x.href === '#row-r1214-seen-rich');
    const plain = rest.find(x => x.href === '#row-r1214-seen-plain');
    assert.match(rich.sub, /已答复三项进度：消息分档仍在联调/, '有实际答复摘要时直接显示摘要');
    assert.equal(plain.sub, '你已看过回答', '纯机械句退回「你已看过回答」');
    assert.equal(rest.some(x => x.overflow), false, `${w}: 其余无横向溢出`);
    // 真实点击其余里的仅看回答行 → 展开台账并跳到原记录
    await page.locator('.fsx-dg-rest-l a.fsx-row[href="#row-r1214-seen-rich"]').click();
    await page.waitForTimeout(150);
    const origVis = await page.locator('#row-r1214-seen-rich').evaluate(el => el.checkVisibility({ checkVisibilityCSS: true }));
    assert.equal(origVis, true, `${w}: 点击其余里的已看回答行应能展开并追到台账原记录`);
    await page.close();
  }
  assert.deepEqual(errors, []);
});


test('Harness 后台条:纯函数按合约计数、轮次、白名单与防注入(1214 hbar)', () => {
  const ctx = { window: {}, document: undefined, location: { hostname: '127.0.0.1', port: '8777', pathname: '/x.html' } };
  vm.createContext(ctx);
  const block = kit.slice(kit.indexOf('// ⭐ 1214 Harness 后台条'));
  assert.ok(block.length > 100, 'kit.js 末尾应有 1214 后台条区块');
  vm.runInContext(block.replace("typeof document === 'undefined'", 'true'), ctx, { filename: 'kit.js' });
  const h = ctx.window.__hbar;
  const loc = (port, p, host = '127.0.0.1', protocol = 'http:') => ({ hostname: host, port, pathname: p, protocol });
  assert.equal(h.isPage(loc('8777', '/' + encodeURIComponent('示例项目-工具优化.html'))), true);
  assert.equal(h.isPage(loc('8777', '/示例项目-工具优化.html', 'localhost')), true);
  assert.equal(h.isPage(loc('8777', '/' + encodeURIComponent('示例项目-状态板.html'))), true, '其他已登记工作线板允许出现');
  assert.equal(h.isPage(loc('8777', '/' + encodeURIComponent('示例-基建.html'), 'ecom.localhost')), true, '本机 *.localhost 别名允许出现');
  assert.equal(h.isPage(loc('8777', '/index.html')), false, '总览页不出现');
  assert.equal(h.isPage(loc('8777', '/_index.html')), false, '内部页不出现');
  assert.equal(h.isPage(loc('8777', '/proposals/' + encodeURIComponent('示例项目-工具优化.html'))), false, '子目录方案页不出现');
  assert.equal(h.isPage(loc('8777', '/..%2foutside.html')), false, '路径穿越不出现');
  assert.equal(h.isPage(loc('8000', '/' + encodeURIComponent('示例项目-工具优化.html'))), false, '非 8777 不出现');
  assert.equal(h.isPage(loc('8777', '/示例项目-工具优化.html', 'evil.test')), false, '非本机不出现');
  assert.equal(h.parse(null), null);
  assert.equal(h.parse({}), null);
  assert.equal(h.parse({ tasks: 'x' }), null);
  assert.equal(h.parse({ tasks: [{ engine: 'codex', state: 'running' }] }), null, '全是不合约条目 = 无效');
  assert.equal(JSON.stringify(h.parse({ tasks: [] })), '[]');
  const tasks = h.parse({ tasks: [
    { engine: 'agy', state: 'done', name: '收尾', elapsed: 30, activity: '已交' },
    { engine: 'agy', state: 'queued', name: '排队的', elapsed: 5 },
    { engine: 'Gemini App', state: 'failed', name: '失败的', elapsed: 99, round: 3 },
    { engine: 'Gemini App', state: 'running', name: '<img src=x onerror=alert(1)>\u202e\u0000长' + '字'.repeat(80), elapsed: 1750, activity: 'a\nb', round: 2,
      history: [{ engine: 'Gemini App', state: 'failed', round: 1, elapsed: 3405, activity: '已中断\u0000' }, { engine: 'codex', state: 'failed', round: 1 }] },
    { engine: 'agy', state: 'running', name: 7, elapsed: -1, round: 'x' },
    { engine: 'agy', state: 'sleeping', name: '不认的状态' },
  ] });
  assert.deepEqual(Array.from(tasks, t => t.state), ['running', 'running', 'queued', 'done', 'failed']);
  assert.equal(Array.from(tasks[0].name).length, 60, '名字截到 60 字');
  assert.doesNotMatch(tasks[0].name, /[\u0000\u202e]/, '去掉控制字符与方向符');
  assert.equal(tasks[0].activity, 'a b');
  assert.deepEqual(JSON.parse(JSON.stringify(tasks[0].history)), [{ engine: 'Gemini App', state: 'failed', round: 1, elapsed: 3405, activity: '已中断' }], 'history 按白名单清洗并去控制符');
  assert.equal(tasks[1].name, '(无名任务)');
  assert.equal(tasks[1].elapsed, null);
  assert.equal(tasks[1].round, null, '轮次不是数字就不显示');
  assert.equal(h.tail(tasks[0]), '在干 · 第 2 轮 · 已跑 29 分');
  assert.equal(h.tail(tasks[1]), '在干 · 已跑 —');
  assert.equal(h.tail(tasks[2]), '排队 · 不到 1 分', '排队不写已跑');
  assert.equal(h.tail(tasks[3]), '结束 · 跑了 不到 1 分');
  assert.equal(h.tail(tasks[4]), '失败 · 第 3 轮 · 跑了 1 分');
  const sum = h.summary(tasks);
  assert.equal(sum.running, 2, '排队、失败、结束都不计运行');
  assert.equal(sum.failed, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(sum.engines)), { 'Gemini App': { running: 1, failed: 1, queued: 0 }, agy: { running: 1, failed: 0, queued: 1 } });
  assert.equal(h.dur(42), '42 秒');
  assert.equal(h.dur(125), '2 分 5 秒');
  assert.equal(h.dur(3725), '1 时 2 分');
  assert.equal(h.dur(null), '—');
  assert.equal(h.timeoutMs, 8000, '后台采集已异步，客户端应在八秒内取消慢请求并保留最近一次有效数据');
});

test('Harness 后台条:只在 8777 示例项目-工具优化.html 出现,默认一行一件、失败单列、真点击展开收起、多状态刷新与异常(1214 hbar)', { timeout: 90000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const marker = 'hbarfix1214';
  const cards = Array.from({ length: 8 }, (_, i) => `<article class="card" data-ack="ask-${marker}-${i}"><div class="body"><div class="top"><h2 class="q">${marker} 卡片 ${i}</h2></div><p>正文 ${'内容 '.repeat(30)}</p></div></article>`).join('');
  const board = `<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/kit.css"><main class="wrap">
    <p data-gen="${Math.floor(Date.now() / 1000)}">${marker}</p><div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>${cards}
    </main><script src="/kit.js"></script></html>`;
  const payloads = {
    two: { tasks: [
      { engine: 'Gemini App', state: 'running', name: `${marker} 修排序`, elapsed: 1750, activity: '在改 kit.js', round: 2,
        history: [{ engine: 'Gemini App', state: 'failed', round: 1, elapsed: 3405, activity: '已中断' }] },
      { engine: 'agy', state: 'queued', name: `${marker} 排队件`, elapsed: 8, activity: '等并发位', round: 1 },
    ] },
    mixed: { tasks: [
      { engine: 'Gemini App', state: 'failed', name: `${marker} 修排序`, elapsed: 1800, activity: '超时退出', round: 2 },
      { engine: 'agy', state: 'running', name: `${marker} 排队件`, elapsed: 70, activity: '跑测试', round: 1 },
      { engine: 'agy', state: 'running', name: '<img src=x onerror="window.__pwn=1">', elapsed: 3, activity: '<b>粗</b>' },
      { engine: 'agy', state: 'done', name: `${marker} 收尾`, elapsed: 30, activity: '已交' },
    ] },
    empty: { tasks: [] },
  };
  let mode = 'two', hits = 0;
  const route = async r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') {
      hits++;
      if (mode === '404') return r.fulfill({ status: 404, json: { error: 'unmapped board' } });
      if (mode === '503') return r.fulfill({ status: 503, body: 'busy' });
      if (mode === 'bad') return r.fulfill({ contentType: 'application/json', body: '{"tasks":"oops"' });
      if (mode === 'hang') return new Promise(() => {});
      return r.fulfill({ json: payloads[mode] });
    }
    if (pathname.endsWith('.html')) return r.fulfill({ contentType: 'text/html', body: board });
    return r.fulfill({ json: {} });
  };
  const harness = 'http://127.0.0.1:8777/' + encodeURIComponent('示例项目-工具优化.html');
  for (const viewport of [{ width: 1280, height: 800 }, { width: 460, height: 800 }]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route);
    const bar = page.locator('#hbar'), sum = page.locator('#hbar .hbar-sum'), fold = page.locator('#hbar .hbar-fold');
    const rows = page.locator('#hbar .hbar-row'), lines = page.locator('#hbar .hbar-line');
    const until = async (fn, why) => {
      for (let i = 0; i < 60; i++) {
        await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
        if (await fn()) return;
        await page.waitForTimeout(100);
      }
      assert.fail(why);
    };
    mode = 'two';
    await page.goto(harness);
    await until(async () => (await bar.isVisible()) && /后台在跑 1 个/.test(await sum.textContent()), `${viewport.width}: 应显示「后台在跑 1 个」`);
    assert.match(await sum.textContent(), /^后台在跑 1 个Gemini App运行 1agy运行 0/, '排队不计运行');
    // 1214 ask-5fc23fdf:默认收起只露计数,点击展开后列每件
    assert.equal(await rows.count(), 2);
    assert.equal(await page.locator('#hbar-list').isVisible(), false, '默认收起只露计数');
    assert.equal(await fold.textContent(), '展开');
    await fold.click();
    assert.equal(await lines.first().isVisible(), true, '点展开后可见每行');
    if (viewport.width > 640) {
      assert.equal(await lines.first().innerText(), `Gemini App · ${marker} 修排序 — 在改 kit.js\n在干 · 第 2 轮 · 已跑 29 分`);
      assert.match(await lines.nth(1).innerText(), /agy · hbarfix1214 排队件 — 等并发位[\s\S]*排队 · 不到 1 分/);
    } else {   // 1214 窄栏一件两行:第二行是动静,破折号不显示
      assert.match(await lines.first().innerText(), /Gemini App[\s\S]*hbarfix1214 修排序[\s\S]*在改 kit\.js[\s\S]*在干 · 第 2 轮 · 已跑 29 分/);
      assert.match(await lines.nth(1).innerText(), /agy[\s\S]*hbarfix1214 排队件[\s\S]*等并发位[\s\S]*排队 · 不到 1 分/);
    }
    assert.equal(await page.locator('.hbar-det').first().isVisible(), false, '详情默认收起');
    await lines.first().click();
    assert.equal(await page.locator('.hbar-det').first().isVisible(), true, '点一行展开详情');
    assert.match(await page.locator('.hbar-det').first().innerText(), /任务[\s\S]*修排序[\s\S]*引擎[\s\S]*Gemini App[\s\S]*状态[\s\S]*在干[\s\S]*用时[\s\S]*29 分 10 秒[\s\S]*轮次[\s\S]*第 2 轮[\s\S]*最近动静[\s\S]*在改 kit\.js[\s\S]*转派记录[\s\S]*第 1 轮 Gemini App 失败（已中断 · 56 分 45 秒） → 当前第 2 轮 Gemini App/);
    await lines.first().click();
    assert.equal(await page.locator('.hbar-det').first().isVisible(), false, '再点收起');
    // 整块收起 / 展开
    await fold.click();
    assert.equal(await page.locator('#hbar-list').isVisible(), false, '收起只留计数');
    assert.equal(await fold.textContent(), '展开');
    await fold.click();
    assert.equal(await page.locator('#hbar-list').isVisible(), true, '展开回到一行一件');
    // 不遮正文:滚到底最后一张卡完全在条上方
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const geo = await page.evaluate(() => {
      const last = [...document.querySelectorAll('article.card')].pop().getBoundingClientRect();
      const b = document.querySelector('#hbar').getBoundingClientRect();
      return { lastBottom: last.bottom, barTop: b.top, barLeft: b.left, barRight: b.right, vw: innerWidth };
    });
    assert.ok(geo.lastBottom <= geo.barTop, `${viewport.width}: 最后一张卡不被条遮住 ${JSON.stringify(geo)}`);
    assert.ok(geo.barLeft >= 0 && geo.barRight <= geo.vw, '条不出界');
    // 状态变化:刷新后计数与行跟着变,失败单列,已展开的那行保留
    await lines.nth(1).click();
    mode = 'mixed';
    await until(async () => /后台在跑 2 个/.test(await sum.textContent()), '多状态刷新后应为后台在跑 2 个');
    assert.match(await sum.textContent(), /Gemini App运行 0失败 1agy运行 2/);
    assert.equal(await rows.count(), 4);
    assert.deepEqual(await rows.evaluateAll(xs => xs.map(x => x.dataset.state)), ['running', 'running', 'done', 'failed']);
    assert.equal(await page.locator('.hbar-fails .hbar-row').count(), 1, '失败单列一组');
    assert.match(await page.locator('.hbar-fails').innerText(), viewport.width > 640 ? /失败 1 件[\s\S]*Gemini App · hbarfix1214 修排序 — 超时退出[\s\S]*失败 · 第 2 轮 · 跑了 30 分/
      : /失败 1 件[\s\S]*Gemini App[\s\S]*hbarfix1214 修排序[\s\S]*超时退出[\s\S]*失败 · 第 2 轮 · 跑了 30 分/);
    assert.equal(await page.locator('.hbar-row.hbar-open').count(), 1, '刷新后已展开的那行(按引擎+名字)保留');
    assert.match(await page.locator('.hbar-row.hbar-open .hbar-name').textContent(), /排队件/);
    assert.equal(await page.locator('#hbar img, #hbar b').count(), 0, '名字和动静不变成标签');
    assert.equal(await page.evaluate(() => window.__pwn), undefined);
    assert.match(await bar.innerText(), /<img src=x/);
    // 503 和格式错误明确报不可用。超时期间短暂保留标有时间的旧数据。
    for (const [m, why] of [['503', '伺服 503'], ['bad', '数据无效']]) {
      mode = m;
      await until(async () => /后台 不可用/.test(await sum.textContent()), `${m} 应显示不可用`);
      assert.match(await sum.textContent(), new RegExp(why));
      assert.equal(await page.locator('#hbar-list').isVisible(), false, '不可用时不列行');
    }
    if (viewport.width === 1280) {
      mode = 'hang';
      void page.evaluate(() => window.__hbarRefresh());
      await page.waitForFunction(() => /数据陈旧.*正在重试/.test(document.querySelector('#hbar .hbar-sum').textContent), null, { timeout: 15000 });
      assert.equal(await page.evaluate(() => window.__hbar.timeoutOutcome({hasSucceeded:true,lastOkAt:Date.now()-46000,lastTasks:[]},'超时',Date.now()).kind), 'error');
    }
    // 空闲显示零，区别获取失败
    mode = 'empty';
    await until(async () => (await bar.isVisible()) && /后台在跑 0 个/.test(await sum.textContent()) && (await rows.count()) === 0, '空闲时如实显示零');
    assert.equal(await page.locator('.hbar-pad').isVisible(), true);
    mode = 'two';
    await until(async () => (await bar.isVisible()) && (await rows.count()) === 2, '恢复后重新出现');
    assert.deepEqual(errors, []);
    await page.close();
  }
  // 未映射板(404):静默隐藏且不再报不可用; 非板 URL / 非 8777:不建条、不发请求
  const unmappedPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await unmappedPage.route('**/*', route);
  mode = '404';
  hits = 0;
  await unmappedPage.goto('http://127.0.0.1:8777/' + encodeURIComponent('未映射板.html'));
  await unmappedPage.waitForTimeout(400);
  assert.equal(await unmappedPage.locator('#hbar').isVisible(), false, '未映射板 404 静默隐藏后台条');
  assert.equal(await unmappedPage.locator('.hbar-pad').isVisible(), false, '未映射板 404 不占底部留白');
  const hitsAfter404 = hits;
  await unmappedPage.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await unmappedPage.waitForTimeout(200);
  assert.equal(hits, hitsAfter404, '未映射板 404 后停止继续轮询');
  await unmappedPage.close();

  hits = 0;
  const other = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await other.route('**/*', route);
  for (const u of ['http://127.0.0.1:8777/index.html', 'http://127.0.0.1:8777/proposals/' + encodeURIComponent('示例项目-工具优化.html'), `https://${marker}.test/` + encodeURIComponent('示例项目-工具优化.html')]) {
    await other.goto(u);
    await other.waitForTimeout(400);
    assert.equal(await other.locator('#hbar, .hbar-pad').count(), 0, `${u} 不应有后台条`);
  }
  assert.equal(hits, 0, '非板 URL 不请求 /_board_helpers.json');
});

test('Harness 后台条让位:971/460/1280 带内联刷新标、提交浮钮,矩形互不遮挡;点开收起、刷新、失败态、窄栏两行(1214 hbar 让位)', { timeout: 90000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const marker = 'hbardodge1214';
  // 刷新标照 board.py 外壳原样:内联 fixed 右 14 下 14 z99
  const badge = `<div id="refresh-badge" style="position:fixed;right:14px;bottom:14px;z-index:99;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:6px 12px;font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--ink-3);box-shadow:var(--shadow);display:flex;align-items:center;gap:7px">
    <span style="width:6px;height:6px;border-radius:50%;background:var(--good);flex:none"></span><span id="refresh-text">自动刷新中 · 3 分钟前载入</span>
  </div>`;
  const cards = Array.from({ length: 6 }, (_, i) => `<article class="card"><div class="body"><h2 class="q">${marker} 卡片 ${i}</h2><p>${'正文 '.repeat(40)}</p></div></article>`).join('');
  const board = `<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/kit.css"><main class="wrap">
    <p data-gen="${Math.floor(Date.now() / 1000)}">${marker}</p>${cards}</main>${badge}<button type="button" class="ans-subfab" hidden>重交给这条线</button><script src="/kit.js"></script></html>`;
  const long = '跨线消息分三档 Codex 与 Claude 共用信箱的第二档合并送达和第三档随本轮提示一起出';
  const payloads = {
    two: { tasks: [
      { engine: 'Gemini App', state: 'running', name: `${marker} ${long}`, elapsed: 790, activity: '执行中·文件有更新', round: 3 },
      { engine: 'agy', state: 'running', name: `${marker} Gemini App 出问题后的自动转派改成先转给 agy 再回落`, elapsed: 250, activity: '执行中·持续输出', round: 3 },
    ] },
    failed: { tasks: [
      { engine: 'Gemini App', state: 'failed', name: `${marker} ${long}`, elapsed: 1800, activity: '超时退出', round: 3 },
      { engine: 'agy', state: 'running', name: `${marker} Gemini App 出问题后的自动转派改成先转给 agy 再回落`, elapsed: 300, activity: '跑测试', round: 3 },
    ] },
  };
  let mode = 'two';
  const route = async r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') return mode === '404' ? r.fulfill({ status: 404, json: { error: 'unmapped board' } }) : mode === '503' ? r.fulfill({ status: 503, body: 'busy' }) : r.fulfill({ json: payloads[mode] });
    if (pathname.endsWith('.html')) return r.fulfill({ contentType: 'text/html', body: board });
    return r.fulfill({ json: {} });
  };
  const geo = page => page.evaluate(() => {
    const R = n => { if (!n || n.hidden || !n.getClientRects().length) return null; const r = n.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width }; };
    const bar = document.querySelector('#hbar');
    return { bar: bar && !bar.hidden ? R(bar) : null, list: R(document.querySelector('#hbar-list')), badge: R(document.querySelector('#refresh-badge')),
      fab: R(document.querySelector('.ans-subfab')), tails: [...document.querySelectorAll('#hbar .hbar-tail')].map(R),
      acts: [...document.querySelectorAll('#hbar .hbar-act')].map(R), vw: document.documentElement.clientWidth, vh: innerHeight };
  });
  const cross = (a, b) => !!(a && b && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b);
  const clear = (g, why) => {
    const pairs = [['条', g.bar, '刷新标', g.badge], ['条', g.bar, '提交', g.fab], ['刷新标', g.badge, '提交', g.fab]];
    g.tails.forEach((x, i) => { pairs.push([`用时${i}`, x, '刷新标', g.badge], [`用时${i}`, x, '提交', g.fab]); });
    for (const [n1, a, n2, b] of pairs) assert.ok(!cross(a, b), `${why}: ${n1} 与 ${n2} 重叠 ${JSON.stringify({ a, b })}`);
    for (const x of [g.bar, g.badge, g.fab]) if (x) assert.ok(x.l >= 0 && x.r <= g.vw && x.t >= 0 && x.b <= g.vh, `${why}: 出界 ${JSON.stringify(x)}`);
    g.tails.forEach((x, i) => { if (x && g.list) assert.ok(x.r <= g.list.r + 0.5 && x.l >= g.list.l - 0.5, `${why}: 用时${i} 被横向截 ${JSON.stringify({ x, list: g.list })}`); });
  };
  const harness = 'http://127.0.0.1:8777/' + encodeURIComponent('示例项目-工具优化.html');
  for (const viewport of [{ width: 971, height: 970 }, { width: 460, height: 900 }, { width: 1280, height: 800 }]) {
    const w = viewport.width;
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route);
    const until = async (fn, why) => {
      for (let i = 0; i < 60; i++) {
        await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
        if (await fn()) return;
        await page.waitForTimeout(100);
      }
      assert.fail(why);
    };
    const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const lines = page.locator('#hbar .hbar-line');
    mode = 'two';
    await page.goto(harness);
    await until(async () => (await page.locator('#hbar .hbar-row').count()) === 2, `${w}: 两件出现`);
    await settle();
    assert.equal(await page.locator('#hbar-list').isVisible(), false, `${w}: 默认收起`);
    await page.locator('#hbar .hbar-fold').click(); await settle();
    let g = await geo(page);
    clear(g, `${w} 平时`);
    if (w === 1280) assert.ok(Math.round(g.bar.w) === 880 && g.badge.b <= g.bar.t, `1280:条保持 880 等宽,刷新标在上方独立一层 ${JSON.stringify(g.bar)}`);
    if (w === 971) assert.ok(Math.round(g.bar.w) === 880 && g.badge.b <= g.bar.t, '971:条保持 880 等宽,刷新标在上方不盖底栏');
    // 窄栏一件两行:动静有实宽、在条内可读,用时不被截
    if (w === 460) {
      for (const a of g.acts) assert.ok(a && a.w > 120 && a.r <= g.bar.r, `460: 动静被长名挤掉 ${JSON.stringify(a)}`);
      assert.match(await lines.first().innerText(), /在干 · 第 3 轮 · 已跑 13 分/);
      assert.match(await lines.first().innerText(), /执行中·文件有更新/);
      const rowsAt = await page.evaluate(() => [...document.querySelectorAll('#hbar .hbar-line')].map(l => {
        const top = s => l.querySelector(s).getBoundingClientRect();
        return { me: top('.hbar-me').top, name: top('.hbar-name').top, nameB: top('.hbar-name').bottom, act: top('.hbar-act').top, actB: top('.hbar-act').bottom, line: l.getBoundingClientRect().bottom };
      }));
      for (const r of rowsAt) assert.ok(Math.abs(r.me - r.name) < 4 && r.act >= r.nameB - 1 && r.actB <= r.line + 0.5, `460: 一件正好两行(引擎+名字一行、动静一行) ${JSON.stringify(r)}`);
    }
    // 有更新露字
    await page.evaluate(() => { const rt = document.getElementById('refresh-text'); rt.textContent = '有更新 · 你停手几秒就自动换上'; rt.closest('#refresh-badge').classList.add('upd-pending'); });
    await settle(); clear(await geo(page), `${w} 有更新`);
    // 提交浮钮出现
    await page.evaluate(() => { document.querySelector('.ans-subfab').hidden = false; });
    await settle(); clear(await geo(page), `${w} 有更新+提交`);
    await page.evaluate(() => { document.querySelector('#refresh-badge').classList.remove('upd-pending'); document.getElementById('refresh-text').textContent = '自动刷新中 · 3 分钟前载入'; });
    await settle(); g = await geo(page); clear(g, `${w} 提交`);
    if (w <= 640) assert.ok(g.badge.t < 40 && g.badge.r <= g.vw, '窄栏刷新标在上方独立一层不出界');
    // 点开第一项:第二项用时完整可见;刷新后仍不重叠
    await lines.first().click(); await settle();
    assert.equal(await page.locator('.hbar-det').first().isVisible(), true, `${w}: 点开详情`);
    g = await geo(page); clear(g, `${w} 点开第一项`);
    assert.ok(g.tails[1] && g.tails[1].t >= g.list.t && g.tails[1].b <= g.list.b, `${w}: 第二项用时完整可见 ${JSON.stringify(g.tails[1])}`);
    await page.evaluate(() => window.__hbarRefresh()); await page.waitForTimeout(200); await settle();
    clear(await geo(page), `${w} 点开后刷新`);
    await lines.first().click(); await settle();
    assert.equal(await page.locator('.hbar-det').first().isVisible(), false, `${w}: 再点收起`);
    clear(await geo(page), `${w} 收起详情`);
    await page.locator('#hbar .hbar-fold').click(); await settle(); clear(await geo(page), `${w} 整块收起`);
    await page.locator('#hbar .hbar-fold').click(); await settle(); clear(await geo(page), `${w} 整块展开`);
    // 失败态:失败单列一组 + 不可用
    mode = 'failed';
    await until(async () => (await page.locator('.hbar-fails .hbar-row').count()) === 1, `${w}: 失败单列`);
    await settle(); clear(await geo(page), `${w} 失败单列`);
    mode = '503';
    await until(async () => /后台 不可用/.test(await page.locator('#hbar .hbar-sum').textContent()), `${w}: 503 不可用`);
    await settle(); clear(await geo(page), `${w} 不可用`);
    // 滚到底最后一张卡不被条或抬起的浮钮盖住
    mode = 'two';
    await until(async () => (await page.locator('#hbar .hbar-row').count()) === 2, `${w}: 恢复`);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)); await settle();
    const last = await page.evaluate(() => [...document.querySelectorAll('article.card')].pop().getBoundingClientRect().bottom);
    g = await geo(page);
    for (const x of [g.bar, g.fab]) if (x && x.l < g.vw / 2 + 200) assert.ok(last <= x.t + 0.5, `${w}: 最后一张卡被盖 ${last} ${JSON.stringify(x)}`);
    assert.deepEqual(errors, []);
    await page.close();
  }
  // 未映射板(404):没有条,刷新标与提交原样不动
  const other = await browser.newPage({ viewport: { width: 971, height: 970 } });
  await other.route('**/*', route);
  mode = '404';
  await other.goto('http://127.0.0.1:8777/' + encodeURIComponent('未映射板.html'));
  await other.evaluate(() => { document.querySelector('.ans-subfab').hidden = false; });
  await other.waitForTimeout(300);
  const og = await geo(other);
  assert.equal(og.bar, null);
  assert.equal(await other.evaluate(() => document.documentElement.className), '');
  assert.deepEqual([og.vw - og.badge.r, og.badge.t, og.vh - og.fab.b], [14, 10, 58], '未映射板刷新标右上独立层(右 14 上 10)、提交下 58 不变');
});


test('readable1214 编号清单自动分行：五点五纵坐标、常见序号、旧卡动态新卡、非清单豁免与幂等', { timeout: 90000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const fiveText = '① 每到可停的节点，先把原话、决定、禁令、待办、日期、责任人、在跑任务和验收依据存到对话外。压后和交接后逐项核对，有遗漏先补，无法确认只暂停相关操作。② 同一目标且能做完下一步就继续。空间快满先保存再压缩。Claude 能逐次指定重点，Codex 用独立记录保底。③ 换负责人或进入无关新阶段才准备交接。同一任务只有在压完仍不够而新会话读完必需材料能装下，或核过证据仍反复犯同一错时，才考虑换。新旧都装不下就拆小读入范围。④ 接班确认待办、已做动作和在跑任务后，原会话才交出责任。只剩等待就登记到期提醒。⑤ 明细只存一份，平时读变化，关键冲突回查原文，不靠缩短原话省用量。';
  const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/kit.css"><main class="wrap">
    <p data-gen="${Math.floor(Date.now() / 1000)}">gen</p>
    <div class="zone"><h2>要你的</h2><span class="n">2 件</span></div>
    <article class="card" data-ack="ask-five-1214" data-accept="1" data-accept-fmt="2"><div class="body">
      <div class="top"><h2 class="q">部分完成 · 先保住决定和待办</h2></div>
      <div class="accept-ans">
        <div class="accept-got-h">理由</div>
        <p class="accept-ans-p" id="five-p" style="overflow-wrap:anywhere">${fiveText}</p>
        <p class="accept-ans-p" id="rich-p">前言说明：<br>1. 第一条带<b>加粗</b>和<a href="https://example.com/1.html">链接1</a>。<br>2. 第二条原断行保留。</p>
        <p class="accept-ans-p" id="dun-p">说明：1、先核对日期与原话 2、再做压后对账 3、最后交接责任</p>
        <p class="accept-ans-p" id="cn-p">步骤如下：（1）检查上游状态（2）确认下游回执（3）归档留痕</p>
        <p class="accept-ans-p" id="short-p">①核对 ②交付 ③复查</p>
        <p class="accept-ans-p" id="nonlist-p">2026.12.14 上线 v1.2 和 v2.0，金额 ¥1.50 与 $2.30，比例 3.14%，见①②两项与(1)(2)，见①、②两项，见①和②两项，地址 https://example.com/1.html。</p>
        <pre><code id="code-p">1. not a list 2. still code</code></pre>
        <div class="otext-b" id="otext-p">① 原文复制块不动 ② 保持原样</div>
      </div>
      <div class="checks"><div class="crow"><span class="mk"></span><span class="txt"><b>确认</b><div class="opts"><div class="opt" data-val="通过"><b>通过</b></div></div></span></div></div>
      <textarea id="raw-ta">1. 输入框里不动 2. 保持原样</textarea>
    </div></article>
  </main><script src="/kit.js"></script></html>`;
  const page = await browser.newPage({ viewport: { width: 971, height: 970 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname.endsWith('.html')) return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    return r.fulfill({ json: {} });
  });
  await page.goto('https://readable1214.test/b.html');
  await page.waitForTimeout(300);

  // ① 原五点卡：5 条独立项、5 个严格递增纵坐标、原字标点不丢、不折叠
  const five = await page.evaluate(() => {
    const p = document.getElementById('five-p');
    const items = [...p.querySelectorAll('.nlist-item')];
    return {
      count: items.length,
      ys: items.map(el => Math.round(el.getBoundingClientRect().top)),
      marks: items.map(el => el.querySelector('.nlist-mark')?.textContent),
      text: p.textContent.replace(/\s+/g, ''),
      alignOk: items.every(el => {
        const m = el.querySelector('.nlist-mark')?.getBoundingClientRect();
        const b = el.querySelector('.nlist-body')?.getBoundingClientRect();
        return m && b && b.left >= m.right - 1;
      }),
    };
  });
  assert.equal(five.count, 5, '五点拆成 5 条');
  assert.deepEqual(five.marks, ['①', '②', '③', '④', '⑤']);
  for (let i = 1; i < five.ys.length; i++) assert.ok(five.ys[i] > five.ys[i - 1], `第 ${i + 1} 点纵坐标应严格大于前一点: ${JSON.stringify(five.ys)}`);
  assert.equal(five.alignOk, true, '序号与正文换行对齐');
  assert.equal(five.text, fiveText.replace(/\s+/g, ''), '保留原字标点不增不删');

  // ② 其他序号形式 + 前言/加粗/链接/原断行保留 + 非清单豁免
  const others = await page.evaluate(() => ({
    richItems: document.querySelectorAll('#rich-p .nlist-item').length,
    richBold: document.querySelector('#rich-p b')?.textContent,
    richLink: document.querySelector('#rich-p a')?.getAttribute('href'),
    richPre: document.querySelector('#rich-p .nlist-pre')?.textContent.trim(),
    dunItems: document.querySelectorAll('#dun-p .nlist-item').length,
    cnItems: document.querySelectorAll('#cn-p .nlist-item').length,
    shortItems: document.querySelectorAll('#short-p .nlist-item').length,
    shortYs: [...document.querySelectorAll('#short-p .nlist-item')].map(el => Math.round(el.getBoundingClientRect().top)),
    shortMarks: [...document.querySelectorAll('#short-p .nlist-item .nlist-mark')].map(el => el.textContent),
    nonListItems: document.querySelectorAll('#nonlist-p .nlist-item').length,
    codeItems: document.querySelectorAll('#code-p .nlist-item').length,
    otextItems: document.querySelectorAll('#otext-p .nlist-item').length,
    taVal: document.getElementById('raw-ta').value,
  }));
  assert.equal(others.richItems, 2);
  assert.equal(others.richBold, '加粗');
  assert.equal(others.richLink, 'https://example.com/1.html');
  assert.equal(others.richPre, '前言说明：');
  assert.equal(others.dunItems, 3);
  assert.equal(others.cnItems, 3);
  assert.equal(others.shortItems, 3, '短清单 ①核对 ②交付 ③复查 应拆成 3 行');
  assert.deepEqual(others.shortMarks, ['①', '②', '③']);
  assert.ok(others.shortYs[1] > others.shortYs[0] && others.shortYs[2] > others.shortYs[1], `短清单 3 点纵坐标严格递增: ${JSON.stringify(others.shortYs)}`);
  assert.equal(others.nonListItems, 0, '日期小数版本号金额网址短引用不误判');
  assert.equal(others.codeItems, 0, '代码块不误判');
  assert.equal(others.otextItems, 0, '原文复制块不误判');
  assert.equal(others.taVal, '1. 输入框里不动 2. 保持原样');

  // ③ 重复渲染幂等 + 动态插入新卡也生效
  await page.evaluate(() => {
    if (window.__formatNumberedLists) window.__formatNumberedLists(document);
    if (window.__formatNumberedLists) window.__formatNumberedLists(document);
    const art = document.createElement('article');
    art.className = 'card';
    art.innerHTML = '<div class="body"><p class="accept-ans-p" id="dyn-p">① 动态新卡第一点内容较长 ② 动态新卡第二点内容较长</p></div>';
    document.querySelector('main.wrap').appendChild(art);
  });
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => ({
    fiveCount: document.querySelectorAll('#five-p .nlist-item').length,
    dynCount: document.querySelectorAll('#dyn-p .nlist-item').length,
    dynYs: [...document.querySelectorAll('#dyn-p .nlist-item')].map(el => Math.round(el.getBoundingClientRect().top)),
  }));
  assert.equal(after.fiveCount, 5, '重复渲染不叠加');
  assert.equal(after.dynCount, 2, '动态新卡自动分行生效');
  assert.ok(after.dynYs[1] > after.dynYs[0], '动态新卡两点不同纵坐标');
  assert.deepEqual(errors, []);
});

test('readable1214 后台条默认收起、等宽不变、上方刷新标不遮挡（1280/971/460 含刷新）', { timeout: 90000 }, async t => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch (error) {
    if (process.env.KIT_TEST_PLAYWRIGHT || error.code !== 'MODULE_NOT_FOUND') throw error;
    return t.skip('安装 Playwright 后运行浏览器用例');
  }
  const css = fs.readFileSync(path.join(path.dirname(process.env.KIT_TEST_SOURCE || __filename), 'kit.css'), 'utf8');
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const badge = `<div id="refresh-badge" style="position:fixed;right:14px;bottom:14px;z-index:99;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:6px 12px;font-family:'IBM Plex Mono',monospace;font-size:11px;color:var(--ink-3);box-shadow:var(--shadow);display:flex;align-items:center;gap:7px">
    <span style="width:6px;height:6px;border-radius:50%;background:var(--good);flex:none"></span><span id="refresh-text">自动刷新中 · 5s前载入</span>
  </div>`;
  const cards = Array.from({ length: 4 }, (_, i) => `<article class="card"><div class="body"><h2 class="q">卡片 ${i}</h2><p>${'正文 '.repeat(30)}</p></div></article>`).join('');
  const board = `<!doctype html><html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/kit.css"><div class="wrap">
    <header class="head"><div class="eyebrow"><span class="dot"></span>示例项目-工具优化</div><h1>示例项目-工具优化 状态板</h1></header>
    <p data-gen="${Math.floor(Date.now() / 1000)}">g</p>${cards}</div>${badge}<button type="button" class="ans-subfab" hidden>提交</button><script src="/kit.js"></script></html>`;
  const payload = { tasks: [
    { engine: 'Gemini App', state: 'running', name: '任务甲', elapsed: 300, activity: '执行中', round: 2 },
    { engine: 'agy', state: 'queued', name: '任务乙', elapsed: 15, activity: '等并发位', round: 1 },
  ] };
  const route = async r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') return r.fulfill({ json: payload });
    if (pathname.endsWith('.html')) return r.fulfill({ contentType: 'text/html; charset=utf-8', body: board });
    return r.fulfill({ json: {} });
  };
  const url = 'http://127.0.0.1:8777/' + encodeURIComponent('示例项目-工具优化.html');
  for (const vp of [{ width: 1280, height: 800 }, { width: 971, height: 970 }, { width: 460, height: 850 }]) {
    const page = await browser.newPage({ viewport: vp });
    await page.route('**/*', route);
    await page.goto(url);
    await page.waitForFunction(() => {
      const b = document.querySelector('#hbar');
      return b && !b.hidden && /Gemini App/.test(b.textContent || '');
    });
    // ① 首次打开默认收起
    assert.equal(await page.locator('#hbar-list').isVisible(), false, `${vp.width}: 首次打开默认收起`);
    assert.equal(await page.locator('#hbar .hbar-fold').textContent(), '展开');
    // 后台数据轮询不强行展开
    await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#hbar-list').isVisible(), false, `${vp.width}: 后台刷新不强行展开`);

    // ② 自动刷新徽标在上方/右上独立一层，不盖标题/卡/浮钮，长短切换底栏宽度不变
    const measure = () => page.evaluate(() => {
      const R = el => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width }; };
      return {
        wrap: R(document.querySelector('.wrap')),
        bar: R(document.querySelector('#hbar')),
        badge: R(document.querySelector('#refresh-badge')),
        h1: R(document.querySelector('h1')),
        eyebrow: R(document.querySelector('.eyebrow')),
      };
    });
    const mShort = await measure();
    assert.ok(mShort.badge.t < 60 && mShort.badge.b <= mShort.h1.t + 2, `${vp.width}: 刷新标在上方且不盖标题 ${JSON.stringify(mShort)}`);
    assert.ok(Math.abs(mShort.bar.w - mShort.wrap.w) <= 2, `${vp.width}: 底栏与界面等宽 ${JSON.stringify({ bar: mShort.bar.w, wrap: mShort.wrap.w })}`);

    await page.evaluate(() => {
      const rt = document.getElementById('refresh-text');
      rt.textContent = '有更新 · 你停手几秒就自动换上';
      rt.closest('#refresh-badge').classList.add('upd-pending');
    });
    await page.waitForTimeout(100);
    const mLong = await measure();
    assert.ok(Math.abs(mLong.bar.w - mShort.bar.w) < 0.5, `${vp.width}: 刷新文字长短切换底栏宽度不变 ${JSON.stringify({ s: mShort.bar.w, l: mLong.bar.w })}`);
    assert.ok(mLong.badge.b <= mLong.h1.t + 2 && mLong.badge.r <= vp.width, `${vp.width}: 长刷新标仍不盖标题不出界 ${JSON.stringify(mLong.badge)}`);

    // ③ 点击展开 → 后台刷新不强行收起 → 整页刷新后仍恢复默认收起
    await page.locator('#hbar .hbar-fold').click();
    assert.equal(await page.locator('#hbar-list').isVisible(), true, `${vp.width}: 点击展开`);
    await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
    await page.waitForTimeout(150);
    assert.equal(await page.locator('#hbar-list').isVisible(), true, `${vp.width}: 展开后后台刷新不强行收起`);

    await page.reload();
    await page.waitForFunction(() => {
      const b = document.querySelector('#hbar');
      return b && !b.hidden && /Gemini App/.test(b.textContent || '');
    });
    assert.equal(await page.locator('#hbar-list').isVisible(), false, `${vp.width}: 整页刷新后默认收起不复用旧展开态`);
    await page.close();
  }
});

test('readable1214 #cbea r1214-3ce6 迁移结论直显、自动刷新保输入焦点滚动与异常路径', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = new Date(2026, 11, 14, 14, 30, 0).getTime(), t0 = new Date(now).setHours(0, 0, 0, 0);
  const ago = min => Math.max(now - min * 60e3, t0 + (300 - min) * 1000);
  const row = (ack, { st = 'doing', created, upd = now - 5 * 60e3, eta = now, title, why = '', extra = '' }) =>
    `<div class="crow" id="row-${ack}" data-status="${st}" data-ack="${ack}" data-eta="${md(eta)}" data-created="${stamp(created)}" data-fp0="${stamp(created)}"
    data-upd="${stamp(upd)}" data-txt-at="${stamp(upd)}" ${extra}><span class="mk"></span><span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;
  const makePage = (gen, ce6Why) => {
    const rows = [
      // 两条较新但只有「你的原话」（空摘要）的行，不能挤掉 r1214-3ce6
      row('r1214-e53b', { st: 'todo', created: ago(2), upd: ago(2), title: '哎，然后复审除了Harness以外', why: '你说 · 18:03 · 你的原话:「哎，然后复审除了Harness以外」', extra: 'data-origin="you"' }),
      row('r1214-616e', { st: 'todo', created: ago(3), upd: ago(3), title: '我觉得你整体这个思路没什么问题', why: '你说 · 18:02 · 你的原话:「我觉得你整体这个思路没什么问题」', extra: 'data-origin="you"' }),
      ...Array.from({ length: 5 }, (_, i) => row(`r1214-fill${i}`, { created: ago(5 + i), upd: ago(5 + i), title: `事项${i}`, why: `现状:事项${i}进展正常。`, extra: `data-origin="you" data-name="事项${i}"` })),
      row('r1214-3ce6', { created: ago(25), upd: ago(1), title: '为什么会有事情会漏在板外啊？', why: ce6Why, extra: 'data-origin="you" data-asked="1" data-answer-seen="1" data-name="示例业务现在能全部切换吗"' }),
    ];
    const card = `<article class="card" data-ack="ask-draft-cbea" data-since="${stamp(ago(10))}"><div class="body"><div class="top"><h2 class="q">测试未提交输入保护</h2></div>
      <div class="checks"><div class="crow"><span class="mk"></span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="好"><b>好</b></div></div></span></div></div></div></article>`
      + `<div style="height:1400px"></div>`;
    return shell(card, rows, now).replace(/data-gen="[^"]+"/, `data-gen="${gen}"`);
  };
  let htmlVer = 1, failFetch = false;
  const v1 = makePage('gen-v1', '现状:旧结论待核对。下一步:核对。');
  const v2 = makePage('gen-v2', '现状:暂不全迁，两笔日期已补，忙时收信和旧会话覆写待验。下一步:AI Harness 核自动补记及真实吞吐。');

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/b.html') {
      if (failFetch) return r.fulfill({ status: 503, body: 'busy' });
      return r.fulfill({ contentType: 'text/html; charset=utf-8', body: htmlVer === 1 ? v1 : v2 });
    }
    return r.fulfill({ json: {} });
  });
  await page.goto('https://cbea1214.test/b.html');
  await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });

  // ① r1214-3ce6 不被两条空摘要挤出首屏
  const vis1 = await page.evaluate(() => document.querySelector('#fsx-host-digest a.fsx-row[href="#row-r1214-3ce6"]')?.textContent || '');
  assert.match(vis1 || '', /旧结论待核对/, 'r1214-3ce6 在首屏可见且不被空摘要挤出');

  // ② 滚下去 + 输入未提交文字 + 保持焦点，然后服务端更新 r1214-3ce6 迁移结论，触发自动刷新
  await page.evaluate(() => { window.__pageStamp = 'alive-cbea'; window.scrollTo(0, 420); });
  const ta = page.locator('article.card[data-ack="ask-draft-cbea"] textarea').first();
  await ta.waitFor({ state: 'visible', timeout: 5000 });
  await ta.fill('未提交草稿-不要丢');
  await ta.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  htmlVer = 2;
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => /暂不全迁，两笔日期已补/.test(document.querySelector('#fsx-host-digest')?.textContent || ''), null, { timeout: 5000 });

  const state = await page.evaluate(() => ({
    stamp: window.__pageStamp,
    val: document.querySelector('article.card[data-ack="ask-draft-cbea"] textarea')?.value,
    focused: document.activeElement === document.querySelector('article.card[data-ack="ask-draft-cbea"] textarea'),
    scrollY: window.scrollY,
    ce6: document.querySelector('#fsx-host-digest a.fsx-row[href="#row-r1214-3ce6"] .fsx-dg-now')?.textContent || '',
  }));
  assert.equal(state.stamp, 'alive-cbea', '已打开页原位刷新，不能全量重载');
  assert.equal(state.val, '未提交草稿-不要丢', '保留未提交输入');
  assert.equal(state.focused, true, '保留输入焦点');
  assert.ok(Math.abs(state.scrollY - scrollBefore) < 80, `保留阅读位置 ${JSON.stringify({ scrollBefore, after: state.scrollY })}`);
  assert.match(state.ce6, /暂不全迁，两笔日期已补/, '最新迁移结论直接可读，不被空摘要/已看替代');

  // ③ 异常路径：503 刷新失败时不丢输入/焦点/已渲染结论且不报错
  failFetch = true;
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForTimeout(300);
  assert.equal(await ta.inputValue(), '未提交草稿-不要丢');
  assert.deepEqual(errors, []);
});


test('partial-progress 1214 混合板：部分完成进独立无按钮进展区、同事合并、计数准确、真卡交互与刷新保草稿', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), ago = min => now - min * 60e3;
  const row = (ack, { st = 'doing', name = '', title, why = '' }) =>
    `<div class="crow" id="row-${ack}" data-status="${st}" data-ack="${ack}" data-eta="${md(now)}" data-created="${stamp(ago(60))}" data-fp0="${stamp(ago(60))}"
    data-upd="${stamp(ago(5))}" data-txt-at="${stamp(ago(5))}" ${name ? `data-name="${name}"` : ''}><span class="mk"></span><span class="txt"><b>${title}</b><span class="why">${why}</span></span></div>`;

  const makePage = (gen, p1Done = false, p2Left = '今晚首跑结果待核') => {
    const rows = [
      row('r1214-p1', { name: '日志自动上报', title: 'Gemini 失败自动上报', why: '现状:已接通一半。' }),
      row('r1214-p2', { name: '次日对账防误报', title: '次日对账不误报旧链接', why: '现状:香港已上线，等今晚跑完。' }),
      row('r1214-doing-only', { name: '普通进行中事项', title: '普通进行中的后台任务', why: '现状:正常推进中，不应塞进部分进展区。' }),
    ];
    const p1Card = p1Done
      ? `<article class="card" data-ack="ask-pp-1b" data-since="${stamp(ago(2))}" data-accept="1" data-done-state="done"><div class="body"><div class="top"><span class="done-state ds-done">做完了</span><h2 class="q">日志自动上报全部跑通并有线上证据，请验收</h2></div><div class="accept-got"><div class="accept-got-i"><a class="accept-got-t" href="#row-r1214-p1">日志自动上报</a><span class="accept-got-a">→</span><span class="accept-got-v">线上已完整验证一次真实上报。</span></div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`
      : `<article class="card" data-ack="ask-pp-1a" data-since="${stamp(ago(40))}" data-accept="1" data-done-state="partial" data-left="旧尾巴待补"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：旧尾巴待补</span><h2 class="q">部分完成 · 日志自动上报第一阶段已接通</h2></div><div class="accept-got"><div class="accept-got-i"><a class="accept-got-t" href="#row-r1214-p1">日志自动上报</a><span class="accept-got-a">→</span><span class="accept-got-v">第一阶段脚本已上线。</span></div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>
         <article class="card" data-ack="ask-pp-1b" data-since="${stamp(ago(10))}" data-accept="1" data-done-state="partial" data-left="还差线上首次失败样本核验"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：还差线上首次失败样本核验</span><h2 class="q">部分完成 · 日志自动上报已覆盖 5 类失败并推送样本</h2></div><small class="live-proof">线上读回 · 5 条样本已入库</small><div class="accept-see"><b>去哪看:</b><span class="accept-see-v">AI Harness 收件箱</span></div><div class="accept-got"><div class="accept-got-i"><a class="accept-got-t" href="#row-r1214-p1">日志自动上报</a><span class="accept-got-a">→</span><span class="accept-got-v">5 类失败已全部接通自动上报。</span></div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`;
    const p2Card = `<article class="card" data-ack="ask-pp-2" data-since="${stamp(ago(15))}" data-accept="1" data-done-state="partial" data-left="${p2Left}"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：${p2Left}</span><h2 class="q">部分完成 · 汰换次日对账新代码已装到香港，请验收</h2></div><div class="accept-got"><div class="accept-got-i"><a class="accept-got-t" href="#row-r1214-p2">次日对账防误报</a><span class="accept-got-a">→</span><span class="accept-got-v">香港已装新版，等今晚 20:40 跑完对账。</span></div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`;
    const realAccept = `<article class="card" data-ack="ask-real-acc" data-since="${stamp(ago(8))}" data-accept="1" data-done-state="done"><div class="body"><div class="top"><span class="done-state ds-done">做完了</span><h2 class="q">完整交付的功能已上线并自测，请验收</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`;
    const decisionCard = `<article class="card" data-ack="ask-real-dec" data-since="${stamp(ago(6))}"><div class="body"><div class="top"><h2 class="q">新方案走哪条路线？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="A"><b>走方案 A</b></div><div class="opt" data-val="B"><b>走方案 B</b></div></div></span></div></div></div></article>`;
    const qaCard = `<article class="card" data-ack="ask-real-qa" data-since="${stamp(ago(5))}" data-accept="1" data-asked="1" data-done-state="partial" data-left="待确认"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：待确认</span><h2 class="q">回答你问的接口延迟原因</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>知道了</b></div><div class="opt"><b>继续查</b></div></div></span></div></div></div></article>`;
    const todoCard = `<article class="card" data-ack="ask-real-todo" data-since="${stamp(ago(4))}" data-accept="1" data-done-state="partial" data-left="要你授权"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：要你授权</span><h2 class="q">权限申请已准备好，请你点一下授权</h2><div class="accept-todo">需要你登录后台点确认</div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>已授权</b></div><div class="opt"><b>先不开</b></div></div></span></div></div></div></article>`;
    const cards = [p1Card, p2Card, realAccept, decisionCard, qaCard, todoCard].join('\n');
    return shell(cards, rows, now).replace(/data-gen="[^"]+"/, `data-gen="${gen}"`);
  };

  let htmlVer = 1;
  const v1 = makePage('pp-v1', false, '今晚首跑结果待核');
  const v2 = makePage('pp-v2', false, '明早对账单待核');
  const v3 = makePage('pp-v3', true, '明早对账单待核');

  const answerPosts = [];
  const savedAnswers = {};
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.route('**/*', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (u.pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (u.pathname === '/b.html') {
      const body = htmlVer === 1 ? v1 : (htmlVer === 2 ? v2 : v3);
      return r.fulfill({ contentType: 'text/html; charset=utf-8', body });
    }
    if (u.pathname === '/_answers') return r.fulfill({ json: { answers: savedAnswers } });
    if (u.pathname === '/_answer') {
      const data = JSON.parse(r.request().postData() || '{}');
      answerPosts.push(data);
      if (data.id) {
        if (data.clear) delete savedAnswers[data.id];
        else savedAnswers[data.id] = { choice: data.choice || '', note: data.note || '', ts: data.ts || new Date().toISOString(), ...(data.sub ? { sub: data.sub } : {}) };
      }
      return r.fulfill({ json: { ok: true, answers: savedAnswers } });
    }
    return r.fulfill({ json: {} });
  });

  await page.goto('https://pp1214.test/b.html');
  await page.locator('#partial-prog').waitFor({ state: 'visible' });

  // ① 计数正确：只算 4 张真待处理卡（全量验收 + 决策 + 问答 + 需动手），不算 3 张部分完成验收卡
  const snap1 = await page.evaluate(() => ({
    zoneN: document.querySelector('#zone-要你的 .n')?.textContent || '',
    ppVisible: document.querySelector('#partial-prog > summary')?.checkVisibility() && !document.getElementById('partial-prog').open,
    ppCount: document.querySelector('#partial-prog .pp-count')?.textContent || '',
    ppItems: Array.from(document.querySelectorAll('#partial-prog details.pp-item')).map(d => ({
      key: d.getAttribute('data-pp-key'),
      name: d.querySelector('.pp-name')?.textContent || '',
      badge: d.querySelector('.pp-badge')?.textContent || '',
      change: d.querySelector('.pp-change')?.textContent || '',
      left: d.querySelector('.pp-left-txt')?.textContent || '',
      entries: d.querySelectorAll('.pp-entry').length,
    })),
    ppControls: document.querySelectorAll('#partial-prog button, #partial-prog input, #partial-prog textarea, #partial-prog .opt').length,
    visibleCards: Array.from(document.querySelectorAll('article.card')).filter(c => getComputedStyle(c).display !== 'none' && !c.closest('#fsx-ledger')).map(c => c.getAttribute('data-ack')),
    hasOrdinaryDoingInPP: /普通进行中/.test(document.querySelector('#partial-prog')?.textContent || ''),
  }));
  assert.match(snap1.zoneN, /4/, `区头应只数 4 张真待处理卡: ${snap1.zoneN}`);
  assert.equal(snap1.ppVisible, true, '进展入口可见且初始折叠');
  assert.equal(snap1.ppControls, 0, '部分完成进展区严格无按钮/输入框');
  assert.equal(snap1.hasOrdinaryDoingInPP, false, '普通进行中事项不塞进部分完成进展区');
  assert.equal(snap1.ppItems.length, 2, `同 row 的 2 张应合并，共 2 件: ${JSON.stringify(snap1.ppItems)}`);
  const p1Item = snap1.ppItems.find(x => x.key === 'row:r1214-p1');
  assert.ok(p1Item, '存在 r1214-p1 合并项');
  assert.equal(p1Item.name, '日志自动上报');
  assert.equal(p1Item.badge, '合并 2 条');
  assert.equal(p1Item.entries, 2, '展开里保留 2 条完整原记录');
  assert.match(p1Item.left, /还差线上首次失败样本核验/, '展示最新一条还差什么');
  assert.deepEqual(snap1.visibleCards.sort(), ['ask-real-acc', 'ask-real-dec', 'ask-real-qa', 'ask-real-todo'].sort());

  await page.locator('#partial-prog > summary').click();
  // ② 点开部分完成进展看完整原说明 + 跳原记录；绝不触发 /_answer
  await page.locator('#partial-prog details.pp-item[data-pp-key="row:r1214-p1"] > summary').click();
  const detailText = await page.locator('#partial-prog details.pp-item[data-pp-key="row:r1214-p1"] .pp-detail').textContent();
  assert.match(detailText || '', /AI Harness 收件箱/, '点开可见完整原说明');
  assert.match(detailText || '', /第一阶段脚本已上线/, '点开可见合并的较早记录');
  assert.equal(answerPosts.length, 0, '点开阅读绝不发通过/已读结案请求');
  await page.locator('#partial-prog details.pp-item[data-pp-key="row:r1214-p1"] a.pp-jump').first().click();
  const ledgerOpen = await page.evaluate(() => !!document.querySelector('#fsx-ledger')?.open);
  assert.equal(ledgerOpen, true, '点原记录链接会展开台账定位原行');

  // ③ 真正验收卡打回：点选项绝不自动提交、未确认不计已交；点「保存并发送」才计数，再撤回恢复
  const accCard = page.locator('article.card[data-ack="ask-real-acc"]');
  await accCard.locator('.opt', { hasText: '不通过' }).click();
  await page.waitForTimeout(200);
  assert.match(await page.locator('#zone-要你的 .n').textContent() || '', /4/, '点选不通过未确认前绝不计已交');
  assert.equal(answerPosts.filter(p => p.intent === 'send' || p.sub).length, 0, '点选不通过绝不自动发送');
  await accCard.getByRole('button', { name: '保存并发送' }).click();
  await page.waitForFunction(() => /3/.test(document.querySelector('#zone-要你的 .n')?.textContent || ''));
  await accCard.locator('button', { hasText: '撤回' }).click();
  await page.waitForFunction(() => /4/.test(document.querySelector('#zone-要你的 .n')?.textContent || ''));

  // ④ 在决策卡输入草稿并保持焦点，触发原位刷新：草稿不丢、展开态不合、部分完成文案更新
  const decTa = page.locator('article.card[data-ack="ask-real-dec"] textarea').first();
  await decTa.fill('我的决策补充-刷新不能丢');
  await decTa.focus();
  htmlVer = 2;
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => /明早对账单待核/.test(document.querySelector('#partial-prog')?.textContent || ''));
  const afterRefresh = await page.evaluate(() => ({
    val: document.querySelector('article.card[data-ack="ask-real-dec"] textarea')?.value,
    focused: document.activeElement === document.querySelector('article.card[data-ack="ask-real-dec"] textarea'),
    p1Open: !!document.querySelector('#partial-prog details.pp-item[data-pp-key="row:r1214-p1"]')?.open,
  }));
  assert.equal(afterRefresh.val, '我的决策补充-刷新不能丢', '刷新保留旧输入');
  assert.equal(afterRefresh.focused, true, '刷新保留焦点');
  assert.equal(afterRefresh.p1Open, true, '刷新保留部分完成已展开项');

  // ⑤ 全部交完升级为 done 后，自动进入「要你的」给验收并计数 +1（4 -> 5）
  htmlVer = 3;
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => /5/.test(document.querySelector('#zone-要你的 .n')?.textContent || ''));
  assert.equal(await page.locator('#partial-prog details.pp-item').count(), 1, '已升级为 done 的项移出部分进展区');
  assert.equal(await page.locator('article.card[data-ack="ask-pp-1b"]').isVisible(), true, '升级为 done 后进入要你的给验收');
  assert.deepEqual(errors, []);
});

test('partial-progress 1214 只有部分完成时：0 待处理仍清晰可读，1280/971/460 无溢出', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md, shell } = s;
  const now = Date.now(), ago = min => now - min * 60e3;
  const rows = [
    `<div class="crow" id="row-r1214-only" data-status="doing" data-ack="r1214-only" data-eta="${md(now)}" data-created="${stamp(ago(30))}" data-fp0="${stamp(ago(30))}" data-upd="${stamp(ago(5))}" data-txt-at="${stamp(ago(5))}" data-name="智枢全岗位巡检"><span class="mk"></span><span class="txt"><b>照着这页把智枢所有功能按岗位走一遍</b><span class="why">现状:先走完第一批。</span></span></div>`
  ];
  const cards = `<article class="card" data-ack="ask-only-pp" data-since="${stamp(ago(10))}" data-accept="1" data-done-state="partial" data-left="这次换版和第二批换版还没上，那20条要换上后才能测"><div class="body"><div class="top"><span class="done-state ds-partial">没做完 · 还差：这次换版和第二批换版还没上，那20条要换上后才能测</span><h2 class="q">部分完成 · 照着这页把智枢所有功能按岗位走一遍</h2></div><div class="accept-got"><div class="accept-got-i"><a class="accept-got-t" href="#row-r1214-only">智枢全岗位巡检</a><span class="accept-got-a">→</span><span class="accept-got-v">第一批 30 条已走完，第二批待换版。</span></div></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`;
  const html = shell(cards, rows, now);

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  for (const vp of [{ width: 1280, height: 800 }, { width: 971, height: 970 }, { width: 460, height: 800 }]) {
    const page = await browser.newPage({ viewport: vp });
    await page.route('**/*', r => {
      const { pathname } = new URL(r.request().url());
      if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
      if (pathname === '/b.html') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      return r.fulfill({ json: {} });
    });
    await page.goto('https://pponly.test/b.html');
    await page.locator('#partial-prog').waitFor({ state: 'visible' });
    const st = await page.evaluate(() => {
      const pp = document.querySelector('#partial-prog');
      const r = pp.getBoundingClientRect();
      return {
        emptyVisible: Array.from(document.querySelectorAll('div.empty')).some(e => getComputedStyle(e).display !== 'none'),
        zoneNHidden: !!document.querySelector('#zone-要你的 .n')?.hidden,
        ppText: pp.textContent || '',
        ppRect: { l: r.left, r: r.right, w: r.width, h: r.height },
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.equal(st.emptyVisible, true, `${vp.width}: 0待处理时显示空态`);
    assert.equal(st.zoneNHidden, true, `${vp.width}: 0待处理时区头数字隐藏`);
    assert.match(st.ppText, /智枢全岗位巡检/, `${vp.width}: 0待处理时部分完成进展仍清晰可读`);
    assert.ok(st.ppRect.r <= vp.width + 2 && st.overflow <= 2, `${vp.width}: 无水平溢出 ${JSON.stringify(st)}`);
    await page.close();
  }
});

test('live-panel 1214 #41ce 板顶原位刷新：只改 northstar 副句与生成时间/来源，保留草稿/焦点/滚动，失败恢复清红条且识别新脚本版本', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md } = s;
  const now = Date.now();
  const makeBoard = ({ gen, genTime, source, sub2, kitHash }) => `<!doctype html><meta charset="utf-8"><title>示例项目-工具优化 状态板</title>
<link rel="stylesheet" href="/kit.css">
<div class="wrap">
  <header class="head">
    <div class="eyebrow" data-head-ok="v3.7">示例项目-工具优化 · v3.7</div>
    <h1>示例项目-工具优化 状态板</h1>
    <p class="sub" id="freshness" data-gen="${gen}" data-note-gen="aa11bb">生成于 <b>${genTime}</b> · <span id="age"></span> · 数据来源：<code>${source}</code></p>
  </header>
  <div class="northstar" data-dir-fp="fp1" data-dir-at="2026-12-14T19:52">
    <span class="lab">大方向</span>
    <p><b>负责全机 AI 的协作规则与后台派活</b></p>
    <span class="sub2">${sub2}</span>
  </div>
  <p class="say">当前无阻塞。</p>
  <div class="zone" id="zone-要你的"><h2>要你的</h2><span class="n">1</span></div>
  <article class="card" data-ack="ask-lp-1" data-since="${stamp(now - 60000)}"><div class="body"><div class="top"><h2 class="q">请确认原位刷新草稿保留</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="ok"><b>同意</b></div></div></span></div></div></div></article>
  <div style="height:900px"></div>
  <div class="zone"><h2>你交代的</h2></div>
  <article class="card" data-ack="ledger"><div class="body"><div class="checks"><div class="crow" id="row-r1214-lp" data-status="doing" data-ack="r1214-lp" data-eta="${md(now)}" data-created="${stamp(now - 60000)}" data-fp0="${stamp(now - 60000)}" data-upd="${stamp(now - 60000)}" data-txt-at="${stamp(now - 60000)}"><span class="mk"></span><span class="txt"><b>测试台账行</b><span class="why">现状:未改动。</span></span></div></div></div></article>
  <div id="refresh-badge"><span id="refresh-text">自动刷新中</span></div>
  <p class="foot">本地文件<br><a href="./_index.html">↗ 全部状态板(总览页)</a></p>
</div>
<script src="/kit.js" data-board-kit="${kitHash}"></script>`;

  let mode = 'v1';
  const pages = {
    v1: makeBoard({ gen: '1797249120', genTime: '2026-12-14 19:52', source: '旧数据来源-1952', sub2: '旧副句 108/110 正在跑', kitHash: 'oldhash111' }),
    v2: makeBoard({ gen: '1797249206', genTime: '2026-12-14 19:53', source: '新数据来源-195326', sub2: '新副句 109/110 已就绪', kitHash: 'oldhash111' }),
    v3: makeBoard({ gen: '1797249300', genTime: '2026-12-14 19:55', source: '恢复后来源-1955', sub2: '恢复后 110/110 全部完成', kitHash: 'newhash222' }),
  };

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  let docReqs = 0;
  await page.route('**/*', r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') return r.fulfill({ status: 404, json: { error: 'unmapped' } });
    if (pathname === '/board.html') {
      docReqs++;
      if (mode === 'fail') return r.fulfill({ status: 503, body: 'unavailable' });
      return r.fulfill({ contentType: 'text/html; charset=utf-8', body: pages[mode] });
    }
    return r.fulfill({ json: {} });
  });

  await page.goto('http://127.0.0.1:8777/board.html');
  await page.locator('#freshness b').waitFor();
  const ta = page.locator('article.card[data-ack="ask-lp-1"] textarea').first();
  await ta.fill('草稿不许丢-41ce');
  await ta.focus();
  await page.evaluate(() => {
    window.__lpMarker = 'same-doc';
    window.scrollTo(0, 260);
    const el = document.querySelector('article.card[data-ack="ask-lp-1"] textarea');
    if (el) el.setSelectionRange(2, 6);
  });

  // ① 只改板顶 northstar 副句与生成时间/来源，原位刷新生效，不重载，保留草稿/焦点/选区/滚动
  mode = 'v2';
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => /109\/110/.test(document.querySelector('.northstar .sub2')?.textContent || ''));
  const st1 = await page.evaluate(() => {
    const el = document.querySelector('article.card[data-ack="ask-lp-1"] textarea');
    return {
      marker: window.__lpMarker,
      genTime: document.querySelector('#freshness b')?.textContent,
      source: document.querySelector('#freshness code')?.textContent,
      sub2: document.querySelector('.northstar .sub2')?.textContent,
      draft: el?.value,
      focused: document.activeElement === el,
      selStart: el?.selectionStart,
      selEnd: el?.selectionEnd,
      scrollY: Math.round(window.scrollY),
    };
  });
  assert.equal(st1.marker, 'same-doc', '未触发整页 reload');
  assert.equal(st1.genTime, '2026-12-14 19:53');
  assert.equal(st1.source, '新数据来源-195326');
  assert.match(st1.sub2, /109\/110/);
  assert.equal(st1.draft, '草稿不许丢-41ce');
  assert.equal(st1.focused, true);
  assert.equal(st1.selStart, 2);
  assert.equal(st1.selEnd, 6);
  assert.ok(Math.abs(st1.scrollY - 260) <= 5, '保留滚动位置: ' + st1.scrollY);

  // ② 连续失败 3 次弹红条不丢输入，恢复后清除红条并同步 v3 + 标记新脚本待闲时切换
  mode = 'fail';
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
    await page.waitForTimeout(80);
  }
  await page.locator('#board-liveness').waitFor({ state: 'visible' });
  assert.equal(await ta.inputValue(), '草稿不许丢-41ce', '断连时不丢草稿');

  mode = 'v3';
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => !document.getElementById('board-liveness') && /110\/110/.test(document.querySelector('.northstar .sub2')?.textContent || ''));
  const st2 = await page.evaluate(() => ({
    marker: window.__lpMarker,
    livenessGone: !document.getElementById('board-liveness'),
    genTime: document.querySelector('#freshness b')?.textContent,
    source: document.querySelector('#freshness code')?.textContent,
    refreshText: document.getElementById('refresh-text')?.textContent,
    draft: document.querySelector('article.card[data-ack="ask-lp-1"] textarea')?.value,
  }));
  assert.equal(st2.marker, 'same-doc', '恢复与新脚本检测不打断前台输入');
  assert.equal(st2.livenessGone, true, '恢复后自动清除 #board-liveness');
  assert.equal(st2.genTime, '2026-12-14 19:55');
  assert.equal(st2.source, '恢复后来源-1955');
  assert.match(st2.refreshText, /新脚本待闲时切换/);
  assert.equal(st2.draft, '草稿不许丢-41ce');
  assert.ok(docReqs >= 5);
  assert.deepEqual(errors, []);
});

test('live-panel 1214 底部后台栏真实响应：首次载入中与失败分开不伪报0、陈旧标时间重试、过期清空旧任务、恢复即清、按板隔离、默认收起且宽度恒定', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css } = s;
  const html = `<!doctype html><meta charset="utf-8"><title>示例项目-工具优化 状态板</title>
<link rel="stylesheet" href="/kit.css">
<div class="wrap">
  <header class="head"><h1>示例项目-工具优化 状态板</h1><p class="sub" id="freshness" data-gen="1797249120">生成于 <b>2026-12-14 19:52</b> · <span id="age"></span></p></header>
  <p class="foot"><a href="./_index.html">↗ 全部状态板(总览页)</a></p>
</div>
<script src="/kit.js" data-board-kit="h1"></script>`;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  let respSpec = { status: 503, body: { error: 'warming up', status: 'loading', initial_load: true, retrying: true } };
  await page.route('**/*', r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') return r.fulfill({ status: respSpec.status, json: respSpec.body });
    if (pathname.endsWith('.html')) return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    return r.fulfill({ json: {} });
  });

  await page.goto('http://127.0.0.1:8777/%E6%9C%AC%E6%9C%BA-Harness%E4%BC%98%E5%8C%96.html');
  const bar = page.locator('#hbar');
  await bar.waitFor({ state: 'visible' });

  const measure = () => page.evaluate(() => {
    const b = document.getElementById('hbar');
    const list = document.getElementById('hbar-list');
    const rect = b.getBoundingClientRect();
    return {
      cls: b.className,
      text: b.textContent || '',
      width: Math.round(rect.width),
      listHidden: !!list.hidden,
      lineCount: document.querySelectorAll('.hbar-line').length,
      state: window.__hbarState ? window.__hbarState() : null,
    };
  });

  // 1) 首次载入中：与失败分开，绝不伪报 0
  await page.waitForFunction(() => document.getElementById('hbar')?.classList.contains('hbar-loading'));
  const mLoading = await measure();
  assert.match(mLoading.text, /首次载入中/);
  assert.doesNotMatch(mLoading.text, /后台在跑 0 个|首次载入失败/);
  assert.equal(mLoading.lineCount, 0);

  // 2) 首次载入失败：与载入中分开，绝不伪报 0
  respSpec = { status: 503, body: { error: 'timeout', status: 'error', initial_load: true, retrying: true } };
  await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await page.waitForFunction(() => /首次载入失败/.test(document.getElementById('hbar')?.textContent || ''));
  const mInitErr = await measure();
  assert.match(mInitErr.cls, /hbar-down/);
  assert.doesNotMatch(mInitErr.text, /后台在跑 0 个|首次载入中/);
  assert.equal(mInitErr.width, mLoading.width, '宽度恒定: loading vs init-error');

  // 3) 正常 200：默认收起，显示在跑数量，且宽度恒定
  respSpec = {
    status: 200,
    body: {
      line: 'AI Harness', status: 'ok', stale: false, updated_at: '2026-12-14T19:53:00+08:00', retrying: false,
      tasks: [{ name: '原位刷新验收', engine: 'agy', state: 'running', round: 1, elapsed: 120, activity: '正在跑单测' }],
    },
  };
  await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await page.waitForFunction(() => /后台在跑 1 个/.test(document.getElementById('hbar')?.textContent || ''));
  const mOkFolded = await measure();
  assert.equal(mOkFolded.listHidden, true, '默认收起');
  assert.match(mOkFolded.cls, /hbar-folded/);
  assert.doesNotMatch(mOkFolded.cls, /hbar-down|hbar-loading|hbar-stale/);
  assert.equal(mOkFolded.width, mLoading.width, '宽度恒定: loading vs ok-folded');

  // 展开后宽度仍恒定
  await page.locator('.hbar-fold').click();
  const mOkOpen = await measure();
  assert.equal(mOkOpen.listHidden, false, '点击展开后列表可见');
  assert.equal(mOkOpen.width, mLoading.width, '宽度恒定: ok-folded vs ok-open');

  // 4) 陈旧 SWR（200 stale:true）：标明最后时间与正在重试
  respSpec = {
    status: 200,
    body: {
      line: 'AI Harness', status: 'stale', stale: true, updated_at: '2026-12-14T19:53:00+08:00', stale_age: 22, retrying: true,
      tasks: [{ name: '原位刷新验收', engine: 'agy', state: 'running', round: 1, elapsed: 142, activity: '正在跑单测' }],
    },
  };
  await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await page.waitForFunction(() => document.getElementById('hbar')?.classList.contains('hbar-stale'));
  const mStale = await measure();
  assert.match(mStale.text, /数据陈旧/);
  assert.match(mStale.text, /19:53/);
  assert.match(mStale.text, /正在重试/);
  assert.equal(mStale.width, mLoading.width, '宽度恒定: stale');

  // 5) 陈旧过期（503 initial_load:false）：必须清空旧任务列表，绝不持续把旧数据当正在运行
  respSpec = {
    status: 503,
    body: { error: 'stale expired', status: 'error', initial_load: false, last_updated_at: '2026-12-14T19:53:00+08:00', retrying: true },
  };
  await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await page.waitForFunction(() => /旧数据已停用/.test(document.getElementById('hbar')?.textContent || ''));
  const mExpired = await measure();
  assert.match(mExpired.cls, /hbar-down/);
  assert.equal(mExpired.lineCount, 0, '过期后绝不继续渲染旧任务');
  assert.doesNotMatch(mExpired.text, /原位刷新验收|后台在跑/);
  assert.match(mExpired.text, /19:53/);
  assert.match(mExpired.text, /正在重试/);
  assert.equal(mExpired.width, mLoading.width, '宽度恒定: expired');

  // 6) 恢复后清掉所有陈旧与错误态
  respSpec = {
    status: 200,
    body: {
      line: 'AI Harness', status: 'ok', stale: false, updated_at: '2026-12-14T19:56:00+08:00', retrying: false,
      tasks: [{ name: '恢复后新任务', engine: 'Gemini App', state: 'running', round: 1, elapsed: 15, activity: '已恢复' }],
    },
  };
  await page.evaluate(() => window.__hbarRefresh && window.__hbarRefresh());
  await page.waitForFunction(() => /恢复后新任务/.test(document.getElementById('hbar-list')?.textContent || ''));
  const mRec = await measure();
  assert.doesNotMatch(mRec.cls, /hbar-down|hbar-loading|hbar-stale/);
  assert.doesNotMatch(mRec.text, /数据陈旧|旧数据已停用|不可用/);
  assert.equal(mRec.width, mLoading.width, '宽度恒定: recovered');

  // 7) 按板隔离：切到另一块板路径后状态独立（默认收起、未继承上板数据）
  const iso = await page.evaluate(() => {
    const k1 = window.__hbar.boardKey({ pathname: '/%E6%9C%AC%E6%9C%BA-Harness%E4%BC%98%E5%8C%96.html' });
    const k2 = window.__hbar.boardKey({ pathname: '/%E7%8A%B6%E6%80%81%E6%9D%BF.html' });
    history.pushState({}, '', '/%E7%8A%B6%E6%80%81%E6%9D%BF.html');
    const st2 = window.__hbarState();
    return { k1, k2, st2 };
  });
  assert.notEqual(iso.k1, iso.k2);
  assert.equal(iso.st2.key, '/状态板.html');
  assert.equal(iso.st2.folded, true, '新板状态独立且默认收起');
  assert.equal(iso.st2.taskCount, 0, '新板不继承旧板任务');
  assert.deepEqual(errors, []);
});

test('live-panel 1214 工作线目录入口：仅本机 8777 挂到页脚次要入口，file/他端口/远端不露坏链且不干扰首屏', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css } = s;
  const html = `<!doctype html><meta charset="utf-8"><title>测试板</title>
<link rel="stylesheet" href="/kit.css">
<div class="wrap">
  <header class="head"><h1>测试板</h1><p class="sub" id="freshness" data-gen="1797249120">生成于 <b>2026-12-14 19:52</b> · <span id="age"></span></p></header>
  <div style="height:900px"></div>
  <p class="foot">本地文件<br><a href="./_index.html">↗ 全部状态板(总览页)</a> · 外壳</p>
</div>
<script src="/kit.js" data-board-kit="d1"></script>`;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route('**/*', r => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/_board_helpers.json') return r.fulfill({ status: 404, json: {} });
    if (pathname === '/b.html') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    return r.fulfill({ json: {} });
  });

  // 本机 8777：页脚出现 /directory/ 链接，且不在首屏（y > 800）
  await page.goto('http://127.0.0.1:8777/b.html');
  const on8777 = await page.evaluate(() => {
    const a = document.querySelector('.foot a.kit-dir-link');
    const r = a ? a.getBoundingClientRect() : null;
    const fn = window.__boardDirEntry.isLocal8777;
    return {
      exists: !!a,
      href: a ? a.getAttribute('href') : '',
      text: a ? a.textContent : '',
      inFoot: !!(a && a.closest('.foot')),
      topY: r ? Math.round(r.top) : -1,
      checks: {
        ip8777: fn({ protocol: 'http:', hostname: '127.0.0.1', port: '8777' }),
        lh8777: fn({ protocol: 'http:', hostname: 'localhost', port: '8777' }),
        sub8777: fn({ protocol: 'http:', hostname: 'app.localhost', port: '8777' }),
        otherPort: fn({ protocol: 'http:', hostname: '127.0.0.1', port: '8778' }),
        fileProto: fn({ protocol: 'file:', hostname: '', port: '' }),
        https8777: fn({ protocol: 'https:', hostname: '127.0.0.1', port: '8777' }),
        remote: fn({ protocol: 'http:', hostname: 'example.com', port: '8777' }),
      },
    };
  });
  assert.equal(on8777.exists, true);
  assert.equal(on8777.href, '/directory/');
  assert.equal(on8777.text, '工作线目录');
  assert.equal(on8777.inFoot, true);
  assert.ok(on8777.topY > 800, '页脚次要入口不干扰首屏: top=' + on8777.topY);
  assert.deepEqual(on8777.checks, { ip8777: true, lh8777: true, sub8777: true, otherPort: false, fileProto: false, https8777: false, remote: false });

  // 非 8777（其他端口与远端域名）：绝不渲染链接，不露坏链
  for (const url of ['http://127.0.0.1:9999/b.html', 'https://boards.example.com/b.html']) {
    await page.goto(url);
    assert.equal(await page.locator('.kit-dir-link').count(), 0, '非 8777 不应渲染目录链接: ' + url);
  }
});

test('search31 #c01a 历史回答全文检索：跨状态找回3万/示例业务迁移/并发、展开分段依据时间原问历史、防退化与隔离回归', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css } = s;

  const concRecord = JSON.stringify({
    v: 1,
    ack: 'r1214-conc',
    short_title: '网页端并发容量够不够',
    question: '12-14 你问:网页端并发够不够,调研要不要放网页跑？',
    state: 'seen',
    seen: true,
    has_card_basis: true,
    conclusion: '十二路并发处理日常派单够用，长耗时调研继续放网页端跑',
    done: '实测二十一件任务中位排队七秒，峰值队列可平滑削峰',
    left: '补齐排队超时告警核验',
    data_time: '2026-12-14 17:40 · 线上读回 21 件派单记录',
    basis: [
      { label: '回答', text: '十二路并发处理日常派单够用，长耗时调研继续放网页端跑。\n实测二十一件任务中位排队七秒。' },
      { label: '理由', text: '独立上下文窗口不占主会话额度，队列上限十五件。' },
      { label: '对比表', rows: [['通道', '并发上限', '中位排队'], ['网页端', '12路', '7秒']] }
    ],
    ts: '2026-12-14T18:05',
    history: [
      {
        ts: '2026-12-14T17:45',
        conclusion: '十二路并发处理日常派单够用，长耗时调研继续放网页端跑',
        done: '实测二十一件任务中位排队七秒',
        left: '补齐排队超时告警核验',
        user_reply: { choice: '看过了', note: '先把监控加上', ts: '2026-12-14T18:05' }
      }
    ]
  }).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  function buildBoardHtml(gen, extraNewRows) {
    return `<!doctype html><meta charset="utf-8"><title>工程总控 状态板</title>
<link rel="stylesheet" href="/kit.css">
<div class="wrap">
  <header class="head"><div class="eyebrow">第 v3.1 棒 · 来源:实测</div><h1>工程总控 状态板</h1><p class="sub" id="freshness" data-gen="${gen}">生成于 <b>2026-12-14 22:20</b> · <span id="age"></span></p></header>
  <div class="zone"><h2>要你的</h2><span class="n">2 件</span>
    <article class="card" data-ack="ask-dec1" data-since="2026-12-14T21:00">
      <div class="body"><div class="top"><h2 class="q">切流窗口定在明早八点可以吗？</h2>
        <div class="otext"><div class="otext-h">背景原文</div><div class="otext-b">第一段决策背景原文绝不折叠。<br>第二段保留完整可见高度与复制。</div></div>
        <div class="checks"><div class="opts"><div class="opt pick"><b>照定</b></div><div class="opt"><b>改期</b></div></div></div>
      </div></div>
    </article>
    <article class="card" data-ack="ask-3w01" data-asked="1" data-accept="1" data-done-state="partial" data-left="逐条核对历史差异后新会话签收 ${['/Us', 'ers/demo/.claude/scratch/secret'].join('')}" data-since="2026-12-14T21:10">
      <div class="body">
        <span class="done-state ds-partial">部分完成 · 还差：逐条核对历史差异</span>
        <h2 class="q">部分完成 · 不按3万自动开交接，空间不足先保存检查点再自动压缩</h2>
        <div><small>你问：这个3万阈值 [3万]+ 现在到底是不是合适的阈值？ &lt;img src=x onerror=window.__xss=1&gt;</small></div>
        <small class="live-proof">线上读回 · 12-14 21:10 五次压缩样本 3.5万-6.8万 ~/.status-board/codex-runs/run1</small>
        <div class="accept-ans"><div class="accept-got-h">回答</div><p class="accept-ans-p"><a class="accept-ans-v" href="#row-r1214-3w"><b>不按3万自动开交接，空间不足先保存检查点再自动压缩。</b></a>两线五次压缩后均在3.5万至6.8万之间，按3万切会频繁重开，产物已记 .gemini-task/t1/result.md。</p></div>
        <div class="checks"><div class="opts"><div class="opt pick" data-val="通过"><b>看过了</b></div><div class="opt" data-val="不通过"><b>没答到点上</b></div></div></div>
      </div>
    </article>
  </div>
  <div class="zone"><h2>你交代的</h2><span class="n">6 件</span></div>
  <article class="card"><div class="body"><div class="checks">
    <div class="crow" data-status="doing" data-ack="r1214-3w" data-asked="1" data-origin="you" data-created="2026-12-14T17:39" data-upd="2026-12-14T21:10" data-eta="12-14" data-name="自动压缩3万阈值是否合适">
      <span class="mk"></span><span class="txt"><b>这个3万阈值 [3万]+ 现在到底是不是合适的阈值？</b><span class="why">现状:已挂回答卡说明五次压缩实测。下一步:逐条核对历史差异。</span></span>
    </div>
    <div class="crow" data-status="done" data-ack="r1214-conc" data-asked="1" data-answer-seen="1" data-origin="you" data-created="2026-12-14T12:00" data-upd="2026-12-14T18:05" data-eta="12-14" data-name="网页端并发容量够不够" data-sum="看过了回答: 12 14 你问 网页端并发够不够" data-answer-record="${concRecord}">
      <span class="mk"></span><span class="txt"><b>12-14 你问:网页端并发够不够,调研要不要放网页跑？</b><span class="res">你 12-14 18:05 看过了回答</span></span>
    </div>
    <div class="crow" data-status="done" data-ack="r1214-mig" data-asked="1" data-accept-at="2026-12-14T20:30" data-origin="you" data-created="2026-12-14T15:00" data-upd="2026-12-14T20:30" data-eta="12-14" data-name="四线与运维切换安排" data-live="12-14 20:25 六线演练对账单" data-sum="六线准备材料与压测全部达标">
      <span class="mk"></span><span class="txt"><b>这几条业务线到底什么时候一起切过来？</b><span class="res">示例业务迁移六份准备材料与四十路压测已全部达标，定于明早统一接班。</span></span>
    </div>
    ${extraNewRows}
  </div></div></article>
  <div class="zone"><h2>排队中的活</h2></div>
</div>
<script src="/kit.js" data-board-kit="s31"></script>`;
  }

  const threeNewRows = [1, 2, 3].map(i => `
    <div class="crow" data-status="doing" data-ack="r1214-new${i}" data-asked="1" data-origin="you" data-created="2026-12-14T22:1${i}" data-upd="2026-12-14T22:1${i}" data-eta="12-14" data-name="新增日常问答第${i}条">
      <span class="mk"></span><span class="txt"><b>新增日常核对第${i}问进展如何？</b><span class="why">现状:第${i}项常规检查正常推进。下一步:明早复核。</span></span>
    </div>`).join('\n');

  let liveBoardBody = buildBoardHtml('1797258000', threeNewRows);
  const archiveA = `<div class="wrap"><div class="crow" data-status="done" data-ack="r1201-arch" data-asked="1" data-answer-seen="1" data-name="早期留档灰度答复" data-sum="看过了回答: 早期留档"><span class="txt"><b>12-01 你问:留档冷数据能否检索？</b><span class="res">留档页冷数据同样支持全文关键词找回。</span></span></div></div>`;
  const boardB = `<!doctype html><meta charset="utf-8"><title>独立B板 状态板</title><link rel="stylesheet" href="/kit.css"><div class="wrap"><header class="head"><h1>独立B板 状态板</h1><p class="sub" id="freshness" data-gen="1797258001">生成</p></header><div class="zone"><h2>要你的</h2><span class="n">0 件</span></div><div class="zone"><h2>你交代的</h2><span class="n">0 件</span></div><article class="card"><div class="body"><div class="checks"></div></div></article><div class="zone"><h2>排队中的活</h2></div></div><script src="/kit.js" data-board-kit="s31"></script>`;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));

  let failArchive = false;
  await page.route('**/*', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/kit.js') return r.fulfill({ contentType: 'application/javascript', body: kit });
    if (u.pathname === '/kit.css') return r.fulfill({ contentType: 'text/css', body: css });
    if (u.pathname === '/a.html') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: liveBoardBody });
    if (u.pathname === '/a-%E7%95%99%E6%A1%A3.html' || decodeURIComponent(u.pathname) === '/a-留档.html') {
      if (failArchive) return r.fulfill({ status: 500, body: 'err' });
      return r.fulfill({ contentType: 'text/html; charset=utf-8', body: archiveA });
    }
    if (u.pathname === '/b.html') return r.fulfill({ contentType: 'text/html; charset=utf-8', body: boardB });
    if (u.pathname === '/_answers') return r.fulfill({ json: { answers: {} } });
    return r.fulfill({ status: 404, body: '' });
  });

  await page.goto('https://search31-iso.test/a.html');
  await page.locator('.ans-hist-panel .ans-hist-input').waitFor({ state: 'visible' });

  // 1) 默认首屏不淹没（最多露 3 条最新问答，其余折叠），且决策卡 .otext 原文绝不折叠
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-item').count(), 3, '默认首屏只露最新 3 条问答，不淹没页面');
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-more').count(), 1, '超出 3 条时提供展开其余历史回答入口');
  const otextState = await page.evaluate(() => {
    const ob = document.querySelector('article.card[data-ack="ask-dec1"] .otext-b');
    let inClosedDetails = false;
    for (let p = ob; p; p = p.parentElement) {
      if (p.tagName === 'DETAILS' && !p.open) inClosedDetails = true;
    }
    return { visible: !!(ob && ob.offsetHeight > 20), inClosedDetails, text: ob ? ob.textContent : '' };
  });
  assert.equal(otextState.visible, true, '决策卡原文 .otext 必须完整可见');
  assert.equal(otextState.inClosedDetails, false, '决策卡原文 .otext 绝不能被折叠进 details');

  // 2) 新增三条后，按关键词查「3万」「示例业务迁移」「并发」+ 留档「冷数据」，覆盖在做/已完成/已看回答正文，且不重复、不露内部路径、不被摘要覆盖、已读非完成
  const input = page.locator('.ans-hist-panel .ans-hist-input');
  for (const c of [
    { kw: '3万', ack: 'r1214-3w', st: '在做', title: '自动压缩3万阈值是否合适', bodyNeed: '五次压缩后均在3.5万至6.8万之间' },
    { kw: '示例业务迁移', ack: 'r1214-mig', st: '已完成', title: '四线与运维切换安排', bodyNeed: '四十路压测已全部达标' },
    { kw: '并发', ack: 'r1214-conc', st: '已看回答', title: '网页端并发容量够不够', bodyNeed: '先把监控加上' },
    { kw: '冷数据', ack: 'r1201-arch', st: '已看回答', title: '早期留档灰度答复', bodyNeed: '留档页冷数据同样支持全文关键词找回' }
  ]) {
    await input.fill(c.kw);
    const items = page.locator('.ans-hist-panel .ans-hist-item');
    assert.equal(await items.count(), 1, `搜 ${c.kw} 应命中唯一去重条目`);
    const item = items.first();
    assert.equal(await item.getAttribute('data-hist-key'), c.ack);
    assert.equal(await item.locator('.ans-hist-st').innerText(), c.st, `${c.kw} 状态标签应为 ${c.st}（已读非完成）`);
    assert.equal(await item.locator('.ans-hist-title').innerText(), c.title, '首屏按问题短标题展示');
    const sumText = await item.locator('.ans-hist-kv').innerText();
    assert.match(sumText, /最新结论：/);
    assert.match(sumText, /已做：/);
    assert.match(sumText, /剩余：/);
    assert.doesNotMatch(sumText, /看过了回答:/, '不被机械摘要覆盖');

    // 点击展开：核对原问、数据时间、完整分段依据（含并发对比表）与历史记录
    await item.locator('summary.ans-hist-sum').click();
    const detailText = await item.locator('.ans-hist-detail').innerText();
    assert.match(detailText, /原问/);
    assert.match(detailText, /数据时间/);
    assert.match(detailText, /完整分段依据/);
    assert.match(detailText, /历史记录/);
    assert.ok(detailText.includes(c.bodyNeed), `展开详情应含完整依据/历史: ${c.bodyNeed}`);
    assert.doesNotMatch(detailText + sumText, /\/Users\/|~\/\.status-board|\.gemini-task/, '绝不展示内部路径');
    if (c.kw === '并发') {
      assert.equal(await item.locator('table.ans-hist-tbl tr').count(), 2, '展开可见完整分段对比表');
    }
  }

  // 3) 复用并联动台账 .rfind + 正则元字符与 XSS 转义安全
  await input.fill('[3万]+');
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-item').count(), 1, '正则特殊字符字面量安全检索');
  const ledgerRfindVal = await page.evaluate(() => {
    const rf = document.querySelector('#fsx-ledger .rfind');
    return rf ? rf.value : '';
  });
  assert.equal(ledgerRfindVal, '[3万]+', '与现有台账 .rfind 双向复用同步');
  assert.equal(await page.evaluate(() => Boolean(window.__xss)), false, 'HTML/XSS 载荷严格转义不执行');

  // 4) 原位自动刷新保草稿与焦点（搜索框焦点/选区 + 卡片草稿框文字均不丢失）
  const cardNote = page.locator('article.card[data-ack="ask-dec1"] textarea.ans-note');
  await cardNote.fill('明早八点前我再看一眼监控草稿');
  await input.focus();
  await page.evaluate(() => {
    const el = document.querySelector('.ans-hist-panel .ans-hist-input');
    el.setSelectionRange(1, 4);
  });
  liveBoardBody = buildBoardHtml('1797258099', threeNewRows + `
    <div class="crow" data-status="doing" data-ack="r1214-new4" data-asked="1" data-origin="you" data-created="2026-12-14T22:25" data-upd="2026-12-14T22:25" data-eta="12-14" data-name="刷新新增第四问">
      <span class="mk"></span><span class="txt"><b>刷新时新进来的问题？</b><span class="why">现状:含 [3万]+ 标记的新进展。下一步:继续观察。</span></span>
    </div>`);
  await page.evaluate(async () => {
    const resp = await fetch('/a.html', { cache: 'no-store' });
    const txt = await resp.text();
    const doc = new DOMParser().parseFromString(txt, 'text/html');
    // 触发真实可见页 visibilitychange 立即原位同步路径
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return Boolean(doc);
  });
  await page.waitForFunction(() => document.querySelector('#freshness')?.getAttribute('data-gen') === '1797258099');
  const afterRefresh = await page.evaluate(() => {
    const inp = document.querySelector('.ans-hist-panel .ans-hist-input');
    const ta = document.querySelector('article.card[data-ack="ask-dec1"] textarea.ans-note');
    return {
      focusedIsInput: document.activeElement === inp,
      selStart: inp.selectionStart,
      selEnd: inp.selectionEnd,
      val: inp.value,
      draft: ta ? ta.value : '',
      hitCount: document.querySelectorAll('.ans-hist-panel .ans-hist-item').length
    };
  });
  assert.equal(afterRefresh.focusedIsInput, true, '原位刷新后搜索输入框焦点保持');
  assert.equal(afterRefresh.selStart, 1);
  assert.equal(afterRefresh.selEnd, 4);
  assert.equal(afterRefresh.val, '[3万]+');
  assert.equal(afterRefresh.draft, '明早八点前我再看一眼监控草稿', '原位刷新后卡片未交草稿完整保留');
  assert.equal(afterRefresh.hitCount, 2, '原位刷新后新行立刻纳入检索结果');

  // 5) 跨板隔离、空数据与请求失败回归
  failArchive = true;
  await page.goto('https://search31-iso.test/b.html');
  await page.locator('.ans-hist-panel .ans-hist-input').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-input').inputValue(), '', '跨板切换不串搜索词');
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-item').count(), 0, '空板默认零噪音且不串 A 板历史回答');
  await page.locator('.ans-hist-panel .ans-hist-input').fill('示例业务迁移');
  assert.equal(await page.locator('.ans-hist-panel .ans-hist-empty').count(), 1, '空板无命中显示友好空态且留档 500 不崩');
  assert.deepEqual(pageErrors, []);
});

test('insert-cards 1214 #b192 原位增量同步要你的卡区：空→3、2→3、撤卡、换卡、五类卡型、合批拆批、草稿焦点滚动保活、提交可读与tab回前台', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md } = s;
  const http = require('http');
  const now = Date.now();
  const answersStore = {};

  const makeDec = (ack, q) => `<article class="card" data-ack="${ack}" data-since="${stamp(now - 120000)}"><div class="body"><div class="top"><div class="chips"><span class="chip id">${ack}</span></div><h2 class="q">${q}</h2><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>我的建议</b>：选A</span></div><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick" data-val="方案A"><b>方案A</b></div><div class="opt" data-val="方案B"><b>方案B</b></div></div></span></div></div></div></div></article>`;
  const makeDo = (ack, q) => `<article class="card" data-ack="${ack}" data-since="${stamp(now - 90000)}"><div class="body"><div class="top"><div class="chips"><span class="chip id">${ack}</span></div><h2 class="q">${q}</h2><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>要你做的步骤</b><ul class="sub"><li>执行检查</li><li>确认通过</li></ul></span></div></div><div class="otext ocopy"><div class="otext-h">命令</div><div class="otext-b ocode">echo ok</div></div></div></div></article>`;
  const makeAcc = (ack, q, state = 'done') => `<article class="card" data-ack="${ack}" data-since="${stamp(now - 60000)}" data-accept="1" data-done-state="${state}" data-accept-fmt="2"><div class="body"><div class="top"><div class="chips"><span class="chip id">${ack}</span></div><h2 class="q">${q}</h2><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div></div></span></div></div></div></div></article>`;
  const makeAsk = (ack, q) => `<article class="card" data-asked="1" data-ack="${ack}" data-since="${stamp(now - 30000)}" data-accept="1" data-accept-fmt="2"><div class="body"><div class="top"><div class="chips"><span class="chip id">${ack}</span></div><h2 class="q">${q}</h2><div class="accept-ans"><div class="accept-got-h">回答</div><p class="accept-ans-p">已核实根因。</p></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt pick" data-val="通过"><b>看过了</b></div><div class="opt" data-val="不通过"><b>没答到点上</b></div></div></span></div></div></div></div></article>`;
  const makePartial = (ack, q, left) => `<article class="card" data-ack="${ack}" data-since="${stamp(now - 20000)}" data-accept="1" data-done-state="partial" data-left="${left}"><div class="body"><div class="top"><div class="chips"><span class="chip id">${ack}</span><span class="chip done-state ds-partial">部分完成</span></div><h2 class="q">${q}</h2><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>还差</b>：${left}</span></div></div></div></div></article>`;

  const makePage = (gen, cardsHtml, kitHash = 'k1') => `<!doctype html><meta charset="utf-8"><title>测试状态板</title>
<link rel="stylesheet" href="/kit.css">
<div class="wrap">
  <header class="head"><div class="eyebrow">测试线 · v1.0</div><h1>测试状态板</h1><p class="sub" id="freshness" data-gen="${gen}">生成于 <b>2026-12-14 21:18</b> · <span id="age"></span></p></header>
  <div class="zone"><h2>你交代的</h2></div>
  <article class="card" data-ack="ledger"><div class="body"><div class="checks"><div class="crow" id="row-r1" data-status="doing" data-ack="r1" data-eta="${md(now)}" data-created="${stamp(now - 60000)}" data-fp0="${stamp(now - 60000)}" data-upd="${stamp(now - 60000)}" data-txt-at="${stamp(now - 60000)}"><span class="mk"></span><span class="txt"><b>测试台账行</b></span></div></div></div></article>
  <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
  ${cardsHtml || '<div class="empty"><b>✅ 此刻没有需要你的</b></div>'}
  <div style="height:900px"></div>
  <div class="zone"><h2>排队中的活</h2></div>
  <div id="refresh-badge"><span id="refresh-text">自动刷新中</span></div>
</div>
<script src="/kit.js" data-board-kit="${kitHash}"></script>`;

  let html = makePage('1797255300', '');
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/board.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(html); }
    if (u.pathname === '/kit.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); return res.end(kit); }
    if (u.pathname === '/kit.css') { res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }); return res.end(css); }
    if (u.pathname === '/_answers') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ answers: answersStore })); }
    if (u.pathname === '/_answer' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        try {
          const d = JSON.parse(body || '{}');
          if (d.id && !d.clear) answersStore[d.id] = { q: d.q || '', choice: d.choice || '', note: d.note || '', ts: d.ts || new Date().toISOString(), sub: d.sub || undefined };
          else if (d.id && d.clear) delete answersStore[d.id];
          else if (Array.isArray(d.submit)) d.submit.forEach(id => { if (answersStore[id]) answersStore[id].sub = d.ts || new Date().toISOString(); });
        } catch (_) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, answers: answersStore }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(`http://127.0.0.1:${port}/board.html`);
  await page.waitForSelector('#zone-要你的');
  await page.evaluate(() => { window.__icTok = 'alive'; });

  // 1) 空 -> 3（决策 + 动手 + 验收）
  html = makePage('1797255360', [makeDec('ask-d1', '决策一'), makeDo('ask-do1', '动手一'), makeAcc('ask-a1', '验收一')].join('\n'));
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => document.querySelectorAll('article.card[data-ack^="ask-"]').length === 3);
  const s1 = await page.evaluate(() => ({
    tok: window.__icTok,
    n: document.querySelector('#zone-要你的 .n')?.textContent || '',
    doDone: !!document.querySelector('article.card[data-ack="ask-do1"] .opt[data-vz-do="done"]'),
    copyBtn: !!document.querySelector('article.card[data-ack="ask-do1"] .otext-copy'),
    emptyVis: Array.from(document.querySelectorAll('div.empty')).some(e => e.style.display !== 'none' && /此刻没有/.test(e.textContent || '')),
  }));
  assert.equal(s1.tok, 'alive');
  assert.match(s1.n, /3/);
  assert.equal(s1.doDone, true);
  assert.equal(s1.copyBtn, true);
  assert.equal(s1.emptyVis, false);

  // 2) 保旧草稿/焦点/选区/滚动 + 撤卡(ask-do1) + 新增回答卡(ask-q1)与部分卡(ask-p1)
  await page.evaluate(() => {
    const ta = document.querySelector('article.card[data-ack="ask-d1"] .ans-note');
    ta.value = '草稿不丢b192';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    window.scrollTo(0, 220);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(1, 5);
  });
  html = makePage('1797255420', [makeDec('ask-d1', '决策一'), makeAcc('ask-a1', '验收一'), makeAsk('ask-q1', '回答一'), makePartial('ask-p1', '部分一', '差收尾')].join('\n'));
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => !!document.querySelector('article.card[data-ack="ask-q1"]') && !document.querySelector('article.card[data-ack="ask-do1"]') && !!document.getElementById('partial-prog'));
  const s2 = await page.evaluate(() => {
    const ta = document.querySelector('article.card[data-ack="ask-d1"] .ans-note');
    return {
      val: ta?.value,
      focused: document.activeElement === ta,
      selStart: ta?.selectionStart,
      selEnd: ta?.selectionEnd,
      n: document.querySelector('#zone-要你的 .n')?.textContent || '',
    };
  });
  assert.equal(s2.val, '草稿不丢b192');
  assert.equal(s2.focused, true);
  assert.equal(s2.selStart, 1);
  assert.equal(s2.selEnd, 5);
  assert.match(s2.n, /3/);

  // 3) 动态卡按钮提交落临时服务端 + tab 回前台同步（合批 3 张验收卡 + 换卡 ask-d1->ask-d2 + 撤已处理 ask-q1）
  await page.click('article.card[data-ack="ask-q1"] .opt[data-val="通过"]');
  await page.waitForTimeout(300);
  assert.equal(answersStore['ask-q1']?.choice, '通过');
  await page.fill('article.card[data-ack="ask-d1"] .ans-note', '');

  html = makePage('1797255480', [makeDec('ask-d2', '换卡决策二'), makeAcc('ask-a1', '验收一'), makeAcc('ask-a2', '验收二'), makeAcc('ask-p1', '部分一升级验收', 'done')].join('\n'));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => document.querySelectorAll('section.acc-grp article.card').length === 3 && !!document.querySelector('article.card[data-ack="ask-d2"]') && !document.querySelector('article.card[data-ack="ask-q1"]') && !document.getElementById('partial-prog'));

  // 4) 撤 1 张验收卡自动拆批
  html = makePage('1797255540', [makeDec('ask-d2', '换卡决策二'), makeAcc('ask-a1', '验收一'), makeAcc('ask-a2', '验收二')].join('\n'));
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => !document.querySelector('section.acc-grp') && document.querySelectorAll('article.card[data-ack^="ask-"]').length === 3);
  assert.equal(await page.evaluate(() => window.__icTok), 'alive');
  assert.deepEqual(errors, []);
});

test('onebox 1214 正式卡单框交互：已提交/未提交唯一原框与立即发送、续写/更正/清空/撤回、并发冲突保输入提醒', async (t) => {
  let playwright;
  try { playwright = require('playwright'); } catch { t.skip('安装 Playwright 后运行浏览器用例'); return; }
  const http = require('node:http');
  const kitJs = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');
  const kitCss = fs.readFileSync(path.join(__dirname, 'kit.css'), 'utf8');

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>单框验收</title>
<style>${kitCss}</style></head><body><div class="wrap">
<header class="head"><div class="eyebrow">状态板线 · 第 v1 棒</div><h1>单框验收</h1><div id="freshness" data-gen="1797255600"><span id="age"></span></div></header>
<div class="northstar"><b>目标</b> 单框交互回归</div>
<div class="zone" id="zone-要你的"><h2>要你的</h2><span class="n">1 件</span></div>
<article class="card" data-ack="ask-ob1" data-since="2026-12-14T21:50:00+08:00"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">要你拍</span></div><h2 class="q">单框交互测试卡</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick"><b>方案A</b></div><div class="opt"><b>方案B</b></div></div></span></div></div></div></article>
<div class="zone" id="zone-你交代的"><h2>你交代的</h2><span class="n">0 件</span></div>
</div><script data-board-kit="ob1">${kitJs}</script></body></html>`;

  const answersStore = {};
  const srv = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/board.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (u === '/_answers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers: answersStore }));
      return;
    }
    if (u === '/_answer') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const j = JSON.parse(body || '{}');
          if (Array.isArray(j.submit)) {
            const subTs = new Date().toISOString();
            for (const id of j.submit) {
              if (answersStore[id]) answersStore[id].sub = subTs;
            }
          } else if (j.id) {
            if (j.clear) delete answersStore[j.id];
            else answersStore[j.id] = { q: j.q || '', choice: j.choice || '', note: j.note || '', ts: j.ts || new Date().toISOString(), sub: j.sub || '', keep: j.keep || '' };
          }
        } catch (_) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, answers: answersStore }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(`http://127.0.0.1:${port}/board.html`);
  await page.waitForSelector('article.card[data-ack="ask-ob1"] textarea.ans-note');

  const card = page.locator('article.card[data-ack="ask-ob1"]');
  const note = card.locator('textarea.ans-note');
  const saveBtn = card.locator('button.ans-save');

  // 1) 未提交：只有一个原框与「保存并发送」，零追加控件
  assert.equal(await card.locator('textarea').count(), 1);
  assert.equal(await saveBtn.count(), 1);
  assert.equal(await saveBtn.textContent(), '保存并发送');
  assert.equal(await card.locator('[data-ans-followup-box], .ans-followup-input, .ans-followup-btn').count(), 0);

  // 2) 选方案A + 写第一句 + 保存并发送
  await card.locator('.opt', { hasText: '方案A' }).click();
  await note.fill('第一句意见');
  await saveBtn.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"] .ans-foot-status')?.textContent?.includes('已发送'));
  assert.ok(answersStore['ask-ob1'].sub);
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"]')?.classList.contains('ans-done'));

  // 3) 已提交后仍只有一个原框与「保存并发送」，零追加控件；原文后续写可立即重交
  assert.equal(await card.locator('textarea').count(), 1);
  assert.equal(await saveBtn.count(), 1);
  assert.equal(await saveBtn.textContent(), '保存并发送');
  assert.equal(await card.locator('[data-ans-followup-box], .ans-followup-input, .ans-followup-btn').count(), 0);
  await note.fill('第一句意见\n第二句续写');
  await saveBtn.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"] .ans-foot-status')?.textContent?.includes('已发送'));
  assert.ok(answersStore['ask-ob1'].sub);
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"]')?.classList.contains('ans-done'));
  for (let tries=0; tries<100 && answersStore['ask-ob1']?.note !== '第一句意见\n第二句续写'; ++tries) await page.waitForTimeout(30);
  assert.equal(answersStore['ask-ob1']?.note, '第一句意见\n第二句续写');

  // 4) 并发冲突：另一端先更新，本地未存输入点「立即发送」必须保输入提醒、不静默覆盖，二次点才覆盖
  await note.fill('第一句意见\n本地未存修改');
  const remoteTs = new Date(Date.now() + 5000).toISOString();
  answersStore['ask-ob1'] = { q: '单框交互测试卡', choice: '方案A', note: '第一句意见\n别人的并发回复', ts: remoteTs, sub: remoteTs };
  await saveBtn.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"] .ans-hint')?.textContent?.includes('已保留双版'));
  assert.equal(await note.inputValue(), '第一句意见\n本地未存修改');
  assert.equal(answersStore['ask-ob1']?.note, '第一句意见\n别人的并发回复');
  await card.locator('[data-conflict-use-local]').click({timeout:3000});
  await saveBtn.click({timeout:3000});
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ob1"] .ans-foot-status')?.textContent?.includes('已发送'),null,{timeout:3000});
  for (let tries=0; tries<100 && answersStore['ask-ob1']?.note !== '第一句意见\n本地未存修改'; ++tries) await page.waitForTimeout(30);
  assert.equal(answersStore['ask-ob1']?.note, '第一句意见\n本地未存修改');

  // 5) 撤回清空
  await card.locator('button.ans-undo:not([data-ans-action])').click();
  await page.waitForFunction(() => !document.querySelector('article.card[data-ack="ask-ob1"]')?.classList.contains('ans-done'));
  assert.equal(answersStore['ask-ob1'], undefined);
  assert.deepEqual(errors, []);
});

test('order-latest 1214 #b192 首屏排序：紧急故障与最新时间优先、8张动态新增不淹没、合批与旧卡可达、已提交保留、草稿焦点滚动保活', async (t) => {
  let playwright;
  try { playwright = require('playwright'); } catch { t.skip('安装 Playwright 后运行浏览器用例'); return; }
  const http = require('node:http');
  const kitJs = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');
  const kitCss = fs.readFileSync(path.join(__dirname, 'kit.css'), 'utf8');

  const makeDec = (id, title, since, extra = '') =>
    `<article class="card" data-ack="${id}"${since ? ` data-since="${since}"` : ''}${extra}><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">要你拍</span></div><h2 class="q">${title}</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick"><b>同意</b></div><div class="opt"><b>再改</b></div></div></span></div></div></div></article>`;
  const makeAcc = (id, title, since) =>
    `<article class="card" data-ack="${id}" data-accept="1" data-done-state="done" data-since="${since}"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">验收</span></div><h2 class="q">${title}</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div></div></span></div></div></div></article>`;
  const makePartial = (id, title, since) =>
    `<article class="card" data-ack="${id}" data-accept="1" data-done-state="partial" data-left="还差收尾" data-since="${since}"><div class="stripe s-warn"></div><div class="body"><div class="top"><div class="chips"><span class="chip">进度</span></div><h2 class="q">${title}</h2></div><div class="checks"></div></div></article>`;

  const makePage = (gen, cardsHtml) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>首屏排序验收</title>
<style>${kitCss}</style></head><body><div class="wrap">
<header class="head"><div class="eyebrow">状态板线 · 第 v1 棒</div><h1>首屏排序验收</h1><div id="freshness" data-gen="${gen}"><span id="age"></span></div></header>
<div class="northstar"><b>目标</b> 首屏排序回归</div>
<div class="zone" id="zone-要你的"><h2>要你的</h2><span class="n">0 件</span></div>
${cardsHtml}
<div class="zone" id="zone-你交代的"><h2>你交代的</h2><span class="n">0 件</span></div>
</div><script data-board-kit="ord1">${kitJs}</script></body></html>`;

  const old6 = [
    makeDec('ask-o1', '旧卡1', '2026-12-14T10:00:00+08:00'),
    makeDec('ask-o2', '旧卡2', '2026-12-14T11:00:00+08:00'),
    makeDec('ask-o3', '旧卡3', '2026-12-14T12:00:00+08:00'),
    makeDec('ask-o4', '旧卡4', '2026-12-14T13:00:00+08:00'),
    makeDec('ask-o5', '旧卡5', '2026-12-14T14:00:00+08:00'),
    makeDec('ask-o6', '旧卡6', '2026-12-14T15:00:00+08:00'),
  ];
  const newer7 = makeDec('ask-n7', '较新普通卡7', '2026-12-14T20:00:00+08:00');
  const fail8 = makeDec('ask-f8', '最新故障失败卡8', '2026-12-14T21:50:00+08:00', ' data-fault="1"');
  const partial1 = makePartial('ask-pp1', '部分完成卡不催验', '2026-12-14T21:55:00+08:00');

  let html = makePage('1797256000', [...old6, newer7, fail8, partial1].join('\n'));
  const answersStore = {
    'ask-o6': { q: '旧卡6', choice: '同意', note: '已提交的旧卡保留', ts: '2026-12-14T15:30:00+08:00', sub: '2026-12-14T15:30:00+08:00' },
  };
  const srv = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/board.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (u === '/_answers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers: answersStore }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(`http://127.0.0.1:${port}/board.html`);
  await page.waitForSelector('article.card[data-ack="ask-f8"]');

  // 1) 8张正式卡 + 1张部分完成：首屏前6不淹没最新故障卡8与较新卡7；旧卡通过「再看」可达；部分完成不催验
  const initState = await page.evaluate(() => {
    const domIds = Array.from(document.querySelectorAll('article.card[data-ack]'))
      .filter(c => !c.classList.contains('partial-src-card'))
      .map(c => c.getAttribute('data-ack'));
    const fsRows = Array.from(document.querySelectorAll('#fsx-host-you .fsx-list > *')).map(r => r.textContent || '');
    const fsVis = Array.from(document.querySelectorAll('#fsx-host-you .fsx-list > *:not(.fsx-over)')).map(r => r.textContent || '');
    const fsMore = document.querySelector('#fsx-host-you .fsx-more')?.textContent || '';
    const ppSec = !!document.getElementById('partial-prog');
    const ppBtns = document.querySelectorAll('#partial-prog button, #partial-prog .opts').length;
    const o6Done = document.querySelector('article.card[data-ack="ask-o6"]')?.classList.contains('ans-done');
    const headN = document.querySelector('#zone-要你的 .n')?.textContent || '';
    return { domIds, fsRows, fsVis, fsMore, ppSec, ppBtns, o6Done, headN };
  });
  assert.equal(initState.domIds[0], 'ask-f8');
  assert.equal(initState.domIds[1], 'ask-n7');
  assert.equal(initState.domIds.length, 8);
  assert.equal(initState.o6Done, true);
  assert.equal(initState.ppSec, true);
  assert.equal(initState.ppBtns, 0);
  assert.ok(initState.fsVis.some(t => t.includes('最新故障失败卡8')), '首屏必须直接露出第8张故障卡');
  assert.ok(initState.fsVis.some(t => t.includes('较新普通卡7')), '首屏必须直接露出第7张较新卡');
  assert.match(initState.fsMore, /再看/);
  assert.match(initState.headN, /7.*已发 1 件（待接手）/);

  // 2) 在旧卡中写草稿保焦点滚动，动态新增第9张无时间戳新卡 + 3张合批验收卡
  await page.evaluate(() => {
    const ta = document.querySelector('article.card[data-ack="ask-n7"] textarea.ans-note');
    ta.value = '正在编辑的草稿不丢';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    window.scrollTo(0, 260);
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(2, 6);
  });
  const dyn9 = makeDec('ask-d9', '动态新增无时间戳新卡9', '');
  const batch3 = [
    makeAcc('ask-b1', '合批验收1', '2026-12-14T21:10:00+08:00'),
    makeAcc('ask-b2', '合批验收2', '2026-12-14T21:11:00+08:00'),
    makeAcc('ask-b3', '合批验收3', '2026-12-14T21:12:00+08:00'),
  ];
  html = makePage('1797256060', [...old6, newer7, fail8, dyn9, ...batch3, partial1].join('\n'));
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'auto'));
  await page.waitForFunction(() => !!document.querySelector('article.card[data-ack="ask-d9"]') && document.querySelectorAll('section.acc-grp article.card').length === 3);

  const afterDyn = await page.evaluate(() => {
    const ta = document.querySelector('article.card[data-ack="ask-n7"] textarea.ans-note');
    const domIds = Array.from(document.querySelectorAll('article.card[data-ack]'))
      .filter(c => !c.classList.contains('partial-src-card'))
      .map(c => c.getAttribute('data-ack'));
    const fsVis = Array.from(document.querySelectorAll('#fsx-host-you .fsx-list > *:not(.fsx-over)')).map(r => r.textContent || '');
    return {
      val: ta?.value,
      focused: document.activeElement === ta,
      selStart: ta?.selectionStart,
      selEnd: ta?.selectionEnd,
      scrollY: window.scrollY,
      domIds,
      fsVis,
      o6Done: document.querySelector('article.card[data-ack="ask-o6"]')?.classList.contains('ans-done'),
      grpCount: document.querySelectorAll('section.acc-grp article.card').length,
    };
  });
  assert.equal(afterDyn.val, '正在编辑的草稿不丢');
  assert.equal(afterDyn.focused, true);
  assert.equal(afterDyn.selStart, 2);
  assert.equal(afterDyn.selEnd, 6);
  assert.equal(afterDyn.o6Done, true);
  assert.equal(afterDyn.grpCount, 3);
  assert.equal(afterDyn.domIds[0], 'ask-f8', '明确故障卡仍排首位');
  assert.equal(afterDyn.domIds[1], 'ask-d9', '无时间戳动态新卡优先于旧卡');
  assert.ok(afterDyn.fsVis.some(t => t.includes('动态新增无时间戳新卡9')));
  assert.ok(afterDyn.domIds.includes('ask-o1'), '旧卡1不丢');
  assert.deepEqual(errors, []);
});

test('首屏进展跨日时钟:00:02 跑 ago(8) 归昨天 23:54 且跨日后 00:01 归今天', { timeout: 60000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, md } = s;
  const fixedNow = new Date(2026, 11, 15, 0, 2, 0).getTime();
  const ago = min => fixedNow - min * 60e3;
  const makeBoard = recentMin => {
    const at = ago(recentMin);
    const row = `<div class="crow" data-status="doing" data-ack="r1215-cross" data-eta="${md(fixedNow + 864e5)}" data-you="wait"
      data-fp0="${stamp(fixedNow - 5 * 864e5)}" data-upd="${stamp(at)}" data-txt-at="${stamp(at)}"><span class="mk"></span><span class="txt"><b>跨日验证事</b><span class="why">现状:跨日边界验证。</span></span></div>`;
    return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>跨日测试 状态板</title>
    <link rel="stylesheet" href="/kit.css"><main class="wrap">
      <p data-gen="${Math.floor(fixedNow / 1000)}">crossday</p>
      <div class="zone"><h2>要你的</h2><span class="n">0 件</span></div>
      <div class="empty" id="yours-empty">✅ 此刻没有需要他的</div>
      <div class="zone"><h2>你交代的</h2></div>
      <article class="card" data-ack="ledger"><div class="body"><div class="checks">${row}</div></div></article>
      <div class="zone"><h2>排队中的活</h2></div>
      <div class="empty" id="queue-empty">队列为空</div>
    </main><script src="/kit.js"></script></html>`;
  };
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const openWithClock = async (html, routePath) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript(fixed => {
      const OrigDate = Date;
      function FixedDate(...args) {
        if (!(this instanceof FixedDate)) return new OrigDate(fixed).toString();
        return args.length ? new OrigDate(...args) : new OrigDate(fixed);
      }
      FixedDate.prototype = OrigDate.prototype;
      FixedDate.now = () => fixed;
      FixedDate.parse = OrigDate.parse;
      FixedDate.UTC = OrigDate.UTC;
      window.Date = FixedDate;
    }, fixedNow);
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
      if (pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
      if (pathname === routePath) return route.fulfill({ contentType: 'text/html', body: html });
      return route.fulfill({ json: {} });
    });
    await page.goto(`https://crossday1215.test${routePath}`);
    await page.locator('#fsx-host-digest').waitFor({ state: 'visible' });
    return page;
  };
  const pYesterday = await openWithClock(makeBoard(8), '/yest.html');
  assert.equal(await pYesterday.locator('.fsx-dg-say').textContent(), '没有等你的、也没有过了预计的事,最近一次进展在昨天 23:54。');
  await pYesterday.close();
  const pToday = await openWithClock(makeBoard(1), '/today.html');
  assert.equal(await pToday.locator('.fsx-dg-say').textContent(), '没有等你的、也没有过了预计的事,最近一次进展在今天 00:01。');
  await pToday.close();
});

test('orphan-guard 1215: 点记下后收卡零误报，未交长文保留中性提示、原问题全文且不按14天删', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = new Date(2026, 11, 15, 0, 15, 0).getTime();
  const q1 = '运维 23:32 完整原问题：请确认是否按新方案切换生产配置并保留旧日志回滚窗口？';
  const q2 = '投流未送长文完整原问题：请确认 Q4 投放预算分档阈值与异常熔断处理方式？';
  const qOld = '30天前历史未送草稿完整原问题：超过14天的未送草稿仍不得自动删除？';
  const card1 = `<article class="card" data-ack="ask-keep-ok" data-since="${stamp(now - 120e3)}"><div class="body"><div class="top"><h2 class="q">${q1}</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="按新方案"><b>按新方案</b></div></div></span></div></div></div></article>`;
  const card2 = `<article class="card" data-ack="ask-unsent-edit" data-since="${stamp(now - 60e3)}"><div class="body"><div class="top"><h2 class="q">${q2}</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="分档执行"><b>分档执行</b></div></div></span></div></div></div></article>`;
  let htmlVer = 1;
  const v1 = shell(card1 + '\n' + card2, [], now).replace(/data-gen="[^"]+"/, 'data-gen="og-v1"');
  const v2 = shell('', [], now + 15000).replace(/data-gen="[^"]+"/, 'data-gen="og-v2"');
  const savedAnswers = {};
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (u.pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (u.pathname === '/og.html') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: htmlVer === 1 ? v1 : v2 });
    if (u.pathname === '/_answers') return route.fulfill({ json: { answers: savedAnswers } });
    if (u.pathname === '/_answer') {
      const data = JSON.parse(route.request().postData() || '{}');
      if (data.id === 'ask-keep-ok') {
        if (data.intent === 'send' || data.sub) {
          savedAnswers[data.id] = { choice: data.choice || '', note: data.note || '', ts: data.ts, sub: data.sub || data.ts, keep: data.keep };
        }
        return route.fulfill({ json: { ok: true, answers: savedAnswers } });
      }
      return route.fulfill({ status: 500, json: { ok: false } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('https://orphanguard1215.test/og.html');
  // 预置一条 30 天前草稿（验证不按 14 天删）
  await page.evaluate(({ qOld, oldTs }) => {
    localStorage.setItem('status-board-ans-draft:og.html', JSON.stringify({
      'ask-old-30d': { note: '30天前未送出的长文仍应保留', choice: '先留着', q: qOld, t: oldTs }
    }));
  }, { qOld, oldTs: now - 30 * 864e5 });
  await page.reload();
  await page.locator('article.card[data-ack="ask-keep-ok"]').waitFor({ state: 'visible' });

  // 1) 卡1 填字点「立即发送」收到 200 OK（正式 sub 落库）
  const c1 = page.locator('article.card[data-ack="ask-keep-ok"]');
  await c1.locator('.ans-note').fill('先查日志再切，已确认无误');
  await c1.locator('.ans-save').click();
  await page.waitForFunction(() => /已发送.*未接手/.test(document.querySelector('article.card[data-ack="ask-keep-ok"] .ans-foot-status')?.textContent || ''));

  // 2) 卡2 填一段未送出的长文（不点发送，处于本地未确认态）
  const unsentLong = '这是真正尚未送达服务端的长文回复：第一条请先核对 某店甲 店昨日对账差异，第二条确认回滚窗口不少于 24 小时，第三条不要自动触发全量发送。';
  const c2 = page.locator('article.card[data-ack="ask-unsent-edit"]');
  await c2.locator('.ans-note').fill(unsentLong);

  // 3) 服务端收走两张卡并触发原位同步
  delete savedAnswers['ask-keep-ok'];
  htmlVer = 2;
  await page.evaluate(() => {
    if (typeof window.__reloadIfChanged === 'function') window.__reloadIfChanged(0, 'hint-only');
    else document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForFunction(() => document.querySelectorAll('article.card[data-ack="ask-keep-ok"]').length === 0, { timeout: 8000 });

  const res = await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('status-board-ans-draft:og.html') || '{}');
    const yellowBox = document.querySelector('.ans-orphans');
    const box = document.querySelector('[data-offboard-drafts]');
    const head = box?.querySelector('.ans-orphan-h')?.textContent || '';
    const qs = Array.from(box?.querySelectorAll('.ans-orphan-q') || []).map(el => el.textContent || '');
    const vals = Array.from(box?.querySelectorAll('.ans-note') || []).map(el => el.value || '');
    const btns = Array.from(box?.querySelectorAll('button') || []).map(el => el.textContent || '');
    const allBtnText = Array.from(document.querySelectorAll('button')).map(el => el.textContent || '');
    return { keys: Object.keys(raw).sort(), hasYellow: !!yellowBox, head, qs, vals, btns, allBtnText };
  });
  assert.equal(res.keys.includes('ask-keep-ok'), false, '点过立即发送且无本地新编辑的卡收卡后零误报，不写回 localStorage');
  assert.equal(res.keys.includes('ask-unsent-edit'), true, '未送达长文必须保留在 localStorage');
  assert.equal(res.keys.includes('ask-old-30d'), true, '超过14天的旧草稿不得被自动删除');
  assert.equal(res.hasYellow, false, '彻底取消 .ans-orphans 大黄框');
  assert.match(res.head, /已收起问题的草稿/);
  assert.doesNotMatch(res.head, /还没交出去|复制下来|丢掉/);
  assert.ok(res.btns.length >= 2 && res.btns.every(t => t === '保存并发送'), '每条未发草稿仅提供原题下的「保存并发送」按钮');
  assert.equal(res.allBtnText.some(t => /补交全部|补交这条/.test(t)), false, '绝无补交全部或补交这条按钮');
  assert.ok(res.qs.some(t => t.includes(q2)), '未送长文的原问题全文原样保留');
  assert.ok(res.qs.some(t => t.includes(qOld)), '30天前草稿的原问题全文原样保留');
  assert.ok(res.vals.some(v => v.includes(unsentLong)), '未送长文正文完整可查且可继续编辑');
  assert.ok(res.vals.some(v => v.includes('30天前未送出的长文仍应保留')), '30天前草稿正文完整可查');
  assert.deepEqual(errors, []);
});


test('other31 1214 普通卡未选直接输入自动选「其他(我自己写)」：IME/粘贴/空白不选/清空复原/已选不抢/续写刷新撤回失败重试/验收与放弃卡语义保留', { timeout: 60000 }, async (t) => {
  let playwright;
  try { playwright = require('playwright'); } catch { t.skip('安装 Playwright 后运行浏览器用例'); return; }
  const http = require('node:http');
  const kitJs = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');
  const kitCss = fs.readFileSync(path.join(__dirname, 'kit.css'), 'utf8');

  const cardsHtml = [
    `<article class="card" data-ack="ask-ao1" data-since="2026-12-15T00:01:00+08:00"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">要你拍</span></div><h2 class="q">普通决策卡1：直接输入自动选其他</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="方案A"><b>方案A</b></div><div class="opt" data-val="方案B"><b>方案B</b></div></div></span></div></div></div></article>`,
    `<article class="card" data-ack="ask-ao2" data-since="2026-12-15T00:02:00+08:00"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">要你拍</span></div><h2 class="q">普通决策卡2：手点其他与已选不抢</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="同意"><b>同意</b></div><div class="opt" data-val="再改"><b>再改</b></div></div></span></div></div></div></article>`,
    `<article class="card" data-ack="ask-ao-send" data-ask-to="运营同事" data-since="2026-12-15T00:03:00+08:00"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">发消息</span></div><h2 class="q">对外发消息卡：绝不自动批准发出去</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="发出去"><b>发出去</b></div><div class="opt" data-val="再改"><b>再改</b></div></div></span></div></div></div></article>`,
    `<article class="card" data-ack="ask-ao-acc" data-accept="1" data-done-state="done" data-since="2026-12-15T00:04:00+08:00"><div class="stripe s-ok"></div><div class="body"><div class="top"><div class="chips"><span class="chip">验收</span></div><h2 class="q">验收卡：直接输入仍记成不通过</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="通过"><b>通过</b></div><div class="opt" data-val="不通过"><b>不通过</b></div></div></span></div></div></div></article>`,
    `<article class="card" data-ack="ask-ao-drop" data-accept="1" data-drop="1" data-done-state="done" data-since="2026-12-15T00:05:00+08:00"><div class="stripe s-warn"></div><div class="body"><div class="top"><div class="chips"><span class="chip">建议不做</span></div><h2 class="q">放弃卡：直接输入仍记成接着做</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick" data-val="同意不做"><b>同意不做</b></div><div class="opt" data-val="接着做"><b>接着做</b></div></div></span></div></div></div></article>`,
  ].join('\n');

  let gen = '1797260000';
  const makePage = () => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>自动选其他测试</title>
<style>${kitCss}</style></head><body><div class="wrap">
<header class="head"><div class="eyebrow">状态板线 · 第 v1 棒</div><h1>自动选其他测试</h1><div id="freshness" data-gen="${gen}"><span id="age"></span></div></header>
<div class="northstar"><b>目标</b> 自动选其他回归</div>
<div class="zone" id="zone-要你的"><h2>要你的</h2><span class="n">5 件</span></div>
${cardsHtml}
<div class="zone" id="zone-你交代的"><h2>你交代的</h2><span class="n">0 件</span></div>
</div><script data-board-kit="ao1">${kitJs}</script></body></html>`;

  const answersStore = {};
  const postLog = [];
  let failNextPost = false;
  const srv = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/board.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(makePage());
      return;
    }
    if (u === '/_answers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers: answersStore }));
      return;
    }
    if (u === '/_answer' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const j = JSON.parse(body || '{}');
        postLog.push(j);
        if (failNextPost) {
          failNextPost = false;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        if (Array.isArray(j.submit)) {
          const now = new Date().toISOString();
          for (const id of j.submit) {
            if (answersStore[id]) answersStore[id].sub = now;
          }
        } else if (j.clear && j.id) {
          delete answersStore[j.id];
        } else if (j.id) {
          const cur = answersStore[j.id] || {};
          answersStore[j.id] = {
            ...cur,
            q: j.q || cur.q || '',
            choice: j.choice ?? '',
            note: j.note ?? '',
            ts: j.ts || new Date().toISOString(),
            ...(j.sub ? { sub: j.sub } : {}),
            ...(j.keep ? { keep: j.keep } : {}),
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, answers: answersStore }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(`http://127.0.0.1:${port}/board.html`);
  await page.waitForSelector('article.card[data-ack="ask-ao1"] textarea.ans-note');

  const c1 = page.locator('article.card[data-ack="ask-ao1"]');
  const n1 = c1.locator('textarea.ans-note');
  const other1 = c1.locator('.opt.ans-other');
  const save1 = c1.locator('button.ans-save');

  // 1) 空白不选
  await n1.fill('   \n\t  ');
  assert.equal(await other1.getAttribute('aria-checked'), 'false', '纯空白绝不选中其他');
  assert.equal(await other1.evaluate(el => el.classList.contains('ans-on')), false);

  // 2) 非空输入（直接输入）立即选中「其他(我自己写)」
  await n1.fill('直接写我的处理方式');
  assert.equal(await other1.getAttribute('aria-checked'), 'true');
  assert.equal(await other1.evaluate(el => el.classList.contains('ans-on')), true);
  assert.equal(await c1.locator('textarea').count(), 1, '仍保持单框');

  // 3) 清空自动选项复原
  await n1.fill('');
  assert.equal(await other1.getAttribute('aria-checked'), 'false', '清空自动选项必须复原');
  assert.equal(await other1.evaluate(el => el.classList.contains('ans-on')), false);

  // 4) 中文输入法 compositionend 与粘贴立即选中「其他」
  await n1.evaluate(el => {
    el.value = '中文输入法上屏内容';
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文输入法上屏内容' }));
  });
  assert.equal(await other1.getAttribute('aria-checked'), 'true', 'IME compositionend 立即选中其他');
  await n1.fill('');
  assert.equal(await other1.getAttribute('aria-checked'), 'false', 'IME 清空复原');
  await n1.evaluate(el => {
    el.value = '粘贴进来的说明';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await other1.getAttribute('aria-checked'), 'true', '粘贴触发 input 立即选中其他');

  // 5) 失败重试不丢：强制首次 POST 失败，点立即发送重试成功
  failNextPost = true;
  await save1.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao1"] .ans-hint')?.classList.contains('ans-fail'));
  assert.equal(await n1.inputValue(), '粘贴进来的说明', '保存失败后文字不丢');
  assert.equal(await other1.getAttribute('aria-checked'), 'true', '保存失败后其他高亮不丢');

  await save1.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao1"] .ans-foot-status')?.textContent?.includes('已发送'));
  assert.equal(answersStore['ask-ao1'].choice, '', '与手点其他提交语义一致：choice 为空串');
  assert.equal(answersStore['ask-ao1'].note, '粘贴进来的说明');

  // 6) 续写修改 + 交给这条线 + 整页刷新不丢 + 撤回
  await n1.fill('粘贴进来的说明\n续写第二段');
  await save1.click();
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao1"] .ans-foot-status')?.textContent?.includes('已发送'));
  assert.ok(answersStore['ask-ao1'].sub);
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao1"]')?.classList.contains('ans-done'));
  assert.equal(answersStore['ask-ao1'].choice, '');
  for (let tries=0; tries<100 && answersStore['ask-ao1']?.note !== '粘贴进来的说明\n续写第二段'; ++tries) await page.waitForTimeout(30);
  assert.equal(answersStore['ask-ao1'].note, '粘贴进来的说明\n续写第二段');
  assert.ok(answersStore['ask-ao1'].sub, '交给这条线带 sub');

  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao1"]')?.classList.contains('ans-done'));
  assert.equal(await other1.getAttribute('aria-checked'), 'true', '刷新后其他高亮保留');
  assert.equal(await n1.inputValue(), '粘贴进来的说明\n续写第二段', '刷新后正文保留');

  await c1.locator('button.ans-undo:not([data-ans-action])').click();
  await page.waitForFunction(() => !document.querySelector('article.card[data-ack="ask-ao1"]')?.classList.contains('ans-done'));
  assert.equal(answersStore['ask-ao1'], undefined, '撤回清空服务端记录');

  // 7) 手点其他后清空不取消；明确已选不抢
  const c2 = page.locator('article.card[data-ack="ask-ao2"]');
  const n2 = c2.locator('textarea.ans-note');
  const other2 = c2.locator('.opt.ans-other');
  const optAgree = c2.locator('.opt.ans-opt', { hasText: '同意' });
  await other2.click();
  assert.equal(await other2.getAttribute('aria-checked'), 'true');
  await n2.fill('手点其他后写字');
  await n2.fill('');
  assert.equal(await other2.getAttribute('aria-checked'), 'true', '手点其他后清空不取消');

  await optAgree.click();
  await n2.fill('同意并补充一点细节');
  assert.equal(await optAgree.getAttribute('aria-checked'), 'true', '明确已选不抢');
  assert.equal(await other2.getAttribute('aria-checked'), 'false');

  // 8) 发消息卡直接输入「发吧」只选其他、不自动批准发出去，且触发防误发提醒
  const cSend = page.locator('article.card[data-ack="ask-ao-send"]');
  await cSend.locator('textarea.ans-note').fill('发吧');
  assert.equal(await cSend.locator('.opt.ans-other').getAttribute('aria-checked'), 'true');
  assert.equal(await cSend.locator('.opt.ans-opt', { hasText: '发出去' }).getAttribute('aria-checked'), 'false');
  await cSend.locator('textarea.ans-note').press('Tab');
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-ao-send"] .ans-hint')?.textContent?.includes('选的是「其他」'));
  assert.equal(answersStore['ask-ao-send'].choice, '', '发消息卡绝不自动选成发出去');
  assert.equal(answersStore['ask-ao-send'].sub, undefined, '普通卡绝不自动发送提交');

  // 9) 验收卡与放弃卡的输入不自动决定选项
  const cAcc = page.locator('article.card[data-ack="ask-ao-acc"]');
  await cAcc.locator('textarea.ans-note').fill('样式还要再调');
  assert.notEqual(await cAcc.locator('.opt.ans-opt', { hasText: '不通过' }).getAttribute('aria-checked'), 'true');
  assert.equal(await cAcc.locator('.opt.ans-other').getAttribute('aria-checked'), 'false');

  const cDrop = page.locator('article.card[data-ack="ask-ao-drop"]');
  await cDrop.locator('textarea.ans-note').fill('这个不能停，继续做');
  assert.notEqual(await cDrop.locator('.opt.ans-opt', { hasText: '接着做' }).getAttribute('aria-checked'), 'true');
  assert.equal(await cDrop.locator('.opt.ans-other').getAttribute('aria-checked'), 'false');

  assert.deepEqual(errors, []);
});

test('orphan31 版本精确比对单测: 选择/全文/单双换行/附件/打回项/旧签名格式', () => {
  const ctx = { Object, Array, String, JSON };
  load(ctx, ['draftParseLegacySig', 'draftNormalizeEntry', 'draftNormText', 'draftExtractAtts', 'draftNormExc', 'draftVersionsMatch']);
  const base = {
    choice: '按灰度',
    note: '第一段说明\n\n第二段带截图〔图:snap-a.png〕',
    except: [{ row: 'r2', note: '阈值需复核' }],
  };
  assert.equal(ctx.draftVersionsMatch({
    choice: '按灰度',
    note: '第一段说明\r\n\r\n第二段带截图〔图:snap-a.png〕',
    except: [{ row: 'r2', note: '阈值需复核' }],
  }, base, false), true);
  assert.equal(ctx.draftVersionsMatch({ ...base, choice: '全量切' }, base, false), false, '选项不同必须判异');
  assert.equal(ctx.draftVersionsMatch({ ...base, note: '第一段说明\n第二段带截图〔图:snap-a.png〕' }, base, false), false, '单双换行不同必须判异');
  assert.equal(ctx.draftVersionsMatch({ ...base, note: '第一段说明\n\n第二段带截图〔图:snap-b.png〕' }, base, false), false, '附件不同必须判异');
  assert.equal(ctx.draftVersionsMatch({ ...base, except: [{ row: 'r2', note: '改为不打回' }] }, base, false), false, '小修打回项不同必须判异');

  const leg1 = ctx.draftNormalizeEntry({ sig: '按灰度\u0001第一段说明\n\n第二段带截图〔图:snap-a.png〕\u0002r2:阈值需复核', q: '旧签名题', t: 123 });
  assert.equal(ctx.draftVersionsMatch(leg1, base, false), true, '旧分隔符签名无损还原匹配');
  const legNoChoice = ctx.draftNormalizeEntry({ note: base.note, except: base.except, q: '无choice旧草稿', t: 123 });
  assert.equal(ctx.draftVersionsMatch(legNoChoice, base, legNoChoice.choice === undefined), true, '无 choice 字段旧草稿按正文精确核对');
});

test('orphan31 浏览器对账与恢复: 严格区分已投信箱/已接手/已办完、未知自动重查、板上异稿不静默覆盖、真未交补交失败保留与幂等', { timeout: 90000 }, async t => {
  const s = hf1205Setup(); if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const { playwright, css, stamp, shell } = s;
  const now = new Date(2026, 11, 15, 0, 20, 0).getTime();
  const mkLen = (p, n) => {
    const f = '核对节点配置与回滚窗口参数，保留完整审计记录并按分阶段阈值观察稳定性。';
    let out = p; while (out.length < n) out += f; return out.slice(0, n);
  };
  const n116 = mkLen('【示例-运维1】先切只读灰度观察，', 116);
  const n249 = mkLen('【示例-运维2】保留双写校验；\n\n核对告警回执〔图:ops2.png〕，', 249);
  const n440 = mkLen('【示例-运维3】分三步推进：\n1. 快照比对；\n2. 延迟校验；\n3. 回退开关。', 440);
  const onBoardCard = `<article class="card" data-ack="ask-live-diff" data-since="${stamp(now - 120e3)}"><div class="body"><div class="top"><h2 class="q">板上并发卡片原题？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt" data-val="方案A"><b>方案A</b></div><div class="opt" data-val="方案B"><b>方案B</b></div></div></span></div></div></div></article>`;
  const boardHtml = shell(onBoardCard, [], now);

  let serverOnline = false;
  let failRecover = true;
  const recoverPosts = [];
  const seenDigests = new Set();
  const srvAnswers = {
    'ask-live-diff': { q: '板上并发卡片原题？', choice: '方案A', note: '服务端较新并发回复', ts: new Date(now + 60e3).toISOString(), sub: new Date(now + 60e3).toISOString() }
  };

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.pathname === '/kit.js') return route.fulfill({ contentType: 'application/javascript', body: kit });
    if (u.pathname === '/kit.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (u.pathname === '/ops-demo.html') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: boardHtml });
    if (u.pathname === '/_answers') {
      return route.fulfill({ json: { answers: srvAnswers } });
    }
    if (u.pathname === '/_answer') {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.orphan_check) {
        if (!serverOnline) return route.fulfill({ status: 503, json: { ok: false } });
        const items = body.orphan_check.map(it => {
          if (it.id === 'ask-ops-1') return { id: it.id, status: 'confirmed_same', card_on_board: false, q: '灰度怎么切？', choice: it.choice, note: it.note, owner_line: '示例-运维线', progress: 'completed', picked_at: '2026-12-14T23:31:00+08:00', closed_at: '2026-12-14T23:40:00+08:00', destination: '示例-运维线 已办完 → 台账行 #r1（已完成）' };
          if (it.id === 'ask-ops-2') return { id: it.id, status: 'confirmed_same', card_on_board: false, q: '双写怎么核？', choice: it.choice, note: it.note, owner_line: '示例-运维线', progress: 'received', picked_at: '2026-12-14T23:32:00+08:00', closed_at: '', destination: '示例-运维线 已收到并接手 → 台账行 #r2（当前：做着）' };
          if (it.id === 'ask-ops-3') return { id: it.id, status: 'confirmed_same', card_on_board: false, q: '快照怎么排？', choice: it.choice, note: it.note, owner_line: '示例-运维线', progress: 'completed', picked_at: '2026-12-14T23:33:00+08:00', closed_at: '2026-12-14T23:45:00+08:00', destination: '示例-运维线 已办完 → 台账行 #r3（已完成）' };
          return { id: it.id, status: 'unsubmitted_offboard', card_on_board: false, q: it.q || '真未交原题？', context: '原负责人：示例-运维线｜原卡已撤下，服务端无已收记录', owner_line: '示例-运维线' };
        });
        return route.fulfill({ json: { ok: true, orphan_support: true, page: 'ops-demo.html', owner_line: '示例-运维线', items, server_unpicked: [] } });
      }
      if (body.intent === 'send' && body.id === 'ask-real-unsub') {
        recoverPosts.push(body);
        if (failRecover) {
          return route.fulfill({ status: 503, json: { ok: false, error: '服务暂不可用' } });
        }
        seenDigests.add(body.id);
        srvAnswers[body.id] = { q: body.q, choice: body.choice || '', note: body.note || '', ts: body.ts, sub: body.sub };
        return route.fulfill({ json: { ok: true, answers: srvAnswers } });
      }
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('https://orphan31.test/ops-demo.html');
  await page.evaluate(({ n116, n249, n440, oldTs }) => {
    localStorage.setItem('status-board-ans-draft:ops-demo.html', JSON.stringify({
      'ask-ops-1': { q: '灰度怎么切？', choice: '按灰度', note: n116, t: oldTs },
      'ask-ops-2': { q: '双写怎么核？', choice: '保留双写', note: n249, t: oldTs },
      'ask-ops-3': { q: '快照怎么排？', choice: '分三步', note: n440, t: oldTs },
      'ask-real-unsub': { q: '真未交的20天前运维问题？', choice: '先补备份', note: '这条确实没点提交且超过14天仍须保留', ctx: '标签：要你拍 · 原卡选项：先补备份｜暂缓', t: oldTs },
      'ask-live-diff': { q: '板上并发卡片原题？', choice: '方案B', note: '本地旧草稿不同内容不可被服务端较新时间直接删掉', t: oldTs },
    }));
  }, { n116, n249, n440, oldTs: now - 20 * 864e5 });
  await page.reload();
  await page.locator('article.card[data-ack="ask-live-diff"]').waitFor({ state: 'visible' });

  // 1) 服务暂不可用(503) -> 中性容器明示待核对自动重查，绝无大黄框/补交全部，不误删任何草稿；板上并发卡保留服务端文本并出 .ans-draft-diff 提示条
  const pendingState = await page.evaluate(() => ({
    hasYellow: !!document.querySelector('.ans-orphans'),
    pendingAttr: document.querySelector('[data-offboard-drafts]')?.getAttribute('data-offboard-pending') || '',
    liveNote: document.querySelector('article.card[data-ack="ask-live-diff"] .ans-note')?.value || '',
    diffBar: document.querySelector('article.card[data-ack="ask-live-diff"] .ans-draft-diff')?.textContent || '',
  }));
  assert.equal(pendingState.hasYellow, false, '彻底取消 .ans-orphans 大黄框');
  assert.equal(pendingState.pendingAttr, '1', '503 未知状态明示待核对');
  assert.equal(pendingState.liveNote, '服务端较新并发回复', '不静默覆盖服务端已有不同答复');
  assert.match(pendingState.diffBar, /本地另存有一份不同版本的草稿/);

  // 2) 服务恢复在线并触发 visibility/online 自动重查 -> 3 条已确认相同移入单行折叠 .ans-settled-fold，仅剩 1 条真未交留在原题下可编辑区
  serverOnline = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !!document.querySelector('.ans-settled-fold') && document.querySelectorAll('[data-offboard-drafts] .ans-orphan').length === 1);

  const afterCheck = await page.evaluate(() => ({
    settledOpen: document.querySelector('.ans-settled-fold')?.open,
    settledSum: document.querySelector('.ans-settled-sum')?.textContent || '',
    badges: Array.from(document.querySelectorAll('.ans-settled-badge')).map(e => e.textContent),
    preTexts: Array.from(document.querySelectorAll('.ans-settled-ans-pre')).map(e => e.textContent),
    hasYellow: !!document.querySelector('.ans-orphans'),
    orphanText: document.querySelector('[data-offboard-drafts]')?.textContent || '',
    optTexts: Array.from(document.querySelectorAll('[data-offboard-drafts] .opt')).map(e => e.textContent),
    btnTexts: Array.from(document.querySelectorAll('[data-offboard-drafts] button')).map(e => e.textContent),
    allBtnTexts: Array.from(document.querySelectorAll('button')).map(e => e.textContent || ''),
    draftKeys: Object.keys(JSON.parse(localStorage.getItem('status-board-ans-draft:ops-demo.html') || '{}')).sort(),
  }));
  assert.equal(afterCheck.settledOpen, false, '已确认相同默认单行折叠不占首屏');
  assert.match(afterCheck.settledSum, /已办完 2 条.*已接手 1 条/);
  assert.ok(afterCheck.badges.includes('已办完') && afterCheck.badges.includes('已接手·处理中'));
  assert.ok(afterCheck.preTexts.some(t => t.includes(n440)), '440 字长文完整保留不折丢');
  assert.equal(afterCheck.hasYellow, false, '绝无大黄框');
  assert.deepEqual(afterCheck.btnTexts, ['保存并发送'], '原题下仅提供「保存并发送」');
  assert.equal(afterCheck.allBtnTexts.some(t => /补交全部|补交这条/.test(t)), false, '绝无补交全部或补交这条');
  assert.deepEqual(afterCheck.optTexts, ['先补备份', '暂缓'], '原题选项完整恢复可切换');
  assert.match(afterCheck.orphanText, /真未交的20天前运维问题/);
  assert.doesNotMatch(afterCheck.orphanText, /超过 14 天/, '去掉过期提示');
  assert.deepEqual(afterCheck.draftKeys, ['ask-live-diff', 'ask-real-unsub']);

  // 2b) 原题下直接切换选项并继续编辑文字，绝不自动发送，本地实时落盘
  await page.locator('details[data-offboard-drafts] > summary').waitFor();
  assert.equal(await page.locator('[data-offboard-drafts] textarea').first().isVisible(),false);
  await page.locator('details[data-offboard-drafts] > summary').click();
  await page.locator('[data-offboard-drafts] .opt', { hasText: '暂缓' }).click();
  await page.locator('[data-offboard-drafts] .ans-note').fill('这条确实没点提交且超过14天仍须保留（原题下续写补充）');
  assert.equal(recoverPosts.length, 0, '原题下切换选项与编辑文字绝不自动发送');

  // 3) 显式点击「立即发送」但模拟 503 失败 -> localStorage 必须保留 ask-real-unsub
  await page.locator('[data-offboard-drafts] [data-offboard-send="1"]').click();
  await page.waitForFunction(() => document.querySelector('[data-offboard-drafts] .ans-hint.ans-fail')?.textContent.includes('本地草稿已保留'));
  const keysAfterFail = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('status-board-ans-draft:ops-demo.html') || '{}')).sort());
  assert.ok(keysAfterFail.includes('ask-real-unsub'), '发送失败后本地草稿必须保留至确认');

  // 4) 故障恢复后再次点击「立即发送」 -> 走标准 POST /_answer (intent=send, sub=ts)，带原题选项+续写文字一起交，成功后清除草稿并隐藏容器
  failRecover = false;
  await page.locator('[data-offboard-drafts] [data-offboard-send="1"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-offboard-drafts]'));
  const finalCheck = await page.evaluate(() => ({
    draftKeys: Object.keys(JSON.parse(localStorage.getItem('status-board-ans-draft:ops-demo.html') || '{}')).sort(),
    settledSum: document.querySelector('.ans-settled-sum')?.textContent || '',
  }));
  assert.deepEqual(finalCheck.draftKeys, ['ask-live-diff']);
  assert.match(finalCheck.settledSum, /已核对 4 条/);
  assert.equal(recoverPosts.length, 2);
  assert.equal(recoverPosts[1].intent, 'send');
  assert.equal(recoverPosts[1].sub, recoverPosts[1].ts);
  assert.equal(recoverPosts[1].choice, '暂缓', '原题选项随文字一起交');
  assert.equal(recoverPosts[1].note, '这条确实没点提交且超过14天仍须保留（原题下续写补充）');
  assert.deepEqual(errors, []);
});

// ── stage-send31ui: 草稿 / 入批 / 立即发送 / 右下角只发入批 验收单测（零跳过 mock DOM + 假时钟）──
function makeSend31Harness(opts = {}) {
  const page = opts.page || 'send31-board.html';
  const lsMap = new Map(Object.entries(opts.initialLs || {}));
  const ssMap = new Map();
  const timers = new Map();
  let nextTid = 1;
  let fakeNow = Date.parse('2026-12-14T10:00:00+08:00');
  const requests = [];

  function mkEl(tag, text) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      type: '', name: '', value: '', placeholder: '', title: '', href: '', target: '', rel: '',
      rows: 2, maxLength: 8000, hidden: false, disabled: false, tabIndex: 0,
      style: {}, children: [], parentNode: null,
      _text: text != null ? String(text) : '',
      get textContent() {
        if (this.children.length && !this._text) return this.children.map(c => c.textContent || '').join('');
        return this._text;
      },
      set textContent(v) { this._text = v == null ? '' : String(v); this.children = []; },
      get className() { return Array.from(classes).join(' '); },
      set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); },
      classList: {
        add(...ns) { ns.forEach(n => classes.add(n)); },
        remove(...ns) { ns.forEach(n => classes.delete(n)); },
        toggle(n, f) { const on = f === undefined ? !classes.has(n) : !!f; if (on) classes.add(n); else classes.delete(n); return on; },
        contains(n) { return classes.has(n); }
      },
      get firstChild() { return this.children[0] || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.children.indexOf(this);
        return i >= 0 ? (this.parentNode.children[i + 1] || null) : null;
      },
      get previousElementSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.children.indexOf(this);
        return i > 0 ? this.parentNode.children[i - 1] : null;
      },
      appendChild(ch) {
        if (ch.parentNode) ch.parentNode.removeChild(ch);
        ch.parentNode = this;
        this.children.push(ch);
        return ch;
      },
      insertBefore(ch, ref) {
        if (ch.parentNode) ch.parentNode.removeChild(ch);
        ch.parentNode = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, ch);
        else this.children.push(ch);
        return ch;
      },
      removeChild(ch) {
        const i = this.children.indexOf(ch);
        if (i >= 0) this.children.splice(i, 1);
        ch.parentNode = null;
        return ch;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      dispatchEvent(evObj) {
        const ev = typeof evObj === 'string' ? { type: evObj } : evObj;
        ev.preventDefault = ev.preventDefault || (() => {});
        ev.stopPropagation = ev.stopPropagation || (() => {});
        for (const fn of (listeners.get(ev.type) || [])) fn.call(this, ev);
      },
      click() { this.dispatchEvent({ type: 'click' }); },
      focus() { doc.activeElement = this; this.dispatchEvent({ type: 'focus' }); },
      blur() { if (doc.activeElement === this) doc.activeElement = null; this.dispatchEvent({ type: 'blur' }); },
      matches(sel) {
        const s = sel.replace(/^:scope\s*>\s*/, '').trim();
        if (s.startsWith('.')) {
          const mAttr = s.match(/^\.([\w-]+)\[([^=\]]+)(?:="([^"]*)")?\]$/);
          if (mAttr) return classes.has(mAttr[1]) && (mAttr[3] === undefined ? attrs.has(mAttr[2]) : attrs.get(mAttr[2]) === mAttr[3]);
          return classes.has(s.slice(1));
        }
        const mTagCls = s.match(/^([a-z0-9]+)\.([\w-]+)$/i);
        if (mTagCls) return this.tagName === mTagCls[1].toUpperCase() && classes.has(mTagCls[2]);
        const mAttr = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (mAttr) return mAttr[2] === undefined ? attrs.has(mAttr[1]) : attrs.get(mAttr[1]) === mAttr[2];
        if (s.includes('>')) return false;
        return this.tagName === s.toUpperCase();
      },
      querySelectorAll(sel) {
        const out = [];
        if (sel.startsWith(':scope >')) {
          for (const c of this.children) if (c.matches(sel)) out.push(c);
          return out;
        }
        (function walk(n) {
          for (const c of n.children) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        })(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    };
    return el;
  }

  const doc = {
    activeElement: null,
    body: mkEl('body'),
    createElement: (tag) => mkEl(tag),
    querySelector: (sel) => doc.body.querySelector(sel),
    querySelectorAll: (sel) => doc.body.querySelectorAll(sel),
    addEventListener() {}
  };
  const ls = {
    getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: k => lsMap.delete(k)
  };
  const ss = {
    getItem: k => (ssMap.has(k) ? ssMap.get(k) : null),
    setItem: (k, v) => ssMap.set(k, String(v)),
    removeItem: k => ssMap.delete(k)
  };

  function setTimer(fn, ms) {
    const id = nextTid++;
    timers.set(id, { fn, at: fakeNow + (Number(ms) || 0) });
    return id;
  }
  function clearTimer(id) { timers.delete(id); }
  async function advance(ms) {
    fakeNow += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      const due = Array.from(timers.entries()).filter(([, t]) => t.at <= fakeNow).sort((a, b) => a[1].at - b[1].at);
      if (due.length) {
        const [id, t] = due[0];
        timers.delete(id);
        progressed = true;
        t.fn();
        await flush();
      }
    }
    await flush();
  }

  const serverAnswers = structuredClone(opts.serverAnswers || {});
  const serverDrafts = structuredClone(opts.serverDrafts || {});
  let customFetch = opts.fetch || null;

  const fab = mkEl('button');
  fab.hidden = true;
  fab.busy = false;
  doc.body.appendChild(fab);

  const ctx = load({
    window: { localStorage: ls, sessionStorage: ss, location: { href: 'http://127.0.0.1/' + page }, addEventListener() {} },
    localStorage: ls, sessionStorage: ss, document: doc, location: { href: 'http://127.0.0.1/' + page },
    Date: Object.assign(function (...a) { return a.length ? new Date(...a) : new Date(fakeNow); }, { now: () => fakeNow, parse: Date.parse }),
    setTimeout: setTimer, clearTimeout: clearTimer,
    HTTP: true, ANS_CHAIN: Promise.resolve(), ANS_PAGE: page, ANS_FAB: fab,
    ANS_CARDS: [], ANS_OWN: {}, ANS_P: {}, PROJ_IDS: {}, ANS: {},
    ANS_DRAFTS_OWN: {}, ANS_DRAFTS_P: {}, ANS_DRAFTS: {}, ANS_LAST_RESP: {},
    ANS_LINK: {}, ANS_PROP: {}, ANS_PROP_PEND: {}, ANS_BASE_TS: {}, ANS_WRITE_EPOCH: {}, ANS_FAIL: '草稿没存上',
    ANS_JUST: null, ANS_SUB_CHOICE_MS: Infinity, ANS_SUB_NOTE_MS: Infinity,
    DRAFT_KEY: 'status-board-ans-draft:', DRAFT_WATCH_PREFIX: 'status-board-ans-watch:', DRAFT_SETTLED_PREFIX: 'status-board-ans-settled:',
    DRAFT_LEFT: {}, DRAFT_ORPHANS: {},
    cardAgeMark() {}, ansDockWire() {}, ansPropFetch() {}, ansOrder() {}, ansTocNote() {}, ansCheckDirty() {}, ansOrphans() {}, orphanRunCheck() {}, smallPaint() {}, paintSettledDrafts() {}, paintOnBoardDraftDiff() {},
    ansTouch() {}, ansPropPend: () => 0, projSubmitPages: () => [],
    ansWhen: () => '10:00', ansEl: (tag, txt) => mkEl(tag, txt),
    ansFlat: s => String(s || '').replace(/\s+/g, ' ').trim(),
    ansAcceptChoice: rec => (rec && rec.pick) || '',
    ansAcceptLabel: (rec, v) => (rec && rec.lab && rec.lab[v]) || v || '',
    ansIsAccept: rec => !!(rec && rec.cd && rec.cd.getAttribute('data-accept') === '1'),
    ansAutoOtherOn: rec => !!(rec && rec.other && !rec.small && !(rec.cd && rec.cd.getAttribute('data-accept') === '1')),
    ansRefresh() { ctx.ANS_CARDS.forEach(r => ctx.ansPaintCard(r, false)); ctx.ansFab(); },
    async fetch(url, reqOpts) {
      const body = reqOpts && reqOpts.body ? JSON.parse(reqOpts.body) : null;
      requests.push({ url, method: (reqOpts && reqOpts.method) || 'GET', body });
      if (customFetch) {
        const res = await customFetch(url, reqOpts, body, { serverAnswers, serverDrafts });
        if (res !== undefined) return res;
      }
      if (url === '/_answer' && body) {
        const pg = body.page || page;
        if (!serverAnswers[pg]) serverAnswers[pg] = {};
        if (!serverDrafts[pg]) serverDrafts[pg] = {};
        if (body.intent === 'send') {
          serverAnswers[pg][body.id] = { choice: body.choice || '', note: body.note || '', except: body.except || [], ts: body.ts, sub: body.sub };
          delete serverDrafts[pg][body.id];
        } else if (body.intent === 'queue' || body.intent === 'draft') {
          serverDrafts[pg][body.id] = { choice: body.choice || '', note: body.note || '', except: body.except || [], ts: body.ts, base_ts: body.base_ts || '', queued: body.intent === 'queue' };
        } else if (body.intent === 'discard') {
          delete serverDrafts[pg][body.id];
        }
        return { ok: true, status: 200, json: async () => ({ answers: structuredClone(serverAnswers[pg]), drafts: structuredClone(serverDrafts[pg]) }) };
      }
      return { ok: true, status: 200, json: async () => ({ answers: structuredClone(serverAnswers[page] || {}), drafts: structuredClone(serverDrafts[page] || {}) }) };
    }
  }, [
    'ansPost', 'ansSubbed', 'ansCounted', 'ansSig', 'ansEff', 'ansNow', 'ansAdopt', 'ansAdoptDrafts',
    'ansBumpWriteEpoch', 'ansApplyRemoteMap', 'ansHint', 'ansSubmitState',
    'ansCurSig', 'ansHasContent', 'ansIsExactSent', 'ansIsQueuedReady', 'ansPaintButtons',
    'ansStampMs', 'ansBaseSync', 'ansIsRemoteConflict', 'ansConflictMsg', 'ansMarkConflict', 'ansPaintOpts', 'ansMountInFlow', 'ansPaintConflict', 'ansPaintCard', 'ansUnsub', 'ansFab', 'ansSubmitAll',
    'ansTypeTick', 'ansSyncAutoOther', 'ansPick', 'ansWireOpt', 'ansSave', 'ansDiscardDraft', 'ansUndo',
    'draftPageId', 'draftKey', 'draftWatchKey', 'draftSettledKey', 'draftReadJsonMap', 'draftWriteJsonMap', 'draftParseLegacySig',
    'draftNormalizeEntry', 'draftNormText', 'draftExtractAtts', 'draftNormExc', 'draftCardContext',
    'draftAll', 'draftPut', 'draftSet', 'draftDrop', 'draftMarkSaved',
    'draftVersionsMatch', 'draftWatchDrop', 'draftSettledUpsert', 'ansDraftRestore',
    'smallExcept', 'smallSig', 'smallWire', 'ansBuild', 'orphanEnsureState', 'orphanCollectOffboard', 'draftExtractOpts', 'offboardSrvAnswer', 'offboardIsConfirmedSame', 'offboardSendDraft', 'orphanRenderAll'
  ]);

  function addCard({ id, title, accept = false, small = false, options = [] }) {
    const cd = mkEl('article');
    cd.setAttribute('data-ack', id);
    if (accept) cd.setAttribute('data-accept', '1');
    if (small) cd.setAttribute('data-small', '1');
    const h2 = mkEl('h2', title || id);
    h2.classList.add('q');
    cd.appendChild(h2);
    if (options.length) {
      const optsEl = mkEl('div');
      optsEl.classList.add('opts');
      for (const o of options) {
        const opt = mkEl('div');
        opt.classList.add('opt');
        const b = mkEl('b', o);
        opt.appendChild(b);
        optsEl.appendChild(opt);
      }
      cd.appendChild(optsEl);
    }
    if (small) {
      const row = mkEl('div');
      row.classList.add('accept-small-i');
      row.setAttribute('data-row', 'row-1');
      cd.appendChild(row);
    }
    doc.body.appendChild(cd);
    const rec = ctx.ansBuild(cd);
    ctx.ANS_CARDS.push(rec);
    return rec;
  }

  return { ctx, doc, fab, lsMap, requests, serverAnswers, serverDrafts, advance, addCard, setFetch: fn => { customFetch = fn; }, page };
}

test('stage-send31ui: 真输入+Tab+等5秒绝不发、验收卡不默认不通过、选选项也不发、普通卡自动选其他且单框保留已发原文与未发新稿', async () => {
  const h = makeSend31Harness();
  const acc = h.addCard({ id: 'ask-acc', title: '验收卡', accept: true, options: ['通过', '不通过'] });
  const norm = h.addCard({ id: 'ask-norm', title: '普通卡', options: ['方案A', '方案B'] });
  const sm = h.addCard({ id: 'ask-small', title: '小修卡', accept: true, small: true, options: ['都通过'] });

  // 1) 验收卡：真输入 -> Tab(blur) -> 等 5 秒，绝不发送且不默认「不通过」
  acc.note.focus();
  acc.note.value = '这里细节还需要核对一下';
  acc.note.dispatchEvent({ type: 'input' });
  acc.note.blur();
  await h.advance(5000);
  const accReqs = h.requests.filter(r => r.body && r.body.id === 'ask-acc');
  assert.ok(accReqs.length >= 1, '应自动存草稿');
  assert.ok(accReqs.every(r => r.body.intent === 'draft' && !r.body.sub), '输入/失焦/5秒超时绝不能发送或带 sub');
  assert.notEqual(acc.pick, '不通过', '验收卡写字绝不能默认不通过');
  assert.ok(accReqs.every(r => r.body.choice !== '不通过'), '验收卡草稿 payload 绝不能默认不通过');

  // 2) 验收卡：点选项「通过」也只存草稿，不发送
  acc.opts[0].el.click();
  await h.advance(5000);
  const accAfterPick = h.requests.filter(r => r.body && r.body.id === 'ask-acc');
  assert.equal(acc.pick, '通过');
  assert.ok(accAfterPick.every(r => r.body.intent === 'draft' && !r.body.sub), '点选项绝不能自动发送');
  assert.equal(h.serverAnswers[h.page]?.['ask-acc'], undefined, '正式 answers 不应写入');

  // 3) 普通卡：打字保留自动选「其他(我自己写)」，单框不追加新框，Tab+5秒绝不发
  norm.note.focus();
  norm.note.value = '我自己写一个方案';
  norm.note.dispatchEvent({ type: 'input' });
  assert.equal(norm.autoOther, true, '普通卡打字应保留自动选其他');
  assert.equal(norm.pick, '', '自动选其他时 pick 为空串');
  assert.equal(norm.cd.querySelectorAll('.ans-note').length, 1, '单框，不得追加第二个输入框');
  norm.note.blur();
  await h.advance(5000);
  const normReqs = h.requests.filter(r => r.body && r.body.id === 'ask-norm');
  assert.ok(normReqs.length >= 1);
  assert.ok(normReqs.every(r => r.body.intent === 'draft' && !r.body.sub));

  // 4) 普通卡已有正式已发记录时，单框同时保留已发原文展示与未发新稿输入
  h.ctx.ANS['ask-norm'] = { choice: '方案A', note: '已发原文', ts: '2026-12-14T09:50:00+08:00', sub: '2026-12-14T09:50:00+08:00' };
  norm.note.value = '未发新稿补充';
  norm.note.dispatchEvent({ type: 'input' });
  h.ctx.ansPaintCard(norm, true);
  assert.equal(norm.cd.querySelectorAll('.ans-note').length, 1, '已有正式答复时仍为单框');
  assert.equal(norm.note.value, '未发新稿补充', '单框保留未发新稿');
  assert.match(norm.mark.textContent, /已发送.*未接手/, '卡头标明已发送且未接手');
  assert.match(norm.mark.title, /方案A/, '卡头悬浮全文保留已发原文');

  // 5) 小修卡：打回写字 + 失焦 + 5 秒，只存草稿绝不发
  sm.smallUi[0].btn.click();
  sm.smallUi[0].ta.value = '边框偏了';
  sm.smallUi[0].ta.dispatchEvent({ type: 'input' });
  sm.smallUi[0].ta.blur();
  await h.advance(5000);
  const smReqs = h.requests.filter(r => r.body && r.body.id === 'ask-small');
  assert.ok(smReqs.length >= 1);
  assert.ok(smReqs.every(r => r.body.intent === 'draft' && !r.body.sub));
});

test('stage-send31ui: 无新入批按钮、旧队列刷新恢复与改字退批、旧GET失败不丢', async () => {
  const legacyQueued = { id: 'ask-q1', q: '卡A', choice: '同意', note: '初稿', ts: '2026-12-15T14:50:00.000Z', base_ts: '', queued: true };
  const h = makeSend31Harness({ page: 'board-test.html', serverDrafts: { 'board-test.html': { 'ask-q1': legacyQueued } } });
  const a = h.addCard({ id: 'ask-q1', title: '卡A', options: ['同意', '暂缓'] });
  assert.equal(a.queueBtn, null, '卡片已取消新入批按钮');
  assert.equal(a.sendBtn.textContent, '保存并发送', '唯一主操作为保存并发送');
  h.ctx.ansApplyRemoteMap({}, undefined, { 'ask-q1': legacyQueued });
  h.ctx.ansRefresh();
  h.ctx.ansDraftRestore(h.page, false);
  assert.equal(a.note.value, '初稿', '刷新后恢复旧队列草稿文本');
  assert.equal(a.pick, '同意', '刷新后恢复旧队列选项');
  assert.equal(a.queued, true, '刷新后恢复旧已入批状态');
  assert.equal(a.draftTsRaw, legacyQueued.ts, '刷新后恢复 draft_ts');
  assert.equal(h.fab.hidden, false, '旧队列条目应在右下角显示待发批次');

  // 改字立即退出旧队列批次
  a.note.value = '初稿改了一字';
  a.note.dispatchEvent({ type: 'input' });
  assert.equal(a.queued, false, '改字后必须立即退出批次');
  assert.equal(a.queuedSig, null);
  assert.equal(h.fab.hidden, true, '退批后右下角不再显示该条');

  // 旧 GET 失败时，本地草稿与入批态不丢且不自动提交
  const rawLs = JSON.stringify({ 'ask-q1': { q: '卡A', choice: '同意', note: '初稿改了一字', t: Date.now(), queued: true } });
  const h3 = makeSend31Harness({ page: h.page, initialLs: { ['status-board-ans-draft:' + h.page]: rawLs } });
  const a3 = h3.addCard({ id: 'ask-q1', title: '卡A', options: ['同意', '暂缓'] });
  h3.ctx.ansDraftRestore(h.page, true);
  assert.equal(a3.note.value, '初稿改了一字', 'GET 失败后本地草稿不丢');
  assert.equal(a3.queued, true, 'GET 失败后本地入批态不丢');
  assert.ok(h3.lsMap.get('status-board-ans-draft:' + h.page), 'GET 失败后绝不清 localStorage');
  assert.equal(h3.requests.length, 0, 'GET 失败恢复绝不自动提交');
});

test('stage-send31ui: 旧队列A、B半句、C保存并发送 -> 右下角只发A，失败不清draft_ts，重试不重复且已发不重投，discard正确', async () => {
  const legacyA = { id: 'ask-A', q: '卡A', choice: '通过', note: 'A 已定稿', ts: '2026-12-15T14:50:00.000Z', base_ts: '', queued: true };
  const h = makeSend31Harness({ page: 'board-test.html', serverDrafts: { 'board-test.html': { 'ask-A': legacyA } } });
  const a = h.addCard({ id: 'ask-A', title: '卡A', options: ['通过', '不通过'] });
  const b = h.addCard({ id: 'ask-B', title: '卡B', options: ['继续', '暂停'] });
  const c = h.addCard({ id: 'ask-C', title: '卡C', options: ['确认', '取消'] });

  h.ctx.ansApplyRemoteMap({}, undefined, { 'ask-A': legacyA });
  h.ctx.ansRefresh();
  const aDraftTs = a.draftTsRaw;
  assert.ok(aDraftTs, '旧队列 A 应记录 draft_ts');
  assert.equal(a.queued, true);

  // B 半句未入批
  b.note.value = 'B 写到一半';
  b.note.dispatchEvent({ type: 'input' });
  await h.advance(1000);
  assert.equal(b.queued, false);

  // C 保存并发送
  c.opts[0].el.click();
  c.note.value = 'C 马上发出';
  c.note.dispatchEvent({ type: 'input' });
  c.sendBtn.click();
  await flush();
  const cSend = h.requests.filter(r => r.body && r.body.id === 'ask-C' && r.body.intent === 'send');
  assert.equal(cSend.length, 1, 'C 点保存并发送应立刻发出 1 次');
  assert.equal(cSend[0].body.sub, cSend[0].body.ts, 'send 必须带 sub=ts');
  assert.ok(h.ctx.ansSubbed(h.ctx.ANS['ask-C']), 'C 已正式发送');

  // 第一次点右下角：模拟 A 失败 (503) -> 只发 A、不发 B、不重投 C，且 A 的 draft_ts 失败不清
  h.requests.length = 0;
  let failA = true;
  h.setFetch(async (url, _opts, body) => {
    if (failA && body && body.id === 'ask-A' && body.intent === 'send') return { ok: false, status: 503 };
    return undefined;
  });
  await h.ctx.ansSubmitAll();
  await flush();
  const post1 = h.requests.filter(r => r.url === '/_answer');
  assert.deepEqual(post1.map(r => r.body.id), ['ask-A'], '右下角只能发已入批的 A');
  assert.equal(post1[0].body.intent, 'send');
  assert.equal(post1[0].body.draft_ts, aDraftTs, '发送应携带前次 draft_ts');
  assert.equal(a.draftTsRaw, aDraftTs, '发送失败绝不能清空 draft_ts');
  assert.equal(a.queued, true, '失败后 A 仍在待重发队列');

  // 恢复后重试：只发 A 且携带原 draft_ts；再次点击右下角 0 请求（重试不重复、已发不重投）
  failA = false;
  h.requests.length = 0;
  await h.ctx.ansSubmitAll();
  await flush();
  const post2 = h.requests.filter(r => r.url === '/_answer');
  assert.deepEqual(post2.map(r => r.body.id), ['ask-A'], '重试只发 A，不碰 B 也不重投 C');
  assert.equal(post2[0].body.draft_ts, aDraftTs, '重试仍携带未清空的 draft_ts');
  assert.equal(post2[0].body.sub, post2[0].body.ts);
  assert.ok(h.ctx.ansSubbed(h.ctx.ANS['ask-A']), 'A 重试成功已正式发送');
  assert.equal(a.queued, false);

  h.requests.length = 0;
  await h.ctx.ansSubmitAll();
  await flush();
  assert.equal(h.requests.filter(r => r.url === '/_answer').length, 0, '已发不重投，重试不重复');

  // discard: 失败不清 draft_ts，成功清草稿且不带 sub
  const bDraftTs = b.draftTsRaw;
  assert.ok(bDraftTs);
  let failDiscard = true;
  h.setFetch(async (url, _opts, body) => {
    if (failDiscard && body && body.id === 'ask-B' && body.intent === 'discard') return { ok: false, status: 503 };
    return undefined;
  });
  h.requests.length = 0;
  await h.ctx.ansDiscardDraft(b);
  const discReqs = h.requests.filter(r => r.url === '/_answer');
  assert.equal(discReqs[0].body.intent, 'discard');
  assert.equal(discReqs[0].body.sub, undefined);
  assert.equal(b.draftTsRaw, bDraftTs, 'discard 失败不清 draft_ts');
  failDiscard = false;
  await h.ctx.ansDiscardDraft(b);
  assert.equal(b.note.value, '');
  assert.equal(b.draftTsRaw, '');
});

test('stage-send31ui: 真冲突留两版、旧接口无drafts不误清不自动交、原卡收起后未发可原地补发且已发不重投', async () => {
  const h = makeSend31Harness();
  const a = h.addCard({ id: 'ask-conf', title: '冲突卡', options: ['通过', '不通过'] });
  a.opts[0].el.click();
  a.note.value = '我的本地新版本';
  a.note.dispatchEvent({ type: 'input' });

  // 1) 真冲突返回 409 + remote current -> 保留两版，不覆盖不清空本地草稿
  h.setFetch(async (url, _opts, body) => {
    if (body && body.id === 'ask-conf' && body.intent === 'send') {
      return {
        ok: false, status: 409,
        json: async () => ({
          conflict: true,
          current: { choice: '不通过', note: '另一端刚提交的新回复', ts: '2026-12-14T10:05:00+08:00', sub: '2026-12-14T10:05:00+08:00' },
          answers: { 'ask-conf': { choice: '不通过', note: '另一端刚提交的新回复', ts: '2026-12-14T10:05:00+08:00', sub: '2026-12-14T10:05:00+08:00' } }
        })
      };
    }
    return undefined;
  });
  a.sendBtn.click();
  await flush();
  assert.ok(a.conflict, '真冲突应进入冲突态留两版');
  assert.equal(a.note.value, '我的本地新版本', '冲突后本地草稿必须保留');
  assert.equal(a.conflict.srv.note, '另一端刚提交的新回复', '冲突态同时保留远端版本');

  // 2) 旧接口无 drafts 字段且 answers 里仅有未带 sub 的旧记录 -> 不自动提交、不误清本地草稿
  const legacyDrafts = JSON.stringify({
    'ask-legacy': { choice: '继续', note: '旧接口本地草稿', ts: '2026-12-14T09:00:00+08:00', queued: false }
  });
  const hLegacy = makeSend31Harness({ initialLs: { ['status-board-ans-draft:' + h.page]: legacyDrafts } });
  const leg = hLegacy.addCard({ id: 'ask-legacy', title: '旧接口卡', options: ['继续', '停止'] });
  hLegacy.ctx.ansApplyRemoteMap({ 'ask-legacy': { choice: '继续', note: '旧服务记录', ts: '2026-12-14T08:50:00+08:00' } }, h.page, undefined);
  hLegacy.ctx.ansDraftRestore(h.page, false);
  const legSaved = JSON.parse(hLegacy.lsMap.get('status-board-ans-draft:' + h.page) || '{}');
  assert.equal(legSaved['ask-legacy']?.note, '旧接口本地草稿', '旧接口无 drafts 不误清本地草稿');
  assert.equal(hLegacy.requests.length, 0, '旧接口恢复绝不自动提交');

  // 3) 原卡收起后：未发草稿在原题下走标准 POST /_answer (intent=send, sub=ts) 显式发送；失败保留，确认已发不重投，绝无 orphan_recover
  const collapsedDrafts = JSON.stringify({
    'ask-off-unsent': { choice: '通过', note: '收起前未发草稿', ts: '2026-12-14T09:10:00+08:00', q: '已收起未发卡', opts: ['通过', '不通过'] },
    'ask-off-sent': { choice: '通过', note: '收起前已发', ts: '2026-12-14T09:11:00+08:00', q: '已收起已发卡', opts: ['通过', '不通过'] }
  });
  const hOff = makeSend31Harness({
    initialLs: { ['status-board-ans-draft:' + h.page]: collapsedDrafts },
    serverAnswers: { [h.page]: { 'ask-off-sent': { choice: '通过', note: '收起前已发', ts: '2026-12-14T09:11:00+08:00', sub: '2026-12-14T09:11:00+08:00' } } }
  });
  hOff.ctx.ANS['ask-off-sent'] = { choice: '通过', note: '收起前已发', ts: '2026-12-14T09:11:00+08:00', sub: '2026-12-14T09:11:00+08:00' };
  const collected = hOff.ctx.orphanCollectOffboard(h.page);
  const unsentOnly = collected.payload.filter(x => !hOff.ctx.offboardIsConfirmedSame(hOff.ctx.offboardSrvAnswer(h.page, x.id), x));
  assert.deepEqual(Array.from(unsentOnly, x => x.id), ['ask-off-unsent'], '已发记录绝不进入未发待交列表');

  // 已发同版调 offboardSendDraft 直接跳过，0 次 POST /_answer
  hOff.requests.length = 0;
  const skipSent = await hOff.ctx.offboardSendDraft(h.page, collected.payload.find(x => x.id === 'ask-off-sent'), null, null);
  assert.equal(skipSent, true);
  assert.equal(hOff.requests.filter(r => r.url === '/_answer').length, 0, '确认已发同版绝不重投');

  // 未发草稿首次发送 503 失败 -> 保留本地草稿不自动重发
  let failOff = true;
  hOff.setFetch(async (url, _opts, body) => {
    if (failOff && url === '/_answer' && body && body.id === 'ask-off-unsent') return { ok: false, status: 503, json: async () => ({ ok: false }) };
    return undefined;
  });
  hOff.requests.length = 0;
  const failRes = await hOff.ctx.offboardSendDraft(h.page, unsentOnly[0], null, null);
  assert.equal(failRes, false, '503 失败返回 false');
  const afterFail = JSON.parse(hOff.lsMap.get('status-board-ans-draft:' + h.page) || '{}');
  assert.equal(afterFail['ask-off-unsent']?.note, '收起前未发草稿', '失败必须保留本地草稿');

  // 恢复后再次显式发送 -> 走标准 POST /_answer (intent=send, sub=ts)，成功后清本地草稿；再点不重投
  failOff = false;
  hOff.requests.length = 0;
  const ok = await hOff.ctx.offboardSendDraft(h.page, unsentOnly[0], null, null);
  assert.equal(ok, true, '原卡收起后未发草稿应可显式发送');
  const sendReqs = hOff.requests.filter(r => r.url === '/_answer');
  assert.equal(sendReqs.length, 1);
  assert.equal(sendReqs[0].body.id, 'ask-off-unsent');
  assert.equal(sendReqs[0].body.intent, 'send');
  assert.equal(sendReqs[0].body.sub, sendReqs[0].body.ts);
  assert.equal(sendReqs[0].body.choice, '通过');
  assert.equal(sendReqs[0].body.note, '收起前未发草稿');
  assert.equal(sendReqs[0].body.orphan_recover, undefined, '绝不走 orphan_recover 手工补交接口');
  const afterLeft = JSON.parse(hOff.lsMap.get('status-board-ans-draft:' + h.page) || '{}');
  assert.equal(afterLeft['ask-off-unsent'], undefined, '发送确认后清除该条本地草稿');

  hOff.requests.length = 0;
  const secondTry = await hOff.ctx.offboardSendDraft(h.page, unsentOnly[0], null, null);
  assert.equal(secondTry, true);
  assert.equal(hOff.requests.filter(r => r.url === '/_answer').length, 0, '已发后再次触发不重投');
});

test('stage-send31ui Playwright 实跑: 真输入Tab5秒不发、选选项不发、改字退批、刷新恢复、A入批B半句C立即右下只发A、409冲突留两版、收起原题下续写发送且绝无黄框补交', { timeout: 90000 }, async t => {
  const s = hf1205Setup();
  if (!s) return t.skip('安装 Playwright 后运行浏览器用例');
  const http = require('node:http');
  const { playwright, css, stamp, shell } = s;
  const now = Date.now();
  const cardAcc = `<article class="card" data-ack="ask-pw-acc" data-accept="1" data-since="${stamp(now - 120e3)}"><div class="body"><div class="top"><h2 class="q">验收卡实跑？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></span></div></div></div></article>`;
  const cardA = `<article class="card" data-ack="ask-pw-A" data-since="${stamp(now - 110e3)}"><div class="body"><div class="top"><h2 class="q">卡片A入批？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>同意</b></div><div class="opt"><b>暂缓</b></div></div></span></div></div></div></article>`;
  const cardB = `<article class="card" data-ack="ask-pw-B" data-since="${stamp(now - 100e3)}"><div class="body"><div class="top"><h2 class="q">卡片B半句收起？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>继续</b></div><div class="opt"><b>暂停</b></div></div></span></div></div></div></article>`;
  const cardC = `<article class="card" data-ack="ask-pw-C" data-since="${stamp(now - 90e3)}"><div class="body"><div class="top"><h2 class="q">卡片C立即发送？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>确认</b></div><div class="opt"><b>取消</b></div></div></span></div></div></div></article>`;
  const cardConf = `<article class="card" data-ack="ask-pw-conf" data-since="${stamp(now - 80e3)}"><div class="body"><div class="top"><h2 class="q">冲突卡测试？</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><b>选一个</b><div class="opts"><div class="opt"><b>方案1</b></div><div class="opt"><b>方案2</b></div></div></span></div></div></div></article>`;

  let htmlVer = 1;
  const htmlV1 = shell([cardAcc, cardA, cardB, cardC, cardConf].join('\n'), [], now).replace(/data-gen="[^"]+"/, 'data-gen="pw-v1"');
  const htmlV2 = shell([cardAcc, cardA, cardC, cardConf].join('\n'), [], now + 20000).replace(/data-gen="[^"]+"/, 'data-gen="pw-v2"');

  const answers = {};
  const drafts = {};
  const posts = [];
  let failId = '';
  let conflictId = '';

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/kit.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(kit);
    }
    if (pathname === '/kit.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      return res.end(css);
    }
    if (pathname === '/send31-e2e.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(htmlVer === 1 ? htmlV1 : htmlV2);
    }
    if (pathname === '/_answers') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ answers, drafts }));
    }
    if (pathname === '/_answer' && req.method === 'POST') {
      let raw = '';
      req.on('data', ch => { raw += ch; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        posts.push(body);
        if (body.orphan_check) {
          const items = body.orphan_check.map(it => {
            if (answers[it.id] && answers[it.id].sub) {
              return { id: it.id, status: 'confirmed_same', card_on_board: false, q: it.q, choice: answers[it.id].choice, note: answers[it.id].note, progress: 'received' };
            }
            return { id: it.id, status: 'unsubmitted_offboard', card_on_board: false, q: it.q || '卡片B半句收起？', owner_line: '测试线' };
          });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: true, orphan_support: true, page: 'send31-e2e.html', owner_line: '测试线', items, server_unpicked: [] }));
        }
        if (body.intent === 'send' && failId === body.id) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ ok: false, error: 'temporary_503' }));
        }
        if (body.intent === 'send' && conflictId === body.id) {
          const remote = { choice: '方案2', note: '远端新版本', ts: new Date(now + 90e3).toISOString(), sub: new Date(now + 90e3).toISOString() };
          answers[body.id] = remote;
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(JSON.stringify({ conflict: true, current: remote, answers }));
        }
        if (body.intent === 'send') {
          answers[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts, sub: body.sub };
          delete drafts[body.id];
        } else if (body.intent === 'queue' || body.intent === 'draft') {
          drafts[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts, base_ts: body.base_ts || '', queued: body.intent === 'queue' };
        } else if (body.intent === 'discard') {
          delete drafts[body.id];
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify({ ok: true, answers, drafts }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end('{}');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  assert.notEqual(port, 8777, '严禁使用 8777 端口');
  const baseUrl = ['http', '://', '127.0.0.1', ':', port, '/send31-e2e.html'].join('');

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(baseUrl, { waitUntil: 'networkidle' });

  // 1) 验收卡：真输入 + Tab + 等 5.2 秒绝不发送、不默认不通过；点否定选项「不通过」也只存草稿不发送（confirm48：点通过类会带已有文字一键发）
  const acc = page.locator('article.card[data-ack="ask-pw-acc"]');
  await acc.locator('.ans-note').focus();
  await acc.locator('.ans-note').type('验收卡实跑输入核对');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(5200);
  const accPosts = posts.filter(p => p.id === 'ask-pw-acc');
  assert.ok(accPosts.length >= 1, '验收卡输入应自动存草稿');
  assert.ok(accPosts.every(p => p.intent === 'draft' && !p.sub), '输入/Tab/5秒超时绝不发送或带sub');
  assert.notEqual(await acc.getByRole('radio', { name: '不通过' }).getAttribute('aria-checked'), 'true', '验收卡写字绝不默认不通过');
  await acc.locator('.opt.ans-opt', { hasText: /^\s*不通过/ }).click();
  await page.waitForTimeout(400);
  assert.ok(posts.filter(p => p.id === 'ask-pw-acc').every(p => p.intent === 'draft' && !p.sub), '点否定选项绝不自动发送');
  assert.equal(answers['ask-pw-acc'], undefined);

  // 2) 普通卡 B：打字自动选「其他(我自己写)」，单框不追加，写半句不入批
  const cardBLoc = page.locator('article.card[data-ack="ask-pw-B"]');
  await cardBLoc.locator('.ans-note').fill('B写到一半');
  await page.waitForTimeout(900);
  assert.equal(await cardBLoc.locator('.ans-other').getAttribute('aria-checked'), 'true', '普通卡打字保留自动选其他');
  assert.equal(await cardBLoc.locator('.ans-note').count(), 1, '单框不追加新框');

  // 3) 卡片 A：确认无「稍后一起发」按钮；服务端预置旧队列条目 -> 刷新恢复旧队列与右下角按钮 -> 改字退出批次 -> 恢复旧队列再验证批量发送
  const cardALoc = page.locator('article.card[data-ack="ask-pw-A"]');
  assert.equal(await cardALoc.locator('[data-ans-action="queue"]').count(), 0, '卡片上已移除稍后一起发按钮');
  drafts['ask-pw-A'] = { id: 'ask-pw-A', q: '卡片A待入批？', choice: '同意', note: 'A初稿', ts: new Date().toISOString(), base_ts: '', queued: true };
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-pw-A"] .ans-note')?.value === 'A初稿');
  assert.equal(await page.locator('.ans-subfab').isVisible(), true, '旧队列A在右下角显示批次按钮');

  // 改字立即退出批次
  await cardALoc.locator('.ans-note').fill('A定稿');
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.ans-subfab').isVisible(), false, '改字退批后右下角批次按钮隐藏');

  // 恢复服务端旧队列并刷新验证恢复
  drafts['ask-pw-A'] = { id: 'ask-pw-A', q: '卡片A待入批？', choice: '同意', note: 'A定稿', ts: new Date().toISOString(), base_ts: '', queued: true };
  await page.evaluate(() => { localStorage.clear(); });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('article.card[data-ack="ask-pw-A"] .ans-note')?.value === 'A定稿');
  assert.equal(await cardALoc.getByRole('radio', { name: '同意' }).getAttribute('aria-checked'), 'true', '刷新后恢复A选项');
  assert.equal(await page.locator('.ans-subfab').isVisible(), true, '刷新后右下角恢复旧队列批次按钮');
  assert.equal(await cardBLoc.locator('.ans-note').inputValue(), 'B写到一半', '刷新后恢复B半句草稿');

  // 4) 卡片 C 写字后点「确认」一键发送（confirm48：已有文字随确认一并发）；随后右下角提交：首次 A 503 失败保留 draft_ts，恢复后重试只发 A 不碰 B 不重投 C
  const cardCLoc = page.locator('article.card[data-ack="ask-pw-C"]');
  await cardCLoc.locator('.ans-note').fill('C马上发');
  await cardCLoc.locator('.opt.ans-opt', { hasText: '确认' }).click();
  await page.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-pw-C"] .ans-foot-status')?.textContent || ''));
  assert.ok(answers['ask-pw-C'] && answers['ask-pw-C'].sub && answers['ask-pw-C'].note === 'C马上发', 'C带文字点确认一键发送成功落库');

  posts.length = 0;
  failId = 'ask-pw-A';
  await page.locator('.ans-subfab').click();
  await page.waitForFunction(() => /没交上|没发出去/.test(document.querySelector('article.card[data-ack="ask-pw-A"] .ans-hint.ans-fail')?.textContent || ''));
  const batchTry1 = posts.filter(p => p.intent === 'send');
  assert.deepEqual(batchTry1.map(p => p.id), ['ask-pw-A'], '右下角只能发已入批的A，绝不发B或重投C');
  const firstDraftTs = batchTry1[0].draft_ts;
  assert.ok(firstDraftTs, 'A发送应携带draft_ts');

  posts.length = 0;
  failId = '';
  await page.locator('.ans-subfab').click();
  await page.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-pw-A"] .ans-foot-status')?.textContent || ''));
  const batchTry2 = posts.filter(p => p.intent === 'send');
  assert.deepEqual(batchTry2.map(p => p.id), ['ask-pw-A'], '重试只发A，不重复不碰B不重投C');
  assert.equal(batchTry2[0].draft_ts, firstDraftTs, '503失败未清空draft_ts，重试携带原draft_ts');
  assert.ok(answers['ask-pw-A'] && answers['ask-pw-A'].sub);

  // 5) 真冲突 409 留两版
  const confLoc = page.locator('article.card[data-ack="ask-pw-conf"]');
  await confLoc.locator('.opt.ans-opt', { hasText: '方案1' }).click();
  await confLoc.locator('.ans-note').fill('本地新稿');
  conflictId = 'ask-pw-conf';
  await confLoc.getByRole('button', { name: '保存并发送' }).click();
  await page.waitForFunction(() => !!document.querySelector('article.card[data-ack="ask-pw-conf"] [data-conflict-panel]'));
  assert.equal(await confLoc.locator('.ans-note').inputValue(), '本地新稿', '409冲突保留本地草稿');
  assert.match(await confLoc.locator('[data-conflict-panel]').textContent() || '', /远端新版本/, '409冲突同时展示远端版本');
  await confLoc.locator('.ans-note').blur();
  conflictId = '';

  // 6) 原卡 B 收起后：绝无大黄框/补交全部/补交这条；原题下保留选项与文字继续编辑，503保留草稿，成功走标准 /_answer
  posts.length = 0;
  htmlVer = 2;
  await page.evaluate(() => window.__reloadIfChanged && window.__reloadIfChanged(0, 'hint-only'));
  await page.waitForFunction(() => document.querySelectorAll('article.card[data-ack="ask-pw-B"]').length === 0 && !!document.querySelector('[data-offboard-drafts] [data-offboard-id="ask-pw-B"]'));
  const offCheck = await page.evaluate(() => ({
    hasYellow: !!document.querySelector('.ans-orphans'),
    allBtns: Array.from(document.querySelectorAll('button')).map(b => b.textContent || ''),
    optTexts: Array.from(document.querySelectorAll('[data-offboard-id="ask-pw-B"] .opt')).map(el => el.textContent || ''),
    val: document.querySelector('[data-offboard-id="ask-pw-B"] .ans-note')?.value || '',
  }));
  assert.equal(offCheck.hasYellow, false, '绝无大黄框 .ans-orphans');
  assert.equal(offCheck.allBtns.some(t => /补交全部|补交这条/.test(t)), false, '绝无补交全部和补交这条');
  assert.ok(offCheck.optTexts.includes('继续') && offCheck.optTexts.includes('暂停'), '原卡收起后保留原题选项');
  assert.equal(offCheck.val, 'B写到一半', '原卡收起后保留未发原文');

  await page.locator('details[data-offboard-drafts] > summary').waitFor();
  assert.equal(await page.locator('[data-offboard-drafts] textarea').first().isVisible(),false);
  await page.locator('details[data-offboard-drafts] > summary').click();
  await page.locator('[data-offboard-id="ask-pw-B"] .opt', { hasText: '继续' }).click();
  await page.locator('[data-offboard-id="ask-pw-B"] .ans-note').fill('B收起后补完');
  assert.equal(posts.filter(p => p.intent === 'send').length, 0, '收起后在原题下编辑绝不自动发送');

  failId = 'ask-pw-B';
  await page.locator('[data-offboard-id="ask-pw-B"] [data-offboard-send="1"]').click();
  await page.waitForFunction(() => document.querySelector('[data-offboard-id="ask-pw-B"] .ans-hint.ans-fail')?.textContent?.includes('本地草稿已保留'));
  const lsFail = await page.evaluate(() => JSON.parse(localStorage.getItem('status-board-ans-draft:send31-e2e.html') || '{}'));
  assert.equal(lsFail['ask-pw-B']?.note, 'B收起后补完', '收起卡发送失败必须保留草稿');

  failId = '';
  posts.length = 0;
  await page.locator('[data-offboard-id="ask-pw-B"] [data-offboard-send="1"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-offboard-id="ask-pw-B"]'));
  const offSend = posts.filter(p => p.intent === 'send' && p.id === 'ask-pw-B');
  assert.equal(offSend.length, 1, '收起卡显式发送走标准 /_answer 一次');
  assert.equal(offSend[0].choice, '继续', '原题选项一起提交');
  assert.equal(offSend[0].note, 'B收起后补完', '原题续写文字一起提交');
  assert.equal(offSend[0].sub, offSend[0].ts);
  assert.equal(offSend[0].orphan_recover, undefined);
  assert.deepEqual(errors, []);
});

test('compact31 Playwright 真点验收: 950/485 零跳动(含合批)、长文本冲突正文>60%无溢出、唯一保存并发送、单钮多点、失焦语音快捷键不暗发、旧队列、已发追加撤回、收卡刷新保留', async (t) => {
  const pwPath = process.env.KIT_TEST_PLAYWRIGHT || '';
  let playwright = null;
  try { playwright = pwPath ? require(pwPath) : require('playwright'); } catch { t.skip('未安装 Playwright'); return; }
  const http = require('node:http');
  const kitJs = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');
  const kitCss = fs.readFileSync(path.join(__dirname, 'kit.css'), 'utf8');
  const shotDir = process.env.COMPACT31_SHOT_DIR || '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  const now = Date.now();
  const stamp = (ms) => new Date(ms).toISOString();
  const accCardHtml = (id, title, sinceOffset) =>
    `<article class="card" data-ack="${id}" data-accept="1" data-done-state="done" data-proj-from="测试线" data-since="${stamp(now - sinceOffset)}"><div class="stripe s-warn"></div><div class="body"><div class="top"><div class="chips"><span class="chip">待你验收</span></div></div><h2 class="q">${title}</h2><div class="opts"><div class="opt pick"><b>通过</b></div><div class="opt"><b>不通过</b></div></div></div></article>`;
  const decCardHtml = (id, title, sinceOffset) =>
    `<article class="card" data-ack="${id}" data-since="${stamp(now - sinceOffset)}"><div class="stripe s-you"></div><div class="body"><div class="top"><div class="chips"><span class="chip">要你拍</span></div><h2 class="q">${title}</h2></div><div class="checks"><div class="crow"><span class="mk">·</span><span class="txt"><div class="opts"><div class="opt pick"><b>方案A</b></div><div class="opt"><b>方案B</b></div></div></span></div></div></div></article>`;

  let hideCollectedCard = false;
  const buildHtml = () => {
    // 3 张同线验收卡会触发同类合批 (.acc-grp)，另加 1 张普通决策卡用于冲突/语音/单钮多点/旧队列/收卡刷新验证
    const cards = [
      accCardHtml('ask-c31-g1', '合批验收一：首屏状态栏稳定性验证', 3600e3),
      accCardHtml('ask-c31-g2', '合批验收二：下一条标题与按钮原位不跳动', 3500e3),
      accCardHtml('ask-c31-g3', '合批验收三：窄屏485选项高亮不换行', 3400e3),
      decCardHtml('ask-c31-main', '主验收决策卡：长文本冲突与发送流程', 3300e3),
      decCardHtml('ask-c31-legacy', '旧队列兼容卡：已有queued条目保留右下角批量发送', 3200e3),
      ...(hideCollectedCard ? [] : [decCardHtml('ask-c31-off', '收卡刷新保留卡：收起后刷新不丢草稿', 3100e3)]),
    ].join('\n');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>compact31验收</title><style>${kitCss}</style></head><body><main class="wrap"><header class="head"><div class="eyebrow">状态板线 · compact31</div><h1>compact31 验收板</h1></header><div class="zone" id="zone-要你的"><h2>要你的</h2><span class="n">6 件</span></div>${cards}<div class="zone" id="zone-你交代的"><h2>你交代的</h2><span class="n">0 件</span></div></main><script src="/kit.js"></script></body></html>`;
  };

  let answers = {};
  let drafts = {};
  const posts = [];
  let failOnceId = '';
  let slowSendId = '';
  let conflictModeId = '';

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/compact31.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildHtml());
      return;
    }
    if (u.pathname === '/kit.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(kitJs);
      return;
    }
    if (u.pathname === '/_answers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers, drafts }));
      return;
    }
    if (u.pathname === '/_answer') {
      let raw = '';
      req.on('data', c => raw += c);
      req.on('end', () => {
        const j = JSON.parse(raw || '{}');
        if (j.orphan_check) {
          const items = (j.orphan_check || []).map(it => ({
            id: it.id, q: it.q || it.id, status: 'unsubmitted_offboard', card_on_board: false, owner_line: '测试线'
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, orphan_support: true, items, server_unpicked: [] }));
          return;
        }
        posts.push(j);
        const respond = () => {
          if (failOnceId && j.id === failOnceId && j.intent === 'send') {
            failOnceId = '';
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'temporary 503' }));
            return;
          }
          if (conflictModeId && j.id === conflictModeId && j.intent === 'send') {
            const longSrv = '服务器端另一端刚保存的超长并发回复内容，包含完整上下文与方案对比细节。'.repeat(12);
            const cur = { q: j.q || '', choice: '方案B', note: longSrv, ts: new Date(Date.now() + 5000).toISOString(), sub: new Date(Date.now() + 5000).toISOString() };
            answers[j.id] = cur;
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, conflict: true, current: cur, answers, drafts }));
            return;
          }
          if (j.clear) {
            delete answers[j.id];
            delete drafts[j.id];
          } else if (j.intent === 'discard') {
            delete drafts[j.id];
          } else if (j.intent === 'send') {
            answers[j.id] = { q: j.q || '', choice: j.choice || '', note: j.note || '', ts: j.ts, sub: j.sub || j.ts };
            delete drafts[j.id];
          } else {
            drafts[j.id] = { id: j.id, q: j.q || '', choice: j.choice || '', note: j.note || '', ts: j.ts, base_ts: j.base_ts || '', queued: j.intent === 'queue' };
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, answers, drafts }));
        };
        if (slowSendId && j.id === slowSendId && j.intent === 'send') setTimeout(respond, 220);
        else respond();
      });
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  assert.notEqual(port, 8777, '严禁占用 8777');

  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  t.after(() => browser.close());

  // ── 1) 950px 与 485px 双尺寸：合批验收卡零跳动 + 选项高亮不换行 + 默认不误显丢弃 + 长文本冲突正文>60%且无横向溢出 ──
  for (const width of [950, 485]) {
    answers = {};
    drafts = {};
    posts.length = 0;
    hideCollectedCard = false;
    conflictModeId = '';
    const ctx = await browser.newContext({ viewport: { width, height: 1750 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));

    await page.goto(`http://127.0.0.1:${port}/compact31.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('section.acc-grp article.card[data-ack="ask-c31-g1"] button.ans-save');

    // 检查默认态：唯一主操作「保存并发送」、无「稍后一起发」、无默认误显「丢弃草稿」或「已丢弃未发草稿」、简洁 label「补充说明（可选）」
    const initCheck = await page.evaluate(() => {
      const c1 = document.querySelector('article.card[data-ack="ask-c31-g1"]');
      return {
        hasQueueBtn: document.querySelectorAll('[data-ans-action="queue"]').length,
        saveText: c1.querySelector('button.ans-save')?.textContent,
        discardHidden: c1.querySelector('[data-ans-action="discard"]')?.hidden,
        hintText: c1.querySelector('.ans-hint')?.textContent || '',
        accLab: c1.querySelector('.ans-accept-lab')?.textContent || '',
        headInsideBox: !!c1.querySelector('.ans-box .ans-foot-status > .ans-head'),
      };
    });
    assert.equal(initCheck.hasQueueBtn, 0, `${width}px 绝无新入批按钮`);
    assert.equal(initCheck.saveText, '保存并发送', `${width}px 唯一主操作为保存并发送`);
    assert.equal(initCheck.discardHidden, true, `${width}px 默认不误显丢弃草稿`);
    assert.doesNotMatch(initCheck.hintText, /已丢弃/, `${width}px 默认不误显已丢弃未发稿`);
    assert.equal(initCheck.accLab, '补充说明（可选）', `${width}px 验收卡简洁文案`);
    assert.equal(initCheck.headInsideBox, true, `${width}px .ans-head 位于发送区内部，不在标题下新增块`);

    // 连续点击合批第一张验收卡：通过 -> 不通过 -> 通过 -> 等自动存草稿 -> 点保存并发送，断言标题/按钮/下张卡top/scrollY全0差值
    const g1 = page.locator('article.card[data-ack="ask-c31-g1"]');
    const measure = () => page.evaluate(() => {
      const ids = ['ask-c31-g1', 'ask-c31-g2'];
      const vals = [];
      for (const id of ids) {
        const c = document.querySelector(`article.card[data-ack="${id}"]`);
        vals.push(Math.round(c.querySelector('h2.q').getBoundingClientRect().top));
        vals.push(Math.round(c.querySelector('button.ans-save').getBoundingClientRect().top));
      }
      vals.push(Math.round(window.scrollY));
      const optHeights = Array.from(document.querySelectorAll('article.card[data-ack="ask-c31-g1"] .opt.ans-opt')).map(el => Math.round(el.getBoundingClientRect().height));
      return { vals, optHeights };
    });

    // With a note, toggling non-direct-pass options stays draft with 0 layout jump (confirm48: clicking「直接通过」one-click sends with note).
    await g1.locator('.ans-note').fill('附带说明');
    await g1.scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    const m0 = await measure();
    for (const label of ['不通过', '其他(我自己写)', '不通过']) {
      await g1.locator('.opt.ans-opt b').filter({ hasText: label }).first().click();
      await page.waitForTimeout(450);
      const m = await measure();
      assert.deepEqual(m.vals, m0.vals, `${width}px 合批卡点「${label}」后标题/按钮/下张卡top/scrollY 必须全 0 跳动`);
      assert.deepEqual(m.optHeights, m0.optHeights, `${width}px 选项高亮绝不导致换行`);
    }
    assert.match(await g1.locator('.ans-hint').textContent() || '', /草稿未发/, `${width}px 自动存草稿短状态`);
    assert.equal(posts.filter(p => p.id === 'ask-c31-g1' && p.intent === 'send').length, 0, `${width}px 未点保存并发送绝不发送`);

    await g1.locator('button.ans-save').click();
    await page.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-c31-g1"] .ans-foot-status')?.textContent || ''));
    await page.waitForTimeout(300);
    const mSent = await measure();
    assert.deepEqual(mSent.vals, m0.vals, `${width}px 合批卡点「保存并发送」后标题/按钮/下张卡top/scrollY 必须全 0 跳动`);
    if (shotDir) await g1.screenshot({ path: path.join(shotDir, `compact31-accept-${width}.png`) });

    // 长文本 409 冲突：面板必须在正文/回复区正常流内，正文宽度 > 容器 60%，无横向溢出，无「记下」文案，按钮不被遮挡
    const mainCard = page.locator('article.card[data-ack="ask-c31-main"]');
    const longLocal = '这是本地正在编辑的长文本回复，验证950与485宽窄下冲突面板移入正文流内后绝不挤压正文宽度。'.repeat(8);
    await mainCard.locator('.opt.ans-opt', { hasText: '方案A' }).click();
    await mainCard.locator('.ans-note').fill(longLocal);
    conflictModeId = 'ask-c31-main';
    await mainCard.locator('button.ans-save').click();
    await page.waitForSelector('article.card[data-ack="ask-c31-main"] [data-conflict-panel]');

    const layoutCheck = await page.evaluate(() => {
      const card = document.querySelector('article.card[data-ack="ask-c31-main"]');
      const body = card.querySelector('.body');
      const q = card.querySelector('h2.q');
      const panel = card.querySelector('[data-conflict-panel]');
      const cardRect = card.getBoundingClientRect();
      const bodyRect = body.getBoundingClientRect();
      const qRect = q.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      return {
        panelDirectChildOfCard: panel.parentNode === card,
        bodyRatio: bodyRect.width / cardRect.width,
        qRatio: qRect.width / cardRect.width,
        panelWidthOk: panelRect.width <= bodyRect.width + 2,
        cardOverflow: card.scrollWidth > card.clientWidth + 2,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 2,
        hasJixia: /记下/.test(card.querySelector('.ans-hint')?.textContent || ''),
        hasBothVersions: !!panel.querySelector('[data-conflict-local]') && !!panel.querySelector('[data-conflict-server]'),
      };
    });
    assert.equal(layoutCheck.panelDirectChildOfCard, false, `${width}px 冲突面板绝不能直接插在 flex .card 下`);
    assert.ok(layoutCheck.bodyRatio > 0.6, `${width}px 正文 .body 可用宽度必须 > 容器60%，实测 ${(layoutCheck.bodyRatio * 100).toFixed(1)}%`);
    assert.ok(layoutCheck.qRatio > 0.6, `${width}px 标题可用宽度必须 > 容器60%，实测 ${(layoutCheck.qRatio * 100).toFixed(1)}%`);
    assert.equal(layoutCheck.cardOverflow, false, `${width}px 冲突卡片无横向溢出`);
    assert.equal(layoutCheck.docOverflow, false, `${width}px 页面无横向溢出`);
    assert.equal(layoutCheck.hasJixia, false, `${width}px 冲突提示已去掉「记下」`);
    assert.equal(layoutCheck.hasBothVersions, true, `${width}px 冲突保留本地与服务器双版`);
    if (shotDir) await mainCard.screenshot({ path: path.join(shotDir, `compact31-conflict-${width}.png`) });

    // 验证冲突状态下「发送本地版本」文案明确授权发送，且可直接点击不被遮挡
    conflictModeId = '';
    assert.equal(await mainCard.locator('[data-conflict-use-local]').textContent(), '发送本地版本', `${width}px 冲突覆盖按钮须明写「发送本地版本」`);
    await mainCard.locator('[data-conflict-use-local]').click({ timeout: 3000 });
    await page.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-c31-main"] .ans-foot-status')?.textContent || ''));
    assert.equal(answers['ask-c31-main']?.note, longLocal);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // ── 2) 语音尾句/失焦/快捷键不暗发 + 单按钮连点防重 + 失败重试 + 已发追加与撤回 + 旧队列 + 收卡后刷新保留 ──
  answers = {};
  drafts = {
    'ask-c31-legacy': { id: 'ask-c31-legacy', q: '旧队列兼容卡', choice: '方案A', note: '旧队列待发内容', ts: new Date().toISOString(), base_ts: '', queued: true },
  };
  posts.length = 0;
  hideCollectedCard = false;
  conflictModeId = '';

  const ctx2 = await browser.newContext({ viewport: { width: 950, height: 1200 } });
  const page2 = await ctx2.newPage();
  const errors2 = [];
  page2.on('pageerror', e => errors2.push(String(e)));

  await page2.goto(`http://127.0.0.1:${port}/compact31.html`, { waitUntil: 'networkidle' });
  await page2.waitForSelector('article.card[data-ack="ask-c31-main"] textarea.ans-note');

  // 旧队列在右下角显示待发按钮
  assert.equal(await page2.locator('.ans-subfab').isVisible(), true, '已有旧队列条目时右下角显示批量按钮');

  // 语音尾句(compositionend) + 失焦 + Ctrl/Meta+Enter 快捷键 -> 绝不暗发
  const main2 = page2.locator('article.card[data-ack="ask-c31-main"]');
  await main2.locator('.ans-note').focus();
  await main2.locator('.ans-note').fill('语音转写尾句测试');
  await page2.evaluate(() => {
    const ta = document.querySelector('article.card[data-ack="ask-c31-main"] textarea.ans-note');
    ta.dispatchEvent(new CompositionEvent('compositionend', { data: '尾句' }));
  });
  await main2.locator('.ans-note').press('Control+Enter');
  await main2.locator('.ans-note').press('Meta+Enter');
  await main2.locator('.ans-note').blur();
  await page2.waitForTimeout(900);
  assert.equal(posts.filter(p => p.id === 'ask-c31-main' && p.intent === 'send').length, 0, '语音尾句/快捷键/失焦绝不暗发');
  assert.match(await main2.locator('.ans-hint').textContent() || '', /草稿未发/);

  // 503 失败重试保留 draft_ts
  failOnceId = 'ask-c31-main';
  await main2.locator('button.ans-save').click();
  await page2.waitForFunction(() => /没发出去/.test(document.querySelector('article.card[data-ack="ask-c31-main"] .ans-hint.ans-fail')?.textContent || ''));
  const failSend = posts.filter(p => p.id === 'ask-c31-main' && p.intent === 'send').at(-1);
  assert.ok(failSend.draft_ts, '失败前应带 draft_ts');

  // 单按钮快速连点两次（慢响应期间并发防重 -> 只发 1 次 POST）
  posts.length = 0;
  slowSendId = 'ask-c31-main';
  await Promise.all([
    main2.locator('button.ans-save').click(),
    main2.locator('button.ans-save').click(),
  ]);
  await page2.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-c31-main"] .ans-foot-status')?.textContent || ''));
  slowSendId = '';
  const dedupSends = posts.filter(p => p.id === 'ask-c31-main' && p.intent === 'send');
  assert.equal(dedupSends.length, 1, '单按钮连续多点一次只发 1 次，绝不重复提交');
  assert.equal(dedupSends[0].draft_ts, failSend.draft_ts, '失败后重试保留原 draft_ts');

  // 已发后追加改动：保留已发原文 data-sent-full，再次保存并发送更新，再撤回恢复未答
  assert.equal(await main2.locator('.ans-head').getAttribute('data-sent-full'), '语音转写尾句测试', '已发全文完整保留');
  await main2.locator('.ans-note').fill('语音转写尾句测试\n追加第二句');
  await page2.waitForTimeout(850);
  assert.equal(await main2.locator('.ans-head').getAttribute('data-sent-full'), '语音转写尾句测试', '编辑新稿期间原已发全文不丢');
  await main2.locator('button.ans-save').click();
  await page2.waitForFunction(() => document.querySelector('article.card[data-ack="ask-c31-main"] .ans-head')?.getAttribute('data-sent-full')?.includes('追加第二句'));
  await main2.locator('.ans-head button.ans-undo').click();
  await page2.waitForFunction(() => !document.querySelector('article.card[data-ack="ask-c31-main"]')?.classList.contains('ans-done'));
  assert.equal(answers['ask-c31-main'], undefined, '撤回后服务端正式答复已清空');

  // 旧队列：直接点右下角批量发送只发旧队列条目
  posts.length = 0;
  await page2.locator('.ans-subfab').click();
  await page2.waitForFunction(() => /已发送/.test(document.querySelector('article.card[data-ack="ask-c31-legacy"] .ans-foot-status')?.textContent || ''));
  assert.deepEqual(posts.filter(p => p.intent === 'send').map(p => p.id), ['ask-c31-legacy'], '右下角仅发送旧队列条目');

  // 收卡后刷新页面：在收起前写草稿 -> 收起原卡 -> 刷新页面 -> 仍在原题下保留草稿且唯一按钮为「保存并发送」
  const offCard = page2.locator('article.card[data-ack="ask-c31-off"]');
  await offCard.locator('.opt.ans-opt', { hasText: '方案B' }).click();
  await offCard.locator('.ans-note').fill('收卡前未发的草稿内容');
  await page2.waitForTimeout(850);
  hideCollectedCard = true;
  await page2.reload({ waitUntil: 'networkidle' });
  await page2.locator('details[data-offboard-drafts] > summary').waitFor();
  assert.equal(await page2.locator('[data-offboard-drafts] textarea').first().isVisible(),false);
  await page2.locator('details[data-offboard-drafts] > summary').click();
  await page2.waitForSelector('[data-offboard-drafts] [data-offboard-id="ask-c31-off"]');
  assert.equal(await page2.locator('[data-offboard-id="ask-c31-off"] .ans-note').inputValue(), '收卡前未发的草稿内容', '收卡后刷新仍保留未发草稿');
  assert.equal(await page2.locator('[data-offboard-id="ask-c31-off"] [data-offboard-send="1"]').textContent(), '保存并发送');
  await page2.locator('[data-offboard-id="ask-c31-off"] [data-offboard-send="1"]').click();
  await page2.waitForFunction(() => !document.querySelector('[data-offboard-id="ask-c31-off"]'));
  assert.equal(answers['ask-c31-off']?.choice, '方案B');
  assert.equal(answers['ask-c31-off']?.note, '收卡前未发的草稿内容');

  assert.deepEqual(errors2, []);
  await ctx2.close();
});

test('收卡后补充有独立投递回执，空普通答案不应报失败；未送达仍保留正文', { timeout: 30000 }, async t => {
  const f = await sweepkit1206Board(t, {ids:['a','b','c']});
  if (!f) return;
  const sent = [];
  await f.page.route('**/_answer', route => {
    const body = route.request().postDataJSON();
    if (body.intent !== 'send') return route.fulfill({json:{ok:true,answers:{}}});
    sent.push(body.id);
    if (body.id==='c') return route.fulfill({status:503,json:{ok:false}});
    return route.fulfill({json:{ok:true,answers:{},drafts:{},late_followup:{
      handled:true,ok:true,status:'submitted_followup',duplicate:body.id==='b',
      delivery_status:'delivered',recovery_id:'lfu-test33',row_ack:'r1215-test',progress:'queued_inbox'
    }}});
  });
  for (const id of ['a','b','c']) {
    const card=f.card(id), note=card.locator('textarea.ans-note').first();
    await note.fill('收卡之后的补充'+id);
    await card.locator('button.ans-save').first().click({timeout:2500});
    await f.page.waitForFunction(({id})=>{
      const s=document.querySelector('article[data-ack="'+id+'"]').innerText;
      return id==='c' ? /失败|未确认|未送达|待核/.test(s) : /已发送|已送达|补充已/.test(s);
    },{id},{timeout:3500});
    if (id==='c') assert.equal(await note.inputValue(),'收卡之后的补充c');
    else assert.doesNotMatch(await card.innerText(),/发送失败|没发出去/);
  }
  assert.deepEqual(sent,['a','b','c']);
});

;(()=>{
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');

function extractFn(src, name) {
  const re = new RegExp(`function ${name}\\s*\\(`);
  const m = re.exec(src);
  assert.ok(m, `missing function: ${name}`);
  const i = src.indexOf('{', m.index);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, j + 1);
    }
  }
  throw new Error(`unterminated function: ${name}`);
}

function makeFakeEl(tag, attrs = {}, text = '') {
  const classes = new Set((attrs.class || '').split(/\s+/).filter(Boolean));
  const el = {
    tagName: tag.toUpperCase(),
    id: attrs.id || '',
    textContent: text,
    hidden: !!attrs.hidden,
    parentNode: null,
    children: [],
    attrs: { ...attrs },
    classList: {
      add(...xs) { xs.forEach((x) => classes.add(x)); },
      remove(...xs) { xs.forEach((x) => classes.delete(x)); },
      contains(x) { return classes.has(x); },
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? String(this.attrs[k]) : null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) {
        const old = child.parentNode.children.indexOf(child);
        if (old >= 0) child.parentNode.children.splice(old, 1);
      }
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matches(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function matches(el, sel) {
  if (sel === '.chip') return el.classList.contains('chip');
  if (sel === 'h2.q') return el.tagName === 'H2' && el.classList.contains('q');
  if (sel === 'a[href^="#row-"]') return el.tagName === 'A' && (el.getAttribute('href') || '').startsWith('#row-');
  if (sel === '.crow[data-status]') return el.classList.contains('crow') && el.getAttribute('data-status') !== null;
  if (sel === 'section.chase-grp') return el.tagName === 'SECTION' && el.classList.contains('chase-grp');
  if (sel === '.chase-grp-l') return el.classList.contains('chase-grp-l');
  if (sel === '.opt') return el.classList.contains('opt');
  if (sel === '.stripe.s-crit, .chip.crit, .chip.urgent, .chip.fault') {
    return (el.classList.contains('stripe') && el.classList.contains('s-crit'))
      || (el.classList.contains('chip') && (el.classList.contains('crit') || el.classList.contains('urgent') || el.classList.contains('fault')));
  }
  return false;
}

function buildCard(ack, title, { attrs = {}, chip = '', row = '', opts = ['保留提醒', '取消提醒'] } = {}) {
  const cd = makeFakeEl('article', { class: 'card', 'data-ack': ack, ...attrs });
  if (chip) cd.appendChild(makeFakeEl('span', { class: 'chip' }, chip));
  cd.appendChild(makeFakeEl('h2', { class: 'q' }, title));
  if (row) cd.appendChild(makeFakeEl('a', { href: `#row-${row}` }, '那一行'));
  for (const opt of opts) {
    cd.appendChild(makeFakeEl('div', { class: 'opt', 'data-val': opt, 'data-selected': '0' }, opt));
  }
  return cd;
}

test('kit.js: 两件过期普通催人机器提醒集中一张且逐项独立处理，紧急/当日/缺日期/验收/业务任务不变，已撤 r1209-fcb8 隐藏', () => {
  const kitSrc=fs.readFileSync(path.join(__dirname,'kit.js'),'utf8');
    const root = makeFakeEl('div', { class: 'wrap' });
    const rows = [
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-aaa1', 'data-status': 'blocked', 'data-you': 'nudge', 'data-eta': '12-14' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-bbb2', 'data-status': 'blocked', 'data-you': 'nudge', 'data-eta': '12-16', 'data-eta-original': '12-12' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-urg3', 'data-status': 'blocked', 'data-you': 'nudge', 'data-eta': '12-11' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-tod4', 'data-status': 'blocked', 'data-you': 'nudge', 'data-eta': '12-15' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-nod5', 'data-status': 'blocked', 'data-you': 'nudge' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-biz6', 'data-status': 'blocked', 'data-you': 'decide', 'data-eta': '12-10' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1210-acc7', 'data-status': 'doing', 'data-eta': '12-10' }),
      makeFakeEl('div', { class: 'crow', 'data-ack': 'r1209-fcb8', 'data-status': 'done', 'data-you': 'nudge', 'data-eta': '12-09' }),
    ];
    rows.forEach((r) => root.appendChild(r));

    const cExp1 = buildCard('rem-exp00001', '催甲补回执', { chip: '机器提醒', row: 'r1210-aaa1' });
    const cExp2 = buildCard('rem-exp00002', '催乙补发票', { chip: '机器提醒', row: 'r1210-bbb2' });
    const cUrg = buildCard('rem-urg00003', '【急】催丙恢复网关', { attrs: { 'data-urgent': '1' }, chip: '机器提醒', row: 'r1210-urg3' });
    const cTod = buildCard('rem-tod00004', '催丁交日报', { chip: '机器提醒', row: 'r1210-tod4' });
    const cNod = buildCard('rem-nod00005', '催戊补资料', { chip: '机器提醒', row: 'r1210-nod5' });
    const cBiz = buildCard('ask-biz00006', '确认新版定价方案？', { row: 'r1210-biz6', opts: ['通过', '暂缓'] });
    const cAcc = buildCard('ask-acc00007', '验收结算页改动做好了，验收通过吗？', { attrs: { 'data-accept': '1' }, row: 'r1210-acc7', opts: ['通过', '不通过'] });
    const cFcb8 = buildCard('rem-fcb80008', '已撤催办项 r1209-fcb8', { chip: '机器提醒', row: 'r1209-fcb8' });
    const cards = [cExp1, cExp2, cUrg, cTod, cNod, cBiz, cAcc, cFcb8];
    cards.forEach((c) => root.appendChild(c));

    const nowMs = new Date(2026, 11, 15, 10, 0, 0).getTime();
    const ctx = {
      Array, Date, Map, Set, RegExp, String, Object, Number, Math, isNaN,
      ANS_MACHINE: /^(stale-generated|nudge-generated|blocked-on-you|queue-generated|rows-on-you|main-|yours-empty)/,
      mdDate(m, d) { return new Date(2026, Number(m) - 1, Number(d)).getTime(); },
      rowFacts(r) {
        const st = r.getAttribute('data-status') || '';
        const open = st !== 'done' && st !== 'withdrawn' && st !== 'dropped';
        const er = r.getAttribute('data-eta') || '';
        const m = /^(\d{1,2})-(\d{1,2})$/.exec(er);
        return { st, open, you: r.getAttribute('data-you') || '', eta: m ? new Date(2026, Number(m[1]) - 1, Number(m[2])).getTime() : null };
      },
      document: {
        createElement: (tag) => makeFakeEl(tag),
        querySelectorAll: (sel) => root.querySelectorAll(sel),
      },
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(kitSrc, 'yoursUrgent'), ctx);
    const markerIdx = kitSrc.indexOf('// 客户项目甲33_CHASE_REMIND_V1');
    const endIdx = kitSrc.indexOf('  function paintFirstScreen() { try {', markerIdx);
    assert.ok(markerIdx > 0 && endIdx > markerIdx);
    vm.runInContext(kitSrc.slice(markerIdx, endIdx), ctx);

    const groups = ctx.chaseGroups(cards, nowMs);
    ctx.chaseGroupDom(groups);

    // 1) 两件过期普通催人提醒集中一张 section.chase-grp
    assert.equal(groups.list.length, 1);
    const grpNodes = root.querySelectorAll('section.chase-grp');
    assert.equal(grpNodes.length, 1);
    const memberList = grpNodes[0].querySelector('.chase-grp-l').children;
    assert.deepEqual(memberList.map((c) => c.getAttribute('data-ack')), ['rem-exp00002', 'rem-exp00001']);

    // 2) 逐项处理且未选择不改变
    const exp1Opts = cExp1.querySelectorAll('.opt');
    const exp2Opts = cExp2.querySelectorAll('.opt');
    assert.equal(exp1Opts.length, 2);
    assert.equal(exp2Opts.length, 2);
    // 仅选择第一项的「取消提醒」，第二项未选择保持原状态
    exp1Opts[1].setAttribute('data-selected', '1');
    assert.equal(exp1Opts[1].getAttribute('data-selected'), '1');
    assert.equal(exp2Opts[0].getAttribute('data-selected'), '0');
    assert.equal(exp2Opts[1].getAttribute('data-selected'), '0');

    // 3) 已撤 r1209-fcb8 隐藏不再出现
    assert.equal(groups.withdrawn.has(cFcb8), true);
    assert.equal(cFcb8.hidden, true);
    assert.equal(cFcb8.getAttribute('data-chase-withdrawn'), '1');

    // 4) 紧急、当日、缺日期、业务任务、验收均保持原样（留在顶层 root 中，未入组、未隐藏）
    for (const c of [cUrg, cTod, cNod, cBiz, cAcc]) {
      assert.equal(c.parentNode, root, `${c.getAttribute('data-ack')} should remain at root`);
      assert.equal(c.hidden, false);
      assert.equal(groups.byCard.has(c), false);
    }
});
})();

;(()=>{
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const CANONICAL_CSS = path.join(__dirname,'kit.css');
const kitSource=fs.readFileSync(path.join(__dirname,'kit.js'),'utf8');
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

function makeClassList(el) {
  const set = new Set();
  return {
    add(...cls) { cls.forEach((c) => { if (c) set.add(c); }); },
    remove(...cls) { cls.forEach((c) => set.delete(c)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) { set.add(c); return true; }
      set.delete(c); return false;
    },
    toArray() { return Array.from(set); },
  };
}

function makeNode(tag = 'div', text = '', ownerDoc = null) {
  const attrs = Object.create(null);
  const listeners = Object.create(null);
  const el = {
    tagName: String(tag).toUpperCase(),
    _text: String(text || ''),
    value: '',
    defaultValue: '',
    title: '',
    id: '',
    type: '',
    name: '',
    placeholder: '',
    hidden: false,
    open: false,
    disabled: false,
    style: {},
    children: [],
    parentNode: null,
    _scrolledCount: 0,
    _focusedCount: 0,
    classList: null,
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      this._text = String(v === undefined || v === null ? '' : v);
      this.children = [];
    },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'class') String(v).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k);
    },
    removeAttribute(k) {
      delete attrs[k];
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode.children) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) { this.children.splice(idx, 1); child.parentNode = null; }
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode.children) {
        const oldIdx = child.parentNode.children.indexOf(child);
        if (oldIdx >= 0) child.parentNode.children.splice(oldIdx, 1);
      }
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    },
    get firstChild() {
      return this.children[0] || null;
    },
    cloneNode(deep) {
      const copy = makeNode(this.tagName.toLowerCase(), this._text, ownerDoc);
      Object.keys(attrs).forEach((k) => copy.setAttribute(k, attrs[k]));
      this.classList.toArray().forEach((c) => copy.classList.add(c));
      if (deep) {
        this.children.forEach((ch) => copy.appendChild(ch.cloneNode(true)));
      }
      return copy;
    },
    addEventListener(type, fn) {
      if (!listeners[type]) listeners[type] = [];
      listeners[type].push(fn);
    },
    dispatchEvent(ev) {
      const e = typeof ev === 'string' ? { type: ev } : Object.assign({}, ev);
      if (!e.preventDefault) e.preventDefault = () => { e.defaultPrevented = true; };
      (listeners[e.type] || []).forEach((fn) => fn.call(this, e));
      return !e.defaultPrevented;
    },
    click() {
      this.dispatchEvent({ type: 'mousedown' });
      this.dispatchEvent({ type: 'click' });
    },
    focus() {
      this._focusedCount++;
      if (ownerDoc) ownerDoc.activeElement = this;
      this.dispatchEvent({ type: 'focus' });
    },
    blur() {
      if (ownerDoc && ownerDoc.activeElement === this) ownerDoc.activeElement = null;
      this.dispatchEvent({ type: 'blur' });
    },
    scrollIntoView() {
      this._scrolledCount++;
    },
    matches(sel) {
      return String(sel).split(',').some((raw) => {
        const s = raw.trim().replace(/^:scope\s*>\s*/, '');
        if (!s) return false;
        const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
        let m;
        while ((m = attrRe.exec(s)) !== null) {
          const val = this.getAttribute(m[1]);
          if (m[2] !== undefined) {
            if (val !== m[2]) return false;
          } else if (val === null) return false;
        }
        const stripped = s.replace(attrRe, '');
        const parts = stripped.split('.').filter((p, idx) => idx === 0 || p);
        const tagPart = parts[0] && !stripped.startsWith('.') ? parts.shift() : '';
        if (tagPart && tagPart !== '*' && this.tagName !== tagPart.toUpperCase()) return false;
        for (const cls of parts) {
          if (cls && !this.classList.contains(cls)) return false;
        }
        return true;
      });
    },
    querySelectorAll(sel) {
      const out = [];
      const raw = String(sel).trim();
      const directOnly = raw.startsWith(':scope >');
      const childComb = !directOnly && raw.includes(' > ') ? raw.split(' > ').map((s) => s.trim()) : null;
      const walk = (node) => {
        for (const ch of node.children) {
          if (childComb) {
            if (node.matches(childComb[0]) && ch.matches(childComb[1])) out.push(ch);
          } else if (ch.matches(raw)) {
            out.push(ch);
          }
          if (!directOnly) walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  };
  el.classList = makeClassList(el);
  return el;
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

function createDirectHarness(opts = {}) {
  const localStorage = makeStorage();
  const sessionStorage = makeStorage();
  const requests = [];
  const serverAnswers = {};
  const serverDrafts = {};
  const timers = [];
  let timerId = 1;

  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    createElement(tag) { return makeNode(tag, '', doc); },
    contains(el) { return doc.body.contains(el); },
    getElementById(id) {
      return doc.body.querySelector(`[id="${id}"]`);
    },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
  };
  doc.body = makeNode('body', '', doc);

  const fetchImpl = opts.fetchImpl || (async (url, init) => {
    if (String(url).startsWith('/_answers')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          answers: JSON.parse(JSON.stringify(serverAnswers)),
          drafts: JSON.parse(JSON.stringify(serverDrafts)),
        }),
      };
    }
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.intent === 'send') {
      serverAnswers[body.id] = {
        choice: body.choice || '',
        note: body.note || '',
        ts: body.ts,
        sub: body.sub,
      };
      delete serverDrafts[body.id];
    } else if (body.intent === 'draft') {
      serverDrafts[body.id] = {
        choice: body.choice || '',
        note: body.note || '',
        ts: body.ts,
      };
    } else if (body.intent === 'discard') {
      delete serverDrafts[body.id];
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        answers: JSON.parse(JSON.stringify(serverAnswers)),
        drafts: JSON.parse(JSON.stringify(serverDrafts)),
      }),
    };
  });

  const fnNames = [
    'hasRealChoiceOpts',
    'isPartialProgressInDoc',
    'ansEl',
    'ansFlat',
    'ansEff',
    'ansBumpWriteEpoch',
    'ansAdopt',
    'ansAdoptDrafts',
    'ansPost',
    'ansSig',
    'draftPageId',
    'draftKey',
    'draftNormalizeEntry',
    'draftNormText',
    'draftExtractAtts',
    'draftNormExc',
    'draftVersionsMatch',
    'draftAll',
    'draftPut',
    'draftSet',
    'draftDrop',
    'ansNormPageName',
    'ansLateFollowupReceipt',
    'ansSentStage',
    'ansPagePriorRec',
    'ansResolvedSentStage',
    'ansEffectiveSrvDraft',
    'ansRecFail',
    'ansCardDraftKind',
    'ansPaintOpts',
    'ansHint',
    'ansCurSig',
    'ansHasContent',
    'ansIsExactSent',
    'ansIsQueuedReady',
    'reviewedDraftMatch',
    'ansAdoptDrafts',
    'ansDirectRiskText',
    'ansDirectOptOrigLabel',
    'ansDirectCardSafe',
    'ansDirectOptKind',
    'ansDirectPassKind',
    'ansIsDirectPassCard',
    'ansDirectDraftState',
    'ansCanDirectPass',
    'ansPaintDirectPass',
    'ansDirectPass',
    'ansUnsentDraftCards',
    'ansJumpToUnsent',
    'ansPaintUnsentHint',
    'ansPaintButtons',
    'ansPaintCard',
    'ansRefresh',
    'ansSubbed',
    'ansCounted',
    'ansIsAccept',
    'ansTypeTick',
    'ansStampMs',
    'ansBaseSync',
    'ansCardIdentityOk',
    'ansSave',
    'ansDiscardDraft',
    'ansSyncAutoOther',
    'ansPick',
    'ansWireOpt',
    'ansBuild',
    'accPassable',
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
    Map,
    Set,
    encodeURIComponent,
    localStorage,
    sessionStorage,
    navigator: { onLine: true },
    document: doc,
    window: { sessionStorage, innerHeight: 800, innerWidth: 460, addEventListener() {} },
    HTTP: true,
    ANS_PAGE: opts.page || 'board-direct35.html',
    DRAFT_KEY: 'status-board-ans-draft:' + (opts.page || 'board-direct35.html'),
    DRAFT_DAYS: 14,
    ANS: {},
    ANS_OWN: {},
    ANS_P: {},
    ANS_DRAFTS: {},
    ANS_DRAFTS_OWN: {},
    ANS_DRAFTS_P: {},
    ANS_PRIOR_OWN: {},
    ANS_PRIOR_P: {},
    CHAT_DRAFTS: Object.create(null),
    ANS_PROP: {},
    ANS_LINK: {},
    ANS_PROP_PEND: {},
    ANS_CARDS: [],
    ANS_LAST_RESP: Object.create(null),
    ANS_FETCH_SEQ: Object.create(null),
    ANS_WRITE_EPOCH: Object.create(null),
    ANS_LATE_FOLLOWUPS: Object.create(null),
    ANS_SESSION_SENT: Object.create(null),
    ANS_CHAIN: Promise.resolve(),
    ANS_JUST: null,
    ANS_SAVE_IDLE_MS: 5000,
    ANS_SAVE_MAX_MS: 5000,
    PROJ_IDS: {},
    ACC_PASS_INFLIGHT: new Map(),
    composingNow: false,
    scrollPin: el => el.scrollIntoView(),
    ANS_DIRECT_BOOT: Object.create(null),
    ANS_DIRECT_RISK_RE: null,
    ANS_DIRECT_ASKED_REJECT_RE: null,
    ANS_DIRECT_STD_OPT_RE: null,
    ANS_DIRECT_OPT_BLOCK_RE: null,
    ANS_DIRECT_POSITIVE_OPT_RE: null,
    ANS_UNSENT_HINT: null,
    ANS_UNSENT_JUMP_IDX: 0,
    setTimeout(fn, ms) {
      const id = timerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    fetch: fetchImpl,
    ansNow: () => '2026-12-15T01:30:00+08:00',
    ansWhen: (ts) => (ts ? '01:30' : ''),
    ansZoneHead() {},
    paintToc() {},
    ansBar() {},
    paintFirstScreen() {},
    ansFab() {},
    ansDockWire() {},
    ansSubmitState() {},
    ansPaintConflict() {},
    ansPaintConflictRecovery() {},
    ansConflictMsg: () => '冲突提示',
    ansSaysSend: () => false,
    draftMarkSaved() {},
    paintOnBoardDraftDiff() {},
    cardAgeMark() {},
    doneStateMark() {},
    smallWire(rec) { rec.small = true; rec.back = {}; rec.smallRows = []; rec.smallUi = []; },
    smallExcept: () => [],
    smallSig: () => '',
    smallPaint: () => '',
  };

  vm.createContext(ctx);
  // Extract the direct35 regex constants verbatim from transformed kitSource
  const directConstsMatch = kitSource.match(/var ANS_DIRECT_RISK_RE =[\s\S]*?var ANS_DIRECT_POSITIVE_OPT_RE =[^\n]+;/);
  assert.ok(directConstsMatch, 'missing ANS_DIRECT_* regexes in transformed kit.js');
  const bundle = directConstsMatch[0] + '\n\n' + fnNames.map((n) => extractFunction(kitSource, n)).join('\n\n');
  vm.runInContext(bundle, ctx);

  // Default to boot ready unless test overrides
  ctx.ANS_DIRECT_BOOT[ctx.ANS_PAGE] = opts.bootState || 'ready';

  function addCard(cfg) {
    const host = cfg.insideDetails ? makeNode('details', '', doc) : doc.body;
    if (cfg.insideDetails) doc.body.appendChild(host);
    const cd = makeNode('article', '', doc);
    cd.classList.add('card');
    cd.setAttribute('data-ack', cfg.id);
    if (cfg.accept !== false) cd.setAttribute('data-accept', '1');
    if (cfg.asked) cd.setAttribute('data-asked', '1');
    if (cfg.drop) cd.setAttribute('data-drop', '1');
    if (cfg.small) cd.setAttribute('data-small', '1');
    if (cfg.doCard) cd.setAttribute('data-do-card', '1');
    if (cfg.doneState) cd.setAttribute('data-done-state', cfg.doneState);
    if (cfg.left) cd.setAttribute('data-left', cfg.left);
    if (cfg.askTo) cd.setAttribute('data-ask-to', cfg.askTo);
    if (cfg.deepQ) cd.setAttribute('data-deep-q', cfg.deepQ);
    if (cfg.auth) cd.setAttribute('data-auth', '1');
    if (cfg.extraAttrs) {
      Object.entries(cfg.extraAttrs).forEach(([k, v]) => cd.setAttribute(k, v));
    }

    const h2 = makeNode('h2', cfg.title || '普通验收任务', doc);
    h2.classList.add('q');
    cd.appendChild(h2);

    if (cfg.bodyText) {
      const p = makeNode('p', cfg.bodyText, doc);
      p.classList.add('lede');
      cd.appendChild(p);
    }
    if (cfg.acceptTodo) {
      const td = makeNode('div', cfg.acceptTodo, doc);
      td.classList.add('accept-todo');
      cd.appendChild(td);
    }
    if (cfg.ocopy) {
      const oc = makeNode('div', cfg.ocopy, doc);
      oc.classList.add('otext', 'ocopy');
      cd.appendChild(oc);
    }
    if (cfg.partialBadge) {
      const pb = makeNode('span', '部分完成', doc);
      pb.classList.add('done-state', 'ds-partial');
      cd.appendChild(pb);
    }

    const optsWrap = makeNode('div', '', doc);
    optsWrap.classList.add('opts');
    (cfg.options || ['通过', '不通过']).forEach((optCfg) => {
      const item = typeof optCfg === 'string' ? { label: optCfg, val: '' } : optCfg;
      const opt = makeNode('div', '', doc);
      opt.classList.add('opt');
      if (item.val) opt.setAttribute('data-val', item.val);
      const b = makeNode('b', item.label, doc);
      opt.appendChild(b);
      if (item.detail) opt.appendChild(makeNode('small', item.detail, doc));
      optsWrap.appendChild(opt);
    });
    cd.appendChild(optsWrap);
    host.appendChild(cd);

    const rec = ctx.ansBuild(cd);
    ctx.ANS_CARDS.push(rec);
    ctx.ansPaintDirectPass(rec);
    return { rec, cd, host };
  }

  async function flushTimers() {
    const due = timers.splice(0);
    for (const t of due) {
      if (!t.cleared) t.fn();
    }
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  return {
    ctx,
    doc,
    addCard,
    requests,
    serverAnswers,
    serverDrafts,
    localStorage,
    flushTimers,
  };
}

test('pure ordinary full acceptance displays「直接通过」and 1 click sends 1 request with server choice ===「通过」', async () => {
  const h = createDirectHarness();
  const { rec, cd } = h.addCard({ id: 'acc-pure-1', title: '页面样式微调请验收' });
  const passEl = rec.opts[0].el;
  const passB = passEl.querySelector('b');

  assert.equal(passB.textContent, '直接通过');
  assert.equal(passEl.getAttribute('data-direct-pass'), '1');
  assert.equal(passEl.getAttribute('data-val'), '通过');
  assert.equal(passEl.style.minWidth, '160px', 'stable minWidth prevents narrow/desktop jump');
  assert.equal(passB.style.whiteSpace, 'nowrap');
  assert.equal(h.ctx.hasRealChoiceOpts(cd), false, '直接通过 must still be treated as standard accept opt');
  assert.equal(h.ctx.accPassable(cd), true, 'accPassable must remain true via data-val=通过');

  passEl.click();
  await new Promise((r) => setTimeout(r, 20));

  const sends = h.requests.filter((r) => r.id === 'acc-pure-1' && r.intent === 'send');
  assert.equal(sends.length, 1, 'clicking explicit 直接通过 must trigger exactly 1 send');
  assert.equal(sends[0].choice, '通过', 'server choice must remain 通过');
  assert.equal(sends[0].note, '');
  assert.equal(sends[0].explicit_submit, true);
  assert.ok(sends[0].sub, 'must reuse existing send path with sub timestamp');
  assert.equal(h.serverAnswers['acc-pure-1'].choice, '通过');
  assert.equal(passB.textContent, '通过', 'after send, label degrades back to 通过');
  assert.equal(passEl.getAttribute('data-direct-pass'), null);
});

test('double-click / rapid click on「直接通过」never sends twice', async () => {
  let resolveFetch;
  const posts = [];
  const h = createDirectHarness({
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ answers: {}, drafts: {} }) });
      }
      const body = JSON.parse(init.body);
      posts.push(body);
      return new Promise((resolve) => {
        resolveFetch = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            answers: { [body.id]: { choice: body.choice, note: '', ts: body.ts, sub: body.sub } },
            drafts: {},
          }),
        });
      });
    },
  });

  const { rec } = h.addCard({ id: 'acc-dbl-1', title: '双击去重验收' });
  const passEl = rec.opts[0].el;
  assert.equal(passEl.querySelector('b').textContent, '直接通过');

  passEl.click();
  passEl.click();
  passEl.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(posts.filter((p) => p.intent === 'send').length, 1, 'rapid multi-click must only send 1 POST');
  assert.equal(posts.length, 1, 'rapid multi-click must not even fire extra draft POST while directPassing');

  resolveFetch();
  await new Promise((r) => setTimeout(r, 20));
  passEl.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(posts.filter((p) => p.intent === 'send').length, 1, 'clicking again after already sent must not send again');
});

test('late async direct-pass response does not overwrite newer user typing or switch to 不通过', async () => {
  let resolvePost;
  const h = createDirectHarness({
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ answers: {}, drafts: {} }) });
      }
      const body = JSON.parse(init.body);
      return new Promise((resolve) => {
        resolvePost = () => resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            answers: { [body.id]: { choice: '通过', note: '', ts: body.ts, sub: body.sub } },
            drafts: {},
          }),
        });
      });
    },
  });

  const { rec } = h.addCard({ id: 'acc-late-1', title: '异步迟到不覆盖验收' });
  rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 15));

  // User starts typing a supplement and switches to 不通过 while direct-pass POST is still in flight
  rec.note.focus();
  rec.note.value = '等等，这里还有一个边缘问题没修';
  rec.note.dispatchEvent({ type: 'input' });
  rec.opts[1].el.click();

  resolvePost();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(rec.note.value, '等等，这里还有一个边缘问题没修', 'late response must not wipe newer note');
  assert.equal(rec.pick, '不通过', 'late response must not overwrite newer choice');
  assert.equal(rec.localEdit, true, 'newer edit remains unsent localEdit');
  assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
});

test('all dynamic negative gates block「直接通过」and never direct-send', async () => {
  // 1) Text / supplement: typing+blur never auto-sends half-sentence; confirm48: clicking「直接通过」sends existing text together with choice
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-text', title: '普通验收' });
    rec.note.focus();
    rec.note.value = '半句话还没写完';
    rec.note.dispatchEvent({ type: 'input' });
    rec.note.blur();
    await h.flushTimers();
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0, 'must never auto-send half-sentence');
    assert.ok(h.requests.some((r) => r.intent === 'draft'), 'typing must auto-save draft');
    rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    const textSends = h.requests.filter((r) => r.intent === 'send');
    assert.equal(textSends.length, 1, 'confirm48: clicking 直接通过 sends existing text together with choice');
    assert.equal(textSends[0].choice, '通过');
    assert.equal(textSends[0].note, '半句话还没写完');
  }

  // 2) Uploading attachment blocks direct-send (confirm48: finished attachments send with option, uploading blocks)
  {
    const h = createDirectHarness();
    const { rec, cd } = h.addCard({ id: 'neg-att', title: '普通验收' });
    const chip = h.doc.createElement('span');
    chip.classList.add('att-chip');
    chip.setAttribute('data-uploading', '1');
    cd.appendChild(chip);
    h.ctx.ansPaintDirectPass(rec);
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0);
  }

  // 3) Conflict / staleDraftLocked / diff panel
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-conf', title: '普通验收' });
    rec.conflict = { srv: { choice: '不通过', note: '别处改过' }, srvTs: 123 };
    h.ctx.ansPaintDirectPass(rec);
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0);
  }

  // 4) In-flight
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-inflight', title: '普通验收' });
    rec.saving = Promise.resolve(true);
    h.ctx.ansPaintDirectPass(rec);
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0);
  }

  // 5) IME composition & focused voice/typing mousedown->blur->click race
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-ime', title: '普通验收' });
    rec.note.focus();
    rec.note.dispatchEvent({ type: 'compositionstart' });
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    // Simulate real mouse click on option while textarea is focused/composing: mousedown fires before blur
    rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
    rec.note.blur();
    rec.note.dispatchEvent({ type: 'compositionend' });
    rec.opts[0].el.dispatchEvent({ type: 'click' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0, 'IME/focused click race must never direct-send');
  }

  // 6) Prior failure
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-fail', title: '普通验收' });
    rec.lastSaveFailed = true;
    h.ctx.ansPaintDirectPass(rec);
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0);
  }

  // 7) Already sent
  {
    const h = createDirectHarness();
    const { rec } = h.addCard({ id: 'neg-sent', title: '普通验收' });
    h.ctx.ANS['neg-sent'] = { choice: '通过', note: '', ts: '2026-12-15T01:00:00+08:00', sub: '2026-12-15T01:00:00+08:00' };
    h.ctx.ansPaintDirectPass(rec);
    assert.equal(rec.opts[0].el.querySelector('b').textContent, '通过');
    rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0);
  }

  // 8) Boot loading / recovery uncertain / draftNeedsClick / corrupted legacy localStorage
  {
    const hLoading = createDirectHarness({ bootState: 'loading' });
    const c1 = hLoading.addCard({ id: 'neg-boot-load', title: '普通验收' });
    assert.equal(c1.rec.opts[0].el.querySelector('b').textContent, '通过', 'while loading/recovering must not show 直接通过');
    c1.rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hLoading.requests.filter((r) => r.intent === 'send').length, 0);

    const hUncertain = createDirectHarness({ bootState: 'uncertain' });
    const c2 = hUncertain.addCard({ id: 'neg-boot-unc', title: '普通验收' });
    assert.equal(c2.rec.opts[0].el.querySelector('b').textContent, '通过', 'uncertain recovery must not show 直接通过');
    c2.rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hUncertain.requests.filter((r) => r.intent === 'send').length, 0);

    const hCorrupt = createDirectHarness();
    hCorrupt.localStorage.setItem(hCorrupt.ctx.DRAFT_KEY, '{broken-json');
    const c3 = hCorrupt.addCard({ id: 'neg-corrupt', title: '普通验收' });
    assert.equal(c3.rec.opts[0].el.querySelector('b').textContent, '通过', 'unreadable localStorage draft must block 直接通过');
    c3.rec.opts[0].el.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hCorrupt.requests.filter((r) => r.intent === 'send').length, 0);

    // Legacy string draft in localStorage
    const hLegacy = createDirectHarness();
    hLegacy.localStorage.setItem(hLegacy.ctx.DRAFT_KEY, JSON.stringify({ 'neg-legacy': '通过\u0001旧草稿内容' }));
    const c4 = hLegacy.addCard({ id: 'neg-legacy', title: '普通验收' });
    assert.equal(c4.rec.opts[0].el.querySelector('b').textContent, '通过', 'legacy localStorage draft must block 直接通过');
  }
});

test('all excluded card types (auth, Q&A, reject, partial, small, drop, payment/delete/external-send) never direct-send', async () => {
  const h = createDirectHarness();
  const cases = [
    { id: 'ex-todo', title: '特殊授权卡', acceptTodo: '需要你手工授权 token' },
    { id: 'ex-auth', title: '权限审批卡', auth: true },
    { id: 'ex-qa', title: '普通问答卡', accept: false, options: ['方案A（推荐）', '方案B'] },
    { id: 'ex-asked-biz', title: '你问的业务动作卡', asked: true, options: [{ label: '同意执行', val: '通过' }, { label: '暂不执行', val: '不通过' }] },
    { id: 'ex-partial', title: '部分完成验收', doneState: 'partial', left: '还剩接口未联调' },
    { id: 'ex-small', title: '小修批量验收', small: true, options: ['都通过'] },
    { id: 'ex-drop', title: '建议不做', drop: true, options: ['同意不做', '接着做'] },
    { id: 'ex-pay', title: '供应商付款 8000 元请验收' },
    { id: 'ex-del', title: '清理并删除旧生产表数据' },
    { id: 'ex-ext', title: '对外发送客户升级公告邮件' },
    { id: 'ex-askto', title: '群公告验收', askTo: '客户群' },
    { id: 'ex-ocopy', title: '复制外发稿件验收', ocopy: '对外发送正文' },
    { id: 'ex-deep', title: '深链方案卡', deepQ: 'q-plan-1' },
  ];

  for (const cfg of cases) {
    const { rec } = h.addCard(cfg);
    const firstOpt = rec.opts[0].el;
    assert.notEqual(firstOpt.getAttribute('data-direct-pass'), '1', `${cfg.id} must not expose data-direct-pass`);
    assert.notEqual(firstOpt.querySelector('b').textContent, '直接通过', `${cfg.id} must not display 直接通过`);
    firstOpt.click();
  }

  // Also clicking「不通过」(打回) on an eligible ordinary acceptance card must never direct-send
  const rejectCard = h.addCard({ id: 'ex-reject', title: '普通验收点打回' });
  assert.equal(rejectCard.rec.opts[0].el.querySelector('b').textContent, '直接通过');
  rejectCard.rec.opts[1].el.click(); // click 不通过

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0, 'none of the excluded cards or reject clicks may direct-send');
});

test('lightweight board unsent-count hint tracks unsent drafts and jumps back to original question (including inside collapsed details)', async () => {
  const h = createDirectHarness();
  const c1 = h.addCard({ id: 'u-1', title: '第一张未发卡', insideDetails: true });
  const c2 = h.addCard({ id: 'u-2', title: '第二张未发卡' });

  // Initially 0 unsent -> hint hidden or absent
  let pill = h.doc.getElementById('ans-unsent-hint');
  assert.ok(!pill || pill.hidden === true, 'no unsent hint when 0 unsent');

  // Type in c1 -> 1 unsent
  c1.rec.note.focus();
  c1.rec.note.value = '第一张的草稿';
  c1.rec.note.dispatchEvent({ type: 'input' });
  pill = h.doc.getElementById('ans-unsent-hint');
  assert.ok(pill && !pill.hidden, 'unsent hint must appear');
  assert.equal(pill.style.position, 'fixed', 'unsent hint must be fixed-positioned for zero narrow-column jump');
  assert.equal(pill.getAttribute('data-unsent-count'), '1');
  assert.match(pill.textContent, /未发 1 条.*回原题/);

  // Select on c2 -> 2 unsent
  c2.rec.opts[1].el.click();
  assert.equal(pill.getAttribute('data-unsent-count'), '2');
  assert.match(pill.textContent, /未发 2 条.*回原题/);

  // Click pill -> opens collapsed details and scrolls to c1, second click cycles to c2
  assert.equal(c1.host.open, false);
  pill.click();
  assert.equal(c1.host.open, true, 'jumping back must expand collapsed details wrapper');
  assert.equal(c1.cd._scrolledCount, 1);
  assert.equal(c1.cd.getAttribute('data-ans-unsent-focus'), '1');

  pill.click();
  assert.equal(c2.cd._scrolledCount, 1);

  // Send both -> hint hides cleanly
  await h.ctx.ansSave(c1.rec, true, 'send');
  await h.ctx.ansSave(c2.rec, true, 'send');
  assert.equal(pill.hidden, true, 'unsent hint hides once all drafts are sent');
});

test('Playwright narrow-column (460px/485px) & desktop (1280px) zero-jump + real direct-pass flow', { timeout: 60000 }, async (t) => {
  let playwright;
  try {
    playwright = require(process.env.KIT_TEST_PLAYWRIGHT || 'playwright');
  } catch {
    t.skip('Playwright not installed in current Node environment');
    return;
  }
  const css = fs.readFileSync(CANONICAL_CSS, 'utf8');
  const answers = {};
  const drafts = {};
  const posts = [];

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>direct35 测试板</title><style>${css}</style></head><body>
    <section class="zone" id="zone-要你的"><div class="zh"><h2>要你的</h2><span class="n">2 件</span></div></section>
    <article class="card" data-ack="pw-acc-1" data-accept="1" data-accept-fmt="2"><div class="body">
      <h2 class="q">纯普通验收卡 1</h2>
      <div class="opts"><div class="opt"><b>通过</b></div><div class="opt"><b>不通过</b></div></div>
    </div></article>
    <article class="card" data-ack="pw-acc-2" data-accept="1" data-accept-fmt="2"><div class="body">
      <h2 class="q">纯普通验收卡 2</h2>
      <div class="opts"><div class="opt"><b>通过</b></div><div class="opt"><b>不通过</b></div></div>
    </div></article>
    <script>${kitSource}</script>
  </body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/_answers')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers, drafts }));
      return;
    }
    if (req.url === '/_answer' && req.method === 'POST') {
      let buf = '';
      req.on('data', (c) => { buf += c; });
      req.on('end', () => {
        const body = JSON.parse(buf);
        posts.push(body);
        if (body.intent === 'send') {
          answers[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts, sub: body.sub };
          delete drafts[body.id];
        } else if (body.intent === 'draft') {
          drafts[body.id] = { choice: body.choice || '', note: body.note || '', ts: body.ts };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, answers, drafts }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await playwright.chromium.launch({ executablePath: process.env.KIT_TEST_CHROMIUM });
  try {
    for (const width of [460, 485, 1280]) {
      const ctx = await browser.newContext({ viewport: { width, height: 820 } });
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${port}/board.html`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => document.querySelector('article[data-ack="pw-acc-1"] .opt.ans-opt[data-direct-pass="1"] b')?.textContent === '直接通过');

      const measure = () => page.evaluate(() => {
        const c1 = document.querySelector('article[data-ack="pw-acc-1"]');
        const c2 = document.querySelector('article[data-ack="pw-acc-2"]');
        return [
          Math.round(c1.querySelector('h2.q').getBoundingClientRect().top),
          Math.round(c1.querySelector('.ans-save').getBoundingClientRect().top),
          Math.round(c2.querySelector('h2.q').getBoundingClientRect().top),
          Math.round(window.scrollY),
        ];
      });

      const m0 = await measure();
      await page.locator('article[data-ack="pw-acc-1"] .ans-note').focus();
      await page.locator('article[data-ack="pw-acc-1"] .ans-note').fill('补充一句');
      const m1 = await measure();
      assert.deepEqual(m1, m0, `${width}px typing & showing unsent hint must produce 0px jump`);
      assert.equal(await page.locator('#ans-unsent-hint').isVisible(), true);

      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
});


// read37:asked-direct-tests
test('read37: standard data-asked=1 data-accept=1 card (including partial) shows「看过了」+「一点即发」and 1 click sends choice=「通过」', async () => {
  const h = createDirectHarness();
  const cFull = h.addCard({
    id: 'ask-full-1',
    title: '一条五星不够',
    asked: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });
  const cPartial = h.addCard({
    id: 'ask-partial-1',
    title: '收音机能搜到，但旁边的方框是灰的，点不了',
    asked: true,
    doneState: 'partial',
    left: '等平台处理调价申请。',
    partialBadge: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });

  for (const [label, c] of [['full', cFull], ['partial', cPartial]]) {
    const passEl = c.rec.opts[0].el;
    const passB = passEl.querySelector('b');
    const badge = passB.querySelector('[data-direct-pass-badge="1"]');
    assert.equal(passEl.getAttribute('data-direct-pass'), '1', `${label} asked card must enable data-direct-pass`);
    assert.equal(passEl.getAttribute('data-direct-pass-kind'), 'asked', `${label} asked card kind must be asked`);
    assert.ok(badge, `${label} asked card must render inline一点即发 badge beside看过了`);
    assert.equal(badge.textContent, '一点即发');
    assert.ok(passB.textContent.includes('看过了'), `${label} label must keep 看过了`);
    assert.ok(passB.textContent.includes('一点即发'), `${label} label must show 一点即发`);
    assert.ok(!passB.textContent.includes('直接通过'), `${label} label must never become 直接通过`);
    assert.equal(c.rec.opts[1].el.getAttribute('data-direct-pass'), null, `${label} reject opt must never direct-pass`);
  }

  // Click full asked card once -> exactly 1 send with choice === '通过'
  cFull.rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  cFull.rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 25));

  // Click partial asked card once -> exactly 1 send with choice === '通过'
  cPartial.rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  cPartial.rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 25));

  const sends = h.requests.filter((r) => r.intent === 'send');
  assert.equal(sends.length, 2, '1 click on full + 1 click on partial asked card must send 2 requests');
  assert.equal(sends[0].id, 'ask-full-1');
  assert.equal(sends[0].choice, '通过');
  assert.equal(sends[0].note, '');
  assert.equal(sends[1].id, 'ask-partial-1');
  assert.equal(sends[1].choice, '通过');
  assert.equal(sends[1].note, '');

  // After sending, badge must disappear and label must revert cleanly to「看过了」
  assert.equal(cFull.rec.opts[0].el.getAttribute('data-direct-pass'), null);
  assert.equal(cFull.rec.opts[0].el.querySelector('b').textContent, '看过了');
  assert.equal(cPartial.rec.opts[0].el.getAttribute('data-direct-pass'), null);
  assert.equal(cPartial.rec.opts[0].el.querySelector('b').textContent, '看过了');
});

test('read37: asked card blocks direct-send on note, image/att, voice/IME, conflict, uncertain, auth, business action, reject, and ack-only', async () => {
  const h = createDirectHarness();

  // 1. Dynamic gates on otherwise eligible asked card
  const dyn = h.addCard({
    id: 'ask-dyn-1',
    title: '普通回答卡动态门禁测试',
    asked: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });
  const passEl = dyn.rec.opts[0].el;
  assert.equal(passEl.getAttribute('data-direct-pass'), '1');

  // confirm48: existing note & finished attachment stay eligible to send together with option; uploading still blocks
  dyn.rec.note.value = '补一句追问';
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), '1', 'confirm48: existing note text sends together with option');
  dyn.rec.note.value = '';

  // Uploading image / attachment blocks; finished attachment does not
  dyn.rec.attachments = ['shot-1.png'];
  dyn.rec.attUploading = true;
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'uploading attachment must block direct-send');
  assert.equal(passEl.querySelector('b').textContent, '看过了', 'blocked asked card must revert to plain 看过了');
  dyn.rec.attUploading = false;
  dyn.rec.attachments = [];

  // Voice / IME composing
  dyn.rec.voiceInputActive = true;
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'voice input must block direct-send');
  dyn.rec.voiceInputActive = false;

  dyn.rec.composing = true;
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'IME composing must block direct-send');
  dyn.rec.composing = false;

  // Conflict
  dyn.rec.conflict = { id: 'ask-dyn-1', note: '远程冲突' };
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'conflict must block direct-send');
  dyn.rec.conflict = null;

  // Uncertain boot / recovery
  dyn.rec.draftUncertain = true;
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'uncertain draft must block direct-send');
  dyn.rec.draftUncertain = false;

  // Clicking reject「没答到点上」never direct-sends
  h.ctx.ansPaintDirectPass(dyn.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), '1');
  dyn.rec.opts[1].el.click();

  // 2. Static exclusions on asked cards: auth, business action, accept-todo, non-standard opt, ack-only
  const excluded = [
    { id: 'ask-ex-auth', title: '需要授权 token 才能继续', asked: true, auth: true, options: [{ label: '看过了', val: '通过' }, { label: '没答到点上', val: '不通过' }] },
    { id: 'ask-ex-todo', title: '文书定稿回答', asked: true, acceptTodo: '还要你做：问欣恬确认', options: [{ label: '看过了', val: '通过' }, { label: '没答到点上', val: '不通过' }] },
    { id: 'ask-ex-pay', title: '这笔付款 500 美元已核对', asked: true, options: [{ label: '看过了', val: '通过' }, { label: '没答到点上', val: '不通过' }] },
    { id: 'ask-ex-biz', title: '是否批准执行调价动作', asked: true, options: [{ label: '看过了', val: '通过' }, { label: '没答到点上', val: '不通过' }] },
    { id: 'ask-ex-opt', title: '自定义选项回答卡', asked: true, options: [{ label: '同意按A方案', val: '通过' }, { label: '不同意', val: '不通过' }] },
    { id: 'ask-ex-ackonly', title: '仅标已看过卡片', asked: true, options: [{ label: '仅标已看过', val: '通过' }] },
    { id: 'ask-ex-fill', title: '需要补填说明的提问卡', accept: false, asked: true, options: [{ label: '同意（需补填原因）', val: '通过' }, { label: '没答到点上', val: '不通过' }] },
  ];
  for (const cfg of excluded) {
    const c = h.addCard(cfg);
    const opt0 = c.rec.opts[0].el;
    assert.equal(opt0.getAttribute('data-direct-pass'), null, `${cfg.id} must not allow direct-send`);
    assert.equal(opt0.querySelector('[data-direct-pass-badge="1"]'), null, `${cfg.id} must not show 一点即发 badge`);
    opt0.click();
  }

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(h.requests.filter((r) => r.intent === 'send').length, 0, 'no blocked/excluded/reject click may direct-send');
});

test('read37: cleared/reviewed chat history (handled_in_chat) does NOT falsely block direct-send, while newer unreviewed draft still blocks', async () => {
  const h = createDirectHarness();
  const pg = h.ctx.ANS_PAGE;

  // Simulate server sending a handled_in_chat draft history, adopted into CHAT_DRAFTS
  h.ctx.ansAdoptDrafts({
    'ask-hist-1': {
      choice: '',
      note: '旧的一句补充',
      handled_in_chat: true,
      reviewed_at: 2000,
    },
  }, pg);

  // Stale matching localStorage entry from before reviewed_at (t <= 2000)
  h.localStorage.setItem(h.ctx.DRAFT_KEY, JSON.stringify({
    'ask-hist-1': { choice: '', note: '旧的一句补充', t: 1500 },
  }));

  const c = h.addCard({
    id: 'ask-hist-1',
    title: '历史已核销的普通回答卡',
    asked: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });
  const passEl = c.rec.opts[0].el;
  assert.equal(passEl.getAttribute('data-direct-pass'), '1', 'handled_in_chat history must not falsely block direct-send');
  assert.ok(passEl.querySelector('[data-direct-pass-badge="1"]'), 'badge must still show when only cleared history exists');

  // If a NEWER or DIFFERENT local draft exists (t > reviewed_at), it MUST block direct-send
  h.localStorage.setItem(h.ctx.DRAFT_KEY, JSON.stringify({
    'ask-hist-1': { choice: '', note: '旧的一句补充', t: 3000 },
  }));
  h.ctx.ansPaintDirectPass(c.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), null, 'newer local draft after reviewed_at must block direct-send');

  // Restore cleared history -> direct-send works again and sends choice === '通过'
  h.localStorage.setItem(h.ctx.DRAFT_KEY, JSON.stringify({
    'ask-hist-1': { choice: '', note: '旧的一句补充', t: 1500 },
  }));
  h.ctx.ansPaintDirectPass(c.rec);
  assert.equal(passEl.getAttribute('data-direct-pass'), '1');
  passEl.dispatchEvent({ type: 'mousedown' });
  passEl.click();
  await new Promise((r) => setTimeout(r, 25));

  const sends = h.requests.filter((r) => r.intent === 'send' && r.id === 'ask-hist-1');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].choice, '通过');
});

test('read37: ordinary full acceptance「直接通过」remains intact and ordinary partial acceptance stays excluded', async () => {
  const h = createDirectHarness();
  const cAcc = h.addCard({ id: 'acc-keep-1', title: '普通验收保留测试' });
  const cAccPartial = h.addCard({ id: 'acc-keep-partial', title: '普通验收部分完成', doneState: 'partial', left: '还差收尾' });

  assert.equal(cAcc.rec.opts[0].el.getAttribute('data-direct-pass'), '1');
  assert.equal(cAcc.rec.opts[0].el.getAttribute('data-direct-pass-kind'), 'accept');
  assert.equal(cAcc.rec.opts[0].el.querySelector('b').textContent, '直接通过');

  assert.equal(cAccPartial.rec.opts[0].el.getAttribute('data-direct-pass'), null);
  assert.equal(cAccPartial.rec.opts[0].el.querySelector('b').textContent, '通过');

  cAcc.rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  cAcc.rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 25));
  const sends = h.requests.filter((r) => r.intent === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].id, 'acc-keep-1');
  assert.equal(sends[0].choice, '通过');
});

// confirm48: unified sent/badge/same-version-draft suppression + all positive approval one-click send
test('confirm48: ask-48aa00bb full scenario — consumed formal 通过 + stale same-version draft never resurfaces as 未发草稿, while genuine new draft is separated', async () => {
  const h = createDirectHarness();
  const { rec } = h.addCard({
    id: 'ask-48aa00bb',
    title: '示例卡回归',
    asked: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });

  // 1) Server has 13:53:40 formal 通过 (consumed 13:55:21) AND stale 13:56:48 same-version draft
  h.ctx.ANS['ask-48aa00bb'] = {
    choice: '通过',
    note: '',
    ts: '2026-12-16T13:53:40+08:00',
    sub: '2026-12-16T13:53:40+08:00',
    copied: '2026-12-16T13:55:21+08:00',
  };
  h.ctx.ANS_DRAFTS['ask-48aa00bb'] = {
    choice: '通过',
    note: '',
    ts: '2026-12-16T13:56:48+08:00',
  };
  h.ctx.ansPaintCard(rec, false);

  assert.equal(rec.cd.classList.contains('ans-done'), true, 'same-version stale draft must not strip ans-done');
  assert.equal(rec.cd.classList.contains('ans-draft'), false, 'same-version stale draft must not mark card as ans-draft');
  assert.equal(rec.opts[0].el.classList.contains('ans-on'), true);
  assert.equal(rec.opts[0].el.classList.contains('ans-on-copied'), true, 'option badge must reflect 已接手 from same source as footer');
  assert.equal(rec.discardBtn.hidden, true, 'discard draft button must stay hidden for same-version stale draft');
  assert.equal(rec.copied.textContent.includes('有未发新稿'), false);

  // Repeat click on「看过了」must NOT post intent=draft or duplicate intent=send
  const beforeReqs = h.requests.length;
  rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.requests.length, beforeReqs, 'repeat click on already-consumed same version must send 0 network requests');
  assert.equal(rec.opts[0].el.classList.contains('ans-on-copied'), true, 'badge must stay 已接手 after repeat click');
  assert.match(rec.hint.textContent, /同版本已被这条线收过/);

  // 2) Genuine new draft (user adds new note text) IS separated cleanly as unsent draft
  rec.note.value = '补充一个新排查点';
  rec.note.dispatchEvent({ type: 'input' });
  h.ctx.ansPaintCard(rec, true);
  assert.equal(rec.cd.classList.contains('ans-draft'), true, 'genuine new draft must mark ans-draft');
  assert.equal(rec.opts[0].el.classList.contains('ans-on-copied'), false, 'genuine new draft must show 未发草稿 on option');
  assert.equal(rec.opts[0].el.classList.contains('ans-on-sent'), false);
  assert.equal(rec.discardBtn.hidden, false, 'genuine new draft shows discard button');
  assert.match(rec.copied.textContent, /有未发新稿/);
});

test('confirm48: late_followup duplicate receipt with empty answers keeps option badge and footer strictly synced (never 未发草稿)', async () => {
  const h = createDirectHarness({
    fetchImpl: async (url, init) => {
      if (String(url).startsWith('/_answers')) {
        return { ok: true, status: 200, json: async () => ({ answers: {}, drafts: {} }) };
      }
      const body = JSON.parse((init && init.body) || '{}');
      h.requests.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          duplicate: true,
          late_followup: {
            handled: true,
            ok: true,
            duplicate: true,
            already_received: true,
            status: 'confirmed_same',
            delivery_status: 'already_received',
            row_ack: '48',
          },
          answers: {},
          drafts: {},
        }),
      };
    },
  });
  const { rec } = h.addCard({
    id: 'ask-lf-sync',
    title: '示例迟到同版回执同步',
    asked: true,
    options: [
      { label: '看过了', val: '通过' },
      { label: '没答到点上', val: '不通过' },
    ],
  });

  rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(h.requests.filter((r) => r.intent === 'send').length, 1);
  assert.equal(rec.opts[0].el.classList.contains('ans-on'), true);
  assert.equal(rec.opts[0].el.classList.contains('ans-on-sent'), true, 'late_followup exactSent option MUST have ans-on-sent (never bare 未发草稿)');
  assert.equal(rec.cd.classList.contains('ans-done'), true);
  assert.equal(rec.cd.classList.contains('ans-draft'), false);
  assert.match(rec.hint.textContent, /补充已送达.*同版已收，未重复提交/);

  // Clicking「看过了」again must NOT re-submit or flip option back to 未发草稿
  rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
  rec.opts[0].el.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.requests.length, 1, 'repeat click after late_followup duplicate must not POST again');
  assert.equal(rec.opts[0].el.classList.contains('ans-on-sent'), true);
  assert.equal(rec.cd.classList.contains('ans-draft'), false);

  // Typing new text after late_followup separates as genuine new draft
  rec.note.value = '再补一句新问题';
  rec.note.dispatchEvent({ type: 'input' });
  assert.equal(rec.opts[0].el.classList.contains('ans-on-sent'), false, 'new text after late_followup must separate from sent badge');
  assert.equal(rec.cd.classList.contains('ans-draft'), true);
});

test('confirm48: all positive approval-class options one-click send with existing text & finished images, while unsafe/ambiguous/negative/uploading stay blocked', async () => {
  const h = createDirectHarness();

  // Positive approval-class cards (including non-data-accept and non-first position)
  const positives = [
    { id: 'c48-agree', title: '分组方案确认', accept: false, options: ['同意', '不同意'], idx: 0, expectChoice: '同意', note: '按这个来' },
    { id: 'c48-split', title: '列表结构调整', accept: false, options: ['同意分开', '保持现状'], idx: 0, expectChoice: '同意分开', note: '' },
    { id: 'c48-confirm', title: '参数核对', accept: false, options: ['再改改', '确认'], idx: 1, expectChoice: '确认', note: '已核对 〔图:ev-1.png〕' },
    { id: 'c48-ok', title: '节奏确认', accept: false, options: ['可以', '不行'], idx: 0, expectChoice: '可以', note: '', atts: ['img-2.png'] },
    { id: 'c48-seen', title: '非验收提问看过了', accept: false, asked: true, options: [{ label: '看过了', val: '通过' }, { label: '没答到点上', val: '不通过' }], idx: 0, expectChoice: '通过', note: '顺带记一句' },
    { id: 'c48-pass', title: '普通卡通过', accept: false, options: ['通过', '不通过'], idx: 0, expectChoice: '通过', note: '' },
  ];

  for (const p of positives) {
    const { rec } = h.addCard(p);
    if (p.note) {
      rec.note.value = p.note;
      rec.note.dispatchEvent({ type: 'input' });
    }
    if (p.atts) rec.attachments = p.atts.slice();
    h.ctx.ansPaintDirectPass(rec);
    const optEl = rec.opts[p.idx].el;
    assert.equal(optEl.getAttribute('data-direct-pass'), '1', `${p.id} positive option must expose data-direct-pass`);
    optEl.dispatchEvent({ type: 'mousedown' });
    optEl.click();
    await new Promise((r) => setTimeout(r, 20));
  }

  const sends = h.requests.filter((r) => r.intent === 'send');
  assert.equal(sends.length, positives.length, 'each positive approval click must send exactly 1 request');
  assert.equal(sends[0].choice, '同意');
  assert.equal(sends[0].note, '按这个来');
  assert.equal(sends[1].choice, '同意分开');
  assert.equal(sends[2].choice, '确认');
  assert.equal(sends[2].note, '已核对 〔图:ev-1.png〕');
  assert.equal(sends[3].choice, '可以');
  assert.deepEqual(sends[3].attachments, ['img-2.png']);
  assert.equal(sends[4].choice, '通过');
  assert.equal(sends[4].note, '顺带记一句');
  assert.equal(sends[5].choice, '通过');

  // Ambiguous / conditional / fill-in / recommended-first / business-risk options must NEVER direct-send
  const blocked = [
    { id: 'c48-rec-first', title: '不要按首项或推荐猜', accept: false, options: ['方案A（推荐）', '方案B'] },
    { id: 'c48-cond', title: '合并节奏', accept: false, options: ['复审和测试通过再合并', '暂不合并'] },
    { id: 'c48-ambig', title: '检查策略', accept: false, options: ['先记录一周', '暂不增加检查'] },
    { id: 'c48-fill', title: '需要补填', accept: false, options: ['同意（需补填说明）', '不同意'] },
    { id: 'c48-money', title: '冲销两笔示例款', accept: false, options: ['同意', '暂不改表'] },
    { id: 'c48-install', title: '环境操作', accept: false, options: ['允许安装', '暂不安装'] },
    { id: 'c48-send-ext', title: '发给同事确认', accept: false, options: ['同意', '暂不发'] },
  ];
  const beforeBlocked = h.requests.filter((r) => r.intent === 'send').length;
  for (const b of blocked) {
    const { rec } = h.addCard(b);
    assert.equal(rec.opts[0].el.getAttribute('data-direct-pass'), null, `${b.id} must NOT direct-pass`);
    rec.opts[0].el.dispatchEvent({ type: 'mousedown' });
    rec.opts[0].el.click();
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.requests.filter((r) => r.intent === 'send').length, beforeBlocked, 'no blocked/ambiguous/risk option may direct-send');
});

test('confirm48: typing auto-selects「其他」+ blur starts draft save in flight -> 1 click on approval option sends immediately (not blocked into 2 clicks)', async () => {
  let resolveDraft;
  const h = createDirectHarness({
    fetchImpl: (url, init) => {
      if (String(url).startsWith('/_answers')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ answers: {}, drafts: {} }) });
      }
      const body = JSON.parse((init && init.body) || '{}');
      h.requests.push(body);
      if (body.intent === 'draft') {
        return new Promise((resolve) => {
          resolveDraft = () => resolve({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, answers: {}, drafts: { [body.id]: body } }),
          });
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          answers: { [body.id]: { choice: body.choice, note: body.note, ts: body.ts, sub: body.sub } },
          drafts: {},
        }),
      });
    },
  });

  const { rec } = h.addCard({
    id: 'c48-blur-race',
    title: '打字自动选其他+失焦存稿中点同意',
    accept: false,
    options: ['同意', '不同意'],
  });

  // 1) User types text + uploaded image token -> autoOther sets rec.pick = ''
  rec.note.focus();
  rec.note.value = '已核对数据 〔图:proof-48.png〕';
  rec.note.dispatchEvent({ type: 'input' });
  assert.equal(rec.pick, '', 'typing on plain card auto-selects 其他');
  assert.equal(rec.autoOther, true);

  // 2) Real browser sequence: mousedown on「同意」-> blur on textarea (fires draft save in flight!) -> click on「同意」
  const agreeEl = rec.opts[0].el;
  assert.equal(agreeEl.getAttribute('data-direct-pass'), '1', 'autoOther + typed text + uploaded image must keep 一点即发 armed');
  agreeEl.dispatchEvent({ type: 'mousedown' });
  rec.note.blur();
  await new Promise((r) => setTimeout(r, 10));
  // Draft save is now in-flight (rec.saving && rec.savingIntent === 'draft')
  assert.equal(rec.savingIntent, 'draft', 'blur must have triggered in-flight draft save');
  agreeEl.click();
  await new Promise((r) => setTimeout(r, 15));
  // Draft POST finishes on serialized ANS_CHAIN -> queued send POST fires immediately from the SAME 1 click (no 2nd click!)
  assert.ok(resolveDraft, 'blur draft POST should be in flight');
  resolveDraft();
  await new Promise((r) => setTimeout(r, 35));

  const sends = h.requests.filter((r) => r.intent === 'send');
  assert.equal(sends.length, 1, '1 click during in-flight blur draft save must send immediately without requiring a 2nd click');
  assert.equal(sends[0].choice, '同意');
  assert.equal(sends[0].note, '已核对数据 〔图:proof-48.png〕');
  assert.equal(rec.opts[0].el.classList.contains('ans-on-sent'), true, 'sent option badge must be 已发送');
});


test('confirm48: 已选同一通过草稿仅在用户主动再点后发送一次', async () => {
  const h=createDirectHarness();
  const {rec}=h.addCard({id:'resume-positive', title:'上次未发送', asked:true, options:[{label:'看过了',val:'通过'}]});
  rec.pick='通过';
  h.ctx.ansPaintDirectPass(rec);
  await h.flushTimers();
  assert.equal(h.requests.length,0);
  rec.opts[0].el.click();
  await h.flushTimers();
  assert.equal(h.requests.filter(p=>p.intent==='send').length,1);
});

test('confirm48: 标准阅读回执可确认历史事实，授权、动作请求仍不自动发', async () => {
  const h = createDirectHarness();
  for (const [id, title, extra, eligible] of [
    ['read-payment','已核对付款凭证',{},true],
    ['read-order','已查下单流程',{acceptTodo:'后续还有资料待看'},true],
    ['read-auth','已核对付款凭证',{auth:true},false],
    ['read-request','是否批准付款？',{},false],
  ]) {
    const {rec} = h.addCard({id,title,asked:true,...extra,options:[
      {label:'看过了',val:'通过',detail:'这个回答够了'}, {label:'没答到点上',val:'不通过'}]});
    assert.equal(rec.opts[0].el.getAttribute('data-direct-pass')==='1',eligible,id);
    rec.opts[0].el.click();
    await h.flushTimers();
    assert.equal(h.requests.filter(p=>p.intent==='send' && p.id===id).length,eligible?1:0,id);
  }
});

})();
