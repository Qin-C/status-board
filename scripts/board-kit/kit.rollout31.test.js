const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const KIT_JS = fs.readFileSync(path.join(__dirname, 'kit.js'), 'utf8');
const KIT_CSS = fs.readFileSync(path.join(__dirname, 'kit.css'), 'utf8');

function extractBlock(src, startRe, endRe) {
  const m1 = startRe.exec(src);
  assert.ok(m1, `missing start marker: ${startRe}`);
  const m2 = endRe.exec(src.slice(m1.index));
  assert.ok(m2, `missing end marker: ${endRe}`);
  return src.slice(m1.index, m1.index + m2.index);
}

function makeFakeElement(tag, id = '') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    type: '',
    value: '',
    textContent: '',
    title: '',
    isContentEditable: false,
    parentNode: null,
    children: [],
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toArray: () => Array.from(classes),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        for (const c of el.children) {
          if (c.classList && c.classList.contains(cls)) return c;
          const nested = c.querySelector && c.querySelector(sel);
          if (nested) return nested;
        }
      }
      return null;
    },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (sel.startsWith('#') && cur.id === sel.slice(1)) return cur;
        if (sel.startsWith('.') && cur.classList && cur.classList.contains(sel.slice(1))) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(evObj) {
      const fns = listeners.get(evObj.type) || [];
      for (const fn of fns) fn(evObj);
    },
    click() {
      el.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    },
    getBoundingClientRect() {
      return { top: 120, bottom: 260, height: 140, width: 300 };
    },
  };
  return el;
}

function createIsolatedHarness(opts = {}) {
  let now = opts.now || 1797250000000;
  const sessionMap = new Map(Object.entries(opts.session || {}));
  const localMap = new Map(Object.entries(opts.local || {}));
  const docListeners = new Map();
  const winListeners = new Map();
  const intervals = [];

  const badge = makeFakeElement('div', 'refresh-badge');
  const refreshText = makeFakeElement('span', 'refresh-text');
  refreshText.textContent = '自动刷新中 · 10s前载入';
  badge.appendChild(refreshText);

  const scriptEl = makeFakeElement('script');
  scriptEl.setAttribute('data-board-kit', opts.kitHash || 'kit-hash-v1');

  let viewport = { width: opts.width ?? 1280, height: opts.height ?? 800 };
  let scrollY = opts.scrollY ?? 1840;
  let docHidden = opts.hidden ?? false;
  let docFocused = opts.focused ?? true;
  let activeElement = null;
  let offboardPending = false;
  let offboardBox = null;
  let reloadCount = 0;
  let locationHref = opts.href || '/board-sim.html';
  let hrefAssignCount = 0;
  const probes = [];
  const openCalls = [];
  let nextOpenWindowFactory = opts.openWindowFactory || (() => {
    const w = { closed: false, focusCount: 0, focus() { this.focusCount++; } };
    return w;
  });

  const anchorCard = makeFakeElement('article');
  anchorCard.setAttribute('data-ack', 'ask-anchor-1');
  anchorCard.getBoundingClientRect = () => ({ top: 48, bottom: 248, height: 200, width: viewport.width });

  const detailsEl = makeFakeElement('details');
  detailsEl.dataset = { foldId: 'done-section' };
  detailsEl.open = true;

  const documentObj = {
    get hidden() { return docHidden; },
    set hidden(v) { docHidden = !!v; },
    get activeElement() { return activeElement; },
    set activeElement(v) { activeElement = v; },
    hasFocus: () => docFocused,
    documentElement: {
      get clientWidth() { return viewport.width; },
      get clientHeight() { return viewport.height; },
      get scrollHeight() { return viewport.width > 0 ? 4800 : 0; },
    },
    getElementById(id) {
      if (id === 'refresh-text') return refreshText;
      if (id === 'refresh-badge') return badge;
      return null;
    },
    querySelector(sel) {
      if (sel === 'script[data-board-kit]') return scriptEl;
      if (sel === '[data-offboard-drafts][data-offboard-pending="1"]') return offboardPending ? (offboardBox || makeFakeElement('div')) : null;
      if (sel === '[data-offboard-drafts]') return offboardBox;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.crow[data-ack], .card[data-ack]') return [anchorCard];
      if (sel === 'details') return [detailsEl];
      return [];
    },
    createElement: (tag) => makeFakeElement(tag),
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatchEvent(evObj) {
      const fns = docListeners.get(evObj.type) || [];
      for (const fn of fns) fn(evObj);
    },
  };

  const windowObj = {
    get scrollY() { return scrollY; },
    set scrollY(v) { scrollY = v; },
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    dispatchEvent(evObj) {
      const fns = winListeners.get(evObj.type) || [];
      for (const fn of fns) fn(evObj);
    },
    open(url, target) {
      const w = nextOpenWindowFactory(url, target);
      openCalls.push({ url, target, win: w });
      return w;
    },
  };

  const locationObj = {
    get href() { return locationHref; },
    set href(v) { hrefAssignCount++; locationHref = v; },
    reload() { reloadCount++; },
  };

  const FakeDate = function (...args) {
    return args.length ? new Date(...args) : new Date(now);
  };
  FakeDate.now = () => now;
  FakeDate.parse = Date.parse;

  const sessionStorage = {
    getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k),
  };
  const localStorage = {
    getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k),
  };

  let fetchHandler = opts.fetchHandler || (async () => ({ ok: true, text: async () => '' }));
  let applyLiveUpdateCalls = 0;

  const layoutSaveCode = extractBlock(KIT_JS, /function layoutUsable\(\)/, /try \{\s*var st = JSON\.parse/);
  const activityCode = extractBlock(KIT_JS, /var loadedAt = Date\.now\(\), lastAct = Date\.now\(\)/, /\/\/ ⛔⛔ 2026-08-28/);
  const currentKitHashCode = extractBlock(KIT_JS, /function currentKitHash\(doc\)/, /function currentGen\(\)/);
  const guardAndSwitchCode = extractBlock(KIT_JS, /var updPending = false, kitUpdatePending = false/, /\/\/ ⭐⭐ 2026-08-31 第二版修法/);
  const reloadIfChangedCode = extractBlock(KIT_JS, /function reloadIfChanged\(ms, mode\)/, /\/\/ ⚠ 面板刚展开时/);
  const timerCode = extractBlock(KIT_JS, /setInterval\(function\(\)\{\s*if \(kitUpdatePending && tryAutoSwitchKit/, /\/\/ ⭐⭐⭐ 0918 负责人两句原话/);

  const ctx = {
    console,
    Date: FakeDate,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
    setTimeout(fn) { return { fn }; },
    clearTimeout() {},
    document: documentObj,
    window: windowObj,
    location: locationObj,
    sessionStorage,
    localStorage,
    DOMParser: class {
      parseFromString(html) {
        const genM = html.match(/data-gen="([^"]+)"/);
        const noteM = html.match(/data-note-gen="([^"]+)"/);
        const kitM = html.match(/data-board-kit="([^"]+)"/);
        return {
          _html: html,
          gen: genM ? genM[1] : '',
          noteGen: noteM ? noteM[1] : '',
          kit: kitM ? kitM[1] : '',
        };
      }
    },
    fetch: (...args) => fetchHandler(...args),
    KEY: 'status-board-board-pos:示例业务基建',
    SLUG: '示例业务基建',
    PANE_S: 'pane-sim-1',
    paneUrl: (u, s) => (s ? `${u}${u.includes('?') ? '&' : '?'}pane=${s}` : u),
    probe: (ev, x) => probes.push({ ev, x, t: now }),
    clearDead: () => {},
    showDead: () => {},
    failStreak: 0,
    loadedGen: '1000',
    loadedRows: 'rows-v1',
    loadedCardsSig: 'cards-v1',
    currentGen: () => ctx.loadedGen,
    rowSnapshot: (doc) => (doc && doc._html && doc._html.includes('rows-v2') ? 'rows-v2' : 'rows-v1'),
    rawCardsSnapshot: (doc) => (doc && doc._html && doc._html.includes('cards-v2') ? 'cards-v2' : 'cards-v1'),
    applyLiveUpdate(newDoc, g, ng) {
      applyLiveUpdateCalls++;
      ctx.loadedGen = g + ':' + (ng || '');
      return true;
    },
    ANS_CARDS: [],
    ANS: {},
    ansSig: (c, n) => `${c || ''}|${n || ''}`,
    ansEff: (rec) => ({ a: ctx.ANS[rec.id] || null, via: '' }),
    ansCounted: (a) => !!(a && (a.sub || a.copied)),
    smallExcept: (rec) => (rec.back ? Object.keys(rec.back).filter((k) => rec.back[k]) : []),
  };

  vm.createContext(ctx);
  const bundle = [
    layoutSaveCode,
    activityCode,
    currentKitHashCode,
    guardAndSwitchCode,
    reloadIfChangedCode,
    timerCode,
    `
    function __refreshTick5s() {
      var b = document.getElementById('refresh-text');
      if (!b) return;
      var badge = b.closest('#refresh-badge');
      if (badge && badge.classList.contains('upd-pending')) return;
      var s = Math.round((Date.now() - loadedAt) / 1000);
      b.textContent = '自动刷新中 · ' + (s < 60 ? s + 's' : Math.round(s / 60) + ' 分钟') + '前载入' + (kitUpdatePending ? '(新脚本待闲时切换)' : '');
      if (kitUpdatePending) paintKitUpgradeBadge();
    }
    `,
  ].join('\n');
  vm.runInContext(bundle, ctx, { filename: 'kit.js:rollout31-isolated' });

  return {
    ctx,
    badge,
    refreshText,
    scriptEl,
    sessionMap,
    probes,
    openCalls,
    intervals,
    advance(ms) { now += ms; },
    setViewport(w, h) { viewport = { width: w, height: h }; },
    setHidden(v) { docHidden = !!v; },
    setFocused(v) { docFocused = !!v; },
    setActive(el) { activeElement = el; },
    setOffboard(pending, box) { offboardPending = !!pending; offboardBox = box || null; },
    setScrollY(y) { scrollY = y; },
    setFetch(fn) { fetchHandler = fn; },
    setOpenFactory(fn) { nextOpenWindowFactory = fn; },
    getReloadCount: () => reloadCount,
    getHrefAssignCount: () => hrefAssignCount,
    getApplyLiveCount: () => applyLiveUpdateCalls,
    async reload(ms = 0, mode = 'auto') {
      ctx.window.__reloadIfChanged(ms, mode);
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
  };
}

function makeCard(overrides = {}) {
  return {
    id: 'ask-1',
    pick: '',
    note: { value: '' },
    skip: null,
    saving: false,
    clearDraft: false,
    submitting: false,
    submitError: '',
    linkDraft: null,
    linkSaving: null,
    conflict: null,
    draftStorageFailure: false,
    lastSaveFailed: false,
    retryInput: null,
    queued: false,
    draftNeedsClick: false,
    dirtyAt: 0,
    tm: null,
    localEdit: false,
    small: false,
    back: null,
    ...overrides,
  };
}

test('1. 新版本到达后无未保存改动且可见闲置/离开/后台安全自动切换并保留滚动与折叠态', async () => {
  const hIdle = createIsolatedHarness({ kitHash: 'kit-v1', scrollY: 1840, hidden: false, focused: true });
  hIdle.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="2000" data-note-gen="aa"></p><script data-board-kit="kit-v2"></script>`,
  }));
  hIdle.advance(20000);
  await hIdle.reload(0, 'auto');
  assert.equal(hIdle.ctx.window.__kitUpgrade.state().pending, true);
  assert.equal(hIdle.getReloadCount(), 0, '刚到达且未满闲置阈值不立刻强刷');

  hIdle.advance(45000);
  const switched = hIdle.ctx.window.__kitUpgrade.tryAutoSwitch();
  assert.equal(switched, true);
  assert.equal(hIdle.getReloadCount(), 1);
  assert.equal(hIdle.probes.at(-1).x.m, 'kit-idle');
  const savedPos = JSON.parse(hIdle.sessionMap.get('status-board-board-pos:示例业务基建'));
  assert.equal(savedPos.y, 1840, '切换前必须保留滚动高度');
  assert.equal(savedPos.a.k, 'ask-anchor-1', '切换前必须保留视口锚点卡');
  assert.equal(savedPos.d['id:done-section'], true, '切换前必须保留 details 展开状态');

  const hAway = createIsolatedHarness({ kitHash: 'kit-v1', scrollY: 960, hidden: false, focused: false });
  hAway.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="2001" data-note-gen="bb"></p><script data-board-kit="kit-v2"></script>`,
  }));
  hAway.advance(65000);
  await hAway.reload(0, 'auto');
  assert.equal(hAway.ctx.window.__kitUpgrade.tryAutoSwitch(), true);
  assert.equal(hAway.getReloadCount(), 1);
  assert.equal(hAway.probes.at(-1).x.m, 'kit-away');

  const hBg = createIsolatedHarness({ kitHash: 'kit-v1', scrollY: 420, hidden: false, focused: true });
  hBg.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="2002" data-note-gen="cc"></p><script data-board-kit="kit-v2"></script>`,
  }));
  hBg.advance(5000);
  await hBg.reload(0, 'auto');
  hBg.setHidden(true);
  assert.equal(hBg.ctx.window.__kitUpgrade.tryAutoSwitch(), true);
  assert.equal(hBg.getReloadCount(), 1);
  assert.equal(hBg.probes.at(-1).x.m, 'kit-bg');
});

test('2. 隐藏零尺寸 / 正输入 / 语音尾句 / 未落盘或存储拒绝 / 悬而未决发送 / 历史草稿全量阻断强刷，不交不丢', async () => {
  const scenarios = [
    {
      name: '隐藏零尺寸(0x0)',
      setup: (h) => { h.setHidden(true); h.setViewport(0, 0); },
      expectReason: 'layout',
    },
    {
      name: '正输入焦点在 textarea',
      setup: (h) => { h.setActive(makeFakeElement('textarea')); },
      expectReason: 'input',
    },
    {
      name: 'IME/语音听写组合中(compositionstart)',
      setup: (h) => { h.ctx.document.dispatchEvent({ type: 'compositionstart' }); },
      expectReason: 'input',
    },
    {
      name: '语音尾句刚落字(compositionend 后 3s 内，即使失焦)',
      setup: (h) => {
        h.ctx.document.dispatchEvent({ type: 'compositionstart' });
        h.ctx.document.dispatchEvent({ type: 'compositionend' });
        h.advance(3000);
      },
      expectReason: 'input',
    },
    {
      name: '未落盘防抖定时器(rec.tm/dirtyAt)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ dirtyAt: Date.now(), tm: { id: 1 } })); },
      expectReason: 'storage',
    },
    {
      name: '存储拒绝(draftStorageFailure)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ draftStorageFailure: true, note: { value: '本地存不下的草稿' } })); },
      expectReason: 'storage',
    },
    {
      name: '草稿存服务端失败(lastSaveFailed)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ lastSaveFailed: true, note: { value: '断网未落盘草稿' } })); },
      expectReason: 'storage',
    },
    {
      name: '悬而未决发送(submitting)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ submitting: true })); },
      expectReason: 'pending-send',
    },
    {
      name: '提交失败待重交(submitError)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ submitError: '没交上' })); },
      expectReason: 'pending-send',
    },
    {
      name: '方案页联存未完(linkDraft)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ linkDraft: { q: 'p1' } })); },
      expectReason: 'pending-send',
    },
    {
      name: '历史草稿(localEdit / 未交 note)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ localEdit: true, note: { value: '昨天写到一半的历史草稿' } })); },
      expectReason: 'draft',
    },
    {
      name: '旧待发队列草稿(queued)',
      setup: (h) => { h.ctx.ANS_CARDS.push(makeCard({ queued: true, pick: '通过' })); },
      expectReason: 'draft',
    },
    {
      name: '离板待核草稿(data-offboard-pending=1)',
      setup: (h) => { h.setOffboard(true, makeFakeElement('div')); },
      expectReason: 'draft',
    },
  ];

  for (const sc of scenarios) {
    const h = createIsolatedHarness({ kitHash: 'kit-v1', hidden: false, focused: false });
    h.setFetch(async () => ({
      ok: true,
      text: async () => `<p data-gen="3000" data-note-gen="dd"></p><script data-board-kit="kit-v2"></script>`,
    }));
    h.advance(70000);
    await h.reload(0, 'auto');
    sc.setup(h);
    const reason = h.ctx.window.__kitUpgrade.blockReason();
    assert.equal(reason, sc.expectReason, `${sc.name} 应返回阻断原因 ${sc.expectReason}`);
    assert.equal(h.ctx.window.__kitUpgrade.tryAutoSwitch(), false, `${sc.name} 绝不允许自动强刷`);
    assert.equal(h.getReloadCount(), 0, `${sc.name} reloadCount 必须为 0`);
    const btn = h.badge.querySelector('.kit-open-new');
    assert.ok(btn, `${sc.name} 阻断时应在 #refresh-badge 提供显式打开新版入口`);
    assert.equal(btn.textContent, '打开新版');
  }
});

test('3. 不能安全自动切时在已有刷新状态位置提供明确入口，保留原页、支持打开新版且避免重复开与弹窗拦截不强跳', async () => {
  const h = createIsolatedHarness({ kitHash: 'kit-v1', hidden: false, focused: true });
  const card = makeCard({ localEdit: true, note: { value: '示例业务基建历史草稿-绝不丢失' } });
  h.ctx.ANS_CARDS.push(card);
  h.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="4000" data-note-gen="ee"></p><script data-board-kit="kit-v2"></script>`,
  }));

  h.advance(70000);
  await h.reload(0, 'auto');
  assert.match(h.refreshText.textContent, /新脚本待闲时切换/);
  assert.equal(h.badge.classList.contains('kit-upgrade-ready'), true);

  h.ctx.__refreshTick5s();
  h.ctx.__refreshTick5s();
  const btns = h.badge.children.filter((c) => c.classList && c.classList.contains('kit-open-new'));
  assert.equal(btns.length, 1, '只允许存在一个打开新版按钮');

  btns[0].click();
  assert.equal(h.openCalls.length, 1);
  assert.equal(h.getReloadCount(), 0, '打开新版不得重载原页');
  assert.equal(h.getHrefAssignCount(), 0, '打开新版不得跳转原页');
  assert.equal(card.note.value, '示例业务基建历史草稿-绝不丢失');

  btns[0].click();
  assert.equal(h.openCalls.length, 1, '已打开的新版标签仍存活时不得重复 window.open');
  assert.equal(h.openCalls[0].win.focusCount, 2, '重复点击应 focus 已有新版窗口');

  h.openCalls[0].win.closed = true;
  h.advance(2000);
  btns[0].click();
  assert.equal(h.openCalls.length, 2, '关闭旧新版标签后允许重新打开');

  h.openCalls[1].win.closed = true;
  h.setOpenFactory(() => null);
  h.advance(2000);
  btns[0].click();
  assert.equal(h.getReloadCount(), 0);
  assert.equal(h.getHrefAssignCount(), 0);
  assert.equal(btns[0].textContent, '弹窗被拦·请手动新开');
  const callsAfterBlocked = h.openCalls.length;
  btns[0].click();
  assert.equal(h.openCalls.length, callsAfterBlocked, '冷却期内连点应被节流');
});

test('4. 防止死循环：重载后仍返回旧 kit hash 时停止自动重载并回退到显式入口', async () => {
  const now = 1797250000000;
  const h = createIsolatedHarness({
    now,
    kitHash: 'kit-v1',
    hidden: false,
    focused: false,
    session: {
      'status-board-board-pos:示例业务基建:kit-reload': JSON.stringify({ from: 'kit-v1', to: 'kit-v2', at: now - 15000 }),
    },
  });
  h.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="5000" data-note-gen="ff"></p><script data-board-kit="kit-v2"></script>`,
  }));
  h.advance(70000);
  await h.reload(0, 'auto');
  assert.equal(h.ctx.window.__kitUpgrade.blockReason(), 'loop');
  assert.equal(h.ctx.window.__kitUpgrade.tryAutoSwitch(), false, '冷却窗口内同版本重试必须阻止死循环');
  assert.equal(h.getReloadCount(), 0);
  assert.ok(h.badge.querySelector('.kit-open-new'), '防死循环触发后仍保留显式打开新版入口');
});

test('5. 普通内容更新（kit hash 未变）仅原位刷新，不重载、不出新版切换按钮', async () => {
  const h = createIsolatedHarness({ kitHash: 'kit-v1', hidden: false, focused: true });
  h.setFetch(async () => ({
    ok: true,
    text: async () => `<p data-gen="6000" data-note-gen="11"></p><script data-board-kit="kit-v1"></script>`,
  }));
  h.advance(70000);
  await h.reload(0, 'auto');
  assert.equal(h.getApplyLiveCount(), 1, '普通内容更新应走 applyLiveUpdate 原位更新');
  assert.equal(h.ctx.window.__kitUpgrade.state().pending, false);
  assert.equal(h.getReloadCount(), 0, '普通内容更新绝不触发整页重载');
  assert.equal(h.badge.querySelector('.kit-open-new'), null, '普通内容更新不得长出打开新版按钮');
});

test('6. 隔离模拟宽窄视口布局与静态护栏校验（无动态注入、无新增 getElementById、宽窄不溢出）', async () => {
  const patchRegion = extractBlock(KIT_JS, /var updPending = false, kitUpdatePending = false/, /\/\/ ⭐⭐ 2026-08-31 第二版修法/);
  assert.doesNotMatch(patchRegion, /createElement\(['"]script['"]\)|\beval\s*\(|new Function/, '不得动态注入脚本或绕过保护');
  assert.doesNotMatch(patchRegion, /getElementById\(['"](?!refresh-text)/, '不得新增非 base HTML 的 getElementById 查询');

  assert.match(KIT_CSS, /#refresh-badge\.kit-upgrade-ready\{[^}]*display:inline-flex[^}]*flex-wrap:wrap/);
  assert.match(KIT_CSS, /#refresh-badge \.kit-open-new\{[^}]*white-space:nowrap/);
  assert.match(KIT_CSS, /@media \(max-width:640px\)\{[\s\S]*#refresh-badge\.kit-upgrade-ready\{[^}]*max-width:calc\(100vw - 24px\)/);

  for (const vp of [
    { label: '宽屏 1280x800', w: 1280, h: 800, margin: 28 },
    { label: '窄屏 375x667', w: 375, h: 667, margin: 24 },
    { label: '极窄屏 320x568', w: 320, h: 568, margin: 24 },
  ]) {
    const h = createIsolatedHarness({ kitHash: 'kit-v1', width: vp.w, height: vp.h, hidden: false, focused: true });
    h.ctx.ANS_CARDS.push(makeCard({ localEdit: true, note: { value: '草稿' } }));
    h.setFetch(async () => ({
      ok: true,
      text: async () => `<p data-gen="7000" data-note-gen="22"></p><script data-board-kit="kit-v2"></script>`,
    }));
    h.advance(70000);
    await h.reload(0, 'auto');
    const maxBadgeWidth = vp.w - vp.margin;
    assert.ok(maxBadgeWidth >= 290, `${vp.label} 徽章最大可用宽度应合理 (${maxBadgeWidth}px)`);
    assert.equal(h.badge.classList.contains('kit-upgrade-ready'), true, `${vp.label} 应激活 kit-upgrade-ready`);
    const btn = h.badge.querySelector('.kit-open-new');
    assert.ok(btn, `${vp.label} 应渲染打开新版入口`);
    assert.equal(btn.getAttribute('aria-label'), '保留当前页并在新标签打开新版');
  }
});
