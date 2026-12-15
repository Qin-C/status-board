'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const kitSource = fs.readFileSync(path.join(__dirname,'kit.js'),'utf8');
class FakeClassList {
  constructor() {
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  contains(name) {
    return this._set.has(name);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) { this._set.delete(name); return false; }
      this._set.add(name); return true;
    }
    if (force) this._set.add(name);
    else this._set.delete(name);
    return !!force;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = '';
    this.children = [];
    this.parentNode = null;
    this.attrs = Object.create(null);
    this.classList = new FakeClassList();
    this.listeners = Object.create(null);
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.open = false;
    this.type = '';
    this.rows = 0;
    this.placeholder = '';
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v == null ? '' : v);
    this.children = [];
  }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
  }
  get nextSibling() {
    return this.nextElementSibling;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'id') this.id = String(v);
  }
  getAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attrs, k);
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev.type;
    const payload = typeof ev === 'string' ? { type, preventDefault() {} } : ev;
    for (const fn of (this.listeners[type] || [])) fn.call(this, payload);
  }
  click() {
    if (this.tagName === 'BUTTON' && this.disabled) return;
    this.dispatchEvent('click');
  }
  _matchesOne(sel) {
    const parts = sel.match(/([a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g) || [];
    if (!parts.length) return false;
    for (const part of parts) {
      if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('[')) {
        const inner = part.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!this.hasAttribute(inner)) return false;
        } else {
          const k = inner.slice(0, eq);
          const want = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
          if (this.getAttribute(k) !== want) return false;
        }
      } else {
        if (this.tagName !== part.toUpperCase()) return false;
      }
    }
    return true;
  }
  _matches(selector) {
    return selector.split(',').some(group => {
      const tokens = group.trim().split(/\s+/);
      if (!this._matchesOne(tokens[tokens.length - 1])) return false;
      let cur = this.parentNode;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !cur._matchesOne(tokens[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    });
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = node => {
      for (const ch of node.children) {
        if (ch._matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createHarness({ draftsOwn = {}, ans = {}, orphanState = {} } = {}) {
  const root = new FakeElement('main');
  const zoneWant = new FakeElement('div');
  zoneWant.id = 'zone-要你的';
  zoneWant.classList.add('zone');
  const zoneNext = new FakeElement('div');
  zoneNext.id = 'zone-下段';
  zoneNext.classList.add('zone');
  root.appendChild(zoneWant);
  root.appendChild(zoneNext);

  const document = {
    activeElement: null,
    createElement: tag => new FakeElement(tag),
    getElementById: id => (id === 'zone-要你的' ? zoneWant : null),
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
  };

  const localDraftStore = Object.create(null);
  const sendCalls = [];

  const ctx = {
    document,
    ANS_PAGE: 'main.html',
    ANS: structuredClone(ans),
    ANS_OWN: structuredClone(ans),
    ANS_P: {},
    ANS_DRAFTS_OWN: structuredClone(draftsOwn),
    ANS_DRAFTS: structuredClone(draftsOwn),
    ANS_DRAFTS_P: {},
    ORPHAN_STATE: structuredClone(orphanState),
    draftPageId: pg => pg || 'main.html',
    draftNormText: s => String(s || '').replace(/\r\n?/g, '\n').trim(),
    draftExtractOpts: d => (Array.isArray(d && d.opts) ? d.opts : []),
    draftExtractAtts: () => [],
    draftAll: pg => structuredClone(localDraftStore[pg || 'main.html'] || {}),
    draftPut: (map, pg) => { localDraftStore[pg || 'main.html'] = structuredClone(map); },
    draftReadJsonMap: () => ({}),
    draftSettledKey: pg => 'settled:' + (pg || 'main.html'),
    draftVersionsMatch(a, b, ignoreChoice) {
      if (!a || !b) return false;
      const nA = String(a.note || '').replace(/\r\n?/g, '\n').trim();
      const nB = String(b.note || '').replace(/\r\n?/g, '\n').trim();
      if (nA !== nB) return false;
      if (!ignoreChoice && String(a.choice || '') !== String(b.choice || '')) return false;
      return true;
    },
    ansSubbed: a => !!(a && a.sub),
    ansWhen: iso => String(iso || '').slice(11, 16),
    ansEl(tag, text) {
      const el = document.createElement(tag);
      if (text !== undefined) el.textContent = text;
      return el;
    },
    offboardSendDraft(pg, entry) {
      sendCalls.push({ pg, entry: structuredClone(entry) });
      return Promise.resolve(true);
    },
  };

  vm.createContext(ctx);
  const fns = [
    'offboardSrvAnswer',
    'offboardIsConfirmedSame',
    'ansOrphans',
    'ansConflictNorm',
    'ansConflictIsOlderShorter',
    'ansPickRecoverableConflicts',
    'ansConflictRecoverLabel',
  ];
  for (const name of fns) {
    const m = kitSource.match(new RegExp('\\n  function ' + name + '\\(.*?\\n  \\}\\n', 's'));
    assert.ok(m, 'missing function ' + name);
    vm.runInContext(m[0], ctx, { filename: 'kit.js' });
  }
  const offBlock = kitSource.match(/\n  var OFFBOARD_CONFLICT_RECOVER_STATE = \{\};.*?\n  function ansMarkConflict\(/s);
  assert.ok(offBlock, 'missing offboard recovery block');
  vm.runInContext(offBlock[0].replace(/\n  function ansMarkConflict\($/, '\n'), ctx, { filename: 'kit.js' });

  return { ctx, root, document, sendCalls, localDraftStore };
}

function isInsideCollapsedDetails(node, stopAt) {
  let cur = node.parentNode;
  while (cur && cur !== stopAt) {
    if (cur.tagName === 'DETAILS' && !cur.open) return true;
    cur = cur.parentNode;
  }
  return false;
}

test('六项默认折叠：仅含source=send头标发送失败，展开后完整20字失败稿默认可见且不可误发8字，保留所有版本且不自动提交或改写', () => {
  const short8 = '旧短稿八个字啊吧'; // 8 chars
  const fail20 = '这是一条二十字的完整发送失败冲突草稿内容'; // 20 chars
  const mid12 = '中间编辑十二字草稿版本啊'; // 12 chars
  assert.equal(short8.length, 8);
  assert.equal(fail20.length, 20);

  const draftsOwn = {
    'ask-send-fail': {
      note: short8,
      ts: '2026-12-14T10:00:00+08:00',
      source: 'draft',
      conflicts: [
        { source: 'send', note: fail20, ts: '2026-12-14T10:05:00+08:00' },
        { source: 'draft', note: mid12, ts: '2026-12-14T10:03:00+08:00' },
      ],
    },
    'ask-edit-only': {
      note: short8,
      ts: '2026-12-14T10:00:00+08:00',
      source: 'draft',
      conflicts: [
        { source: 'draft', note: fail20, ts: '2026-12-14T10:05:00+08:00' },
      ],
    },
    'ask-handled-send': {
      note: short8,
      ts: '2026-12-14T10:00:00+08:00',
      source: 'draft',
      conflicts: [
        { source: 'send', note: fail20, ts: '2026-12-14T10:06:00+08:00' },
      ],
    },
  };

  const sixItems = [
    { id: 'ask-send-fail', page: 'main.html', fromServerDraft: true, d: { q: '题1-发送冲突', note: short8, t: Date.parse('2026-12-14T10:00:00+08:00') } },
    { id: 'ask-edit-only', page: 'main.html', fromServerDraft: true, d: { q: '题2-仅编辑冲突', note: short8, t: Date.parse('2026-12-14T10:00:00+08:00') } },
    { id: 'ask-handled', page: 'main.html', fromServerUnpicked: true, handledTopic: true, d: { q: '题3-原题已接手', note: '已接手原题的草稿' } },
    { id: 'ask-handled-send', page: 'main.html', fromServerUnpicked: true, handledTopic: true, d: { q: '题4-原题已接手且发失败', note: short8 } },
    { id: 'ask-unsent-saved', page: 'main.html', fromServerUnpicked: true, d: { q: '题5-服务端未发', note: '没发的服务端草稿' } },
    { id: 'ask-unsent-local', page: 'main.html', d: { q: '题6-本地未发', note: '没发的本地草稿' } },
  ];

  const { ctx, root, sendCalls } = createHarness({ draftsOwn });
  ctx.ansOrphans(sixItems);

  const box = root.querySelector('details[data-offboard-drafts]');
  assert.ok(box, '应渲染已撤题折叠容器');
  assert.equal(box.open, false, '六项必须默认折叠');
  assert.equal(box.querySelectorAll('.ans-orphan').length, 6, '六项全部保留');
  assert.equal(sendCalls.length, 0, '渲染绝不自动提交');

  const summaryText = box.querySelector('summary').textContent;
  assert.match(summaryText, /已收起问题的草稿（6）/);
  assert.match(summaryText, /发送失败 2 条/, '仅两条含 source=send 计入发送失败');
  assert.match(summaryText, /原题已接手 2 件/, '区分原题已接手数量');

  // 展开折叠区
  box.open = true;

  // 1) 含 source=send 的已撤题：头标发送失败 + 完整20字默认可见 + 不可误发8字 + 保留所有版本
  const rowSend = box.querySelector('[data-offboard-id="ask-send-fail"]');
  assert.ok(rowSend);
  const headSend = rowSend.querySelector('.ans-orphan-head').textContent;
  assert.match(headSend, /发送失败/);
  assert.doesNotMatch(headSend, /原题已接手/);

  const panelSend = rowSend.querySelector('[data-conflict-recover-offboard="1"]');
  assert.ok(panelSend);
  assert.equal(panelSend.getAttribute('data-conflict-recover-locked'), '1');
  assert.equal(panelSend.querySelector('[data-conflict-recover-dismiss]'), null, '锁定旧短稿时不可直接暂不恢复隐藏失败稿');

  const pre0 = panelSend.querySelector('[data-conflict-recover-item="0"]');
  assert.ok(pre0, '完整失败稿节点存在');
  assert.equal(isInsideCollapsedDetails(pre0, box), false, '展开后完整失败稿必须默认可见（不在二次折叠内）');
  assert.ok(pre0.textContent.includes(fail20), '完整20字失败稿全文可见');

  // 保留所有版本：8字仍在编辑框未被自动改写；12字在“查看其他版本”内；服务端 conflicts 未被删改
  const taSend = rowSend.querySelector('textarea.ans-note');
  assert.equal(taSend.value, short8, '绝不自动改写原编辑框8字旧短稿');
  const othersDet = panelSend.querySelector('details[data-conflict-recover-others="1"]');
  assert.ok(othersDet, '其他冲突版本折叠保留');
  assert.ok(othersDet.textContent.includes(mid12), '12字中间版本完整保留');
  assert.equal(ctx.ANS_DRAFTS_OWN['ask-send-fail'].conflicts.length, 2, '服务端冲突列表全部保留');

  // 不可误发8字：按钮禁用 + 直接点击不发 + 仅加空格也不解锁
  const sendBtn = rowSend.querySelector('[data-offboard-send="1"]');
  assert.equal(sendBtn.disabled, true, '8字旧短稿禁止直接发送');
  assert.equal(sendBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(rowSend.getAttribute('data-stale-draft-locked'), '1');
  sendBtn.click();
  sendBtn.dispatchEvent('click'); // 即使绕过 disabled 直接触发 click 事件也必须被拦截
  assert.equal(sendCalls.length, 0, '点击发送不得误发8字旧短稿');

  taSend.value = short8 + '   ';
  taSend.dispatchEvent('input');
  assert.equal(sendBtn.disabled, true, '仅增删空白仍视为8字旧短稿，不可解锁误发');
  sendBtn.dispatchEvent('click');
  assert.equal(sendCalls.length, 0, '增删空白后仍不可误发8字');

  // 点击“填回编辑框”恢复20字：仅填回并解锁，绝不自动提交
  const fillBtn = panelSend.querySelector('[data-conflict-recover-fill="0"]');
  fillBtn.click();
  assert.equal(taSend.value, fail20, '点填回后编辑框载入完整20字失败稿');
  assert.equal(sendBtn.disabled, false, '填回20字后允许用户核对并手动发送');
  assert.equal(rowSend.getAttribute('data-stale-draft-locked'), null);
  assert.equal(sendCalls.length, 0, '填回后绝不自动提交');

  // 2) 仅编辑（source=draft）不能标发送失败，不锁发送，保留所有版本
  const rowEdit = box.querySelector('[data-offboard-id="ask-edit-only"]');
  assert.doesNotMatch(rowEdit.querySelector('.ans-orphan-head').textContent, /发送失败/);
  assert.equal(rowEdit.querySelector('[data-offboard-send-fail]'), null);
  const panelEdit = rowEdit.querySelector('[data-conflict-recover-offboard="1"]');
  assert.ok(panelEdit);
  assert.doesNotMatch(panelEdit.querySelector('.ans-draft-diff-t').textContent, /发送失败|发送没成功/);
  assert.ok(panelEdit.textContent.includes(fail20), '仅编辑冲突的20字版本同样完整保留');
  assert.equal(rowEdit.querySelector('[data-offboard-send="1"]').disabled, false, '仅编辑冲突不锁发送按钮');

  // 3) 区分原题已接手与没发
  assert.equal(box.querySelector('[data-offboard-id="ask-handled"] .ans-orphan-head').textContent, '原题已接手 · 草稿未发');
  assert.equal(box.querySelector('[data-offboard-id="ask-handled-send"] .ans-orphan-head').textContent, '原题已接手 · 发送失败');
  assert.equal(box.querySelector('[data-offboard-id="ask-unsent-saved"] .ans-orphan-head').textContent, '未发送');
  assert.equal(box.querySelector('[data-offboard-id="ask-unsent-local"] .ans-orphan-head').textContent, '未发草稿');

  // 4) 填回后重绘：已恢复的项不再计入发送失败，且折叠展开状态维持
  ctx.ansOrphans(sixItems);
  const boxAfter = root.querySelector('details[data-offboard-drafts]');
  assert.equal(boxAfter.open, true);
  assert.match(boxAfter.querySelector('summary').textContent, /发送失败 1 条/);
});

test('仅编辑冲突（无source=send）时折叠头与行头均不得出现发送失败', () => {
  const short8 = '旧短稿八个字吧';
  const edit20 = '这是仅编辑产生的二十字草稿冲突没有点发送';
  const { ctx, root } = createHarness({
    draftsOwn: {
      'ask-edit': {
        note: short8,
        ts: '2026-12-14T10:00:00+08:00',
        conflicts: [{ source: 'draft', note: edit20, ts: '2026-12-14T10:05:00+08:00' }],
      },
    },
  });
  ctx.ansOrphans([
    { id: 'ask-edit', page: 'main.html', fromServerDraft: true, d: { q: '仅编辑题', note: short8 } },
    { id: 'ask-h', page: 'main.html', fromServerUnpicked: true, handledTopic: true, d: { q: '已接手题', note: '草稿' } },
  ]);

  const box = root.querySelector('details[data-offboard-drafts]');
  assert.equal(box.open, false);
  const summary = box.querySelector('summary').textContent;
  assert.doesNotMatch(summary, /发送失败/);
  assert.match(summary, /原题已接手 1 件/);
  const rowEdit = box.querySelector('[data-offboard-id="ask-edit"]');
  assert.doesNotMatch(rowEdit.querySelector('.ans-orphan-head').textContent, /发送失败/);
  assert.equal(rowEdit.querySelector('[data-offboard-send="1"]').disabled, false);
  assert.ok(rowEdit.querySelector('[data-conflict-recover-collapsed="1"]').textContent.includes(edit20));
});

test('非已撤题（已在板上或已核对同版）与已结案的source=send冲突不标发送失败', () => {
  const short8 = '旧短稿八个字吧';
  const fail20 = '这是一条二十个字的完整发送失败冲突草稿内容';
  const { ctx, root } = createHarness({
    draftsOwn: {
      'ask-onboard': {
        note: short8,
        ts: '2026-12-14T10:00:00+08:00',
        conflicts: [{ source: 'send', note: fail20, ts: '2026-12-14T10:05:00+08:00' }],
      },
      'ask-settled-send': {
        note: short8,
        ts: '2026-12-14T10:00:00+08:00',
        conflicts: [{ source: 'send', note: fail20, ts: '2026-12-14T10:05:00+08:00' }],
      },
    },
    ans: {
      'ask-settled-send': { note: '更晚已收版本', copied: '2026-12-14T10:10:00+08:00', sub: '2026-12-14T10:10:00+08:00' },
    },
    orphanState: {
      'main.html': {
        status: 'ready',
        items: {
          'ask-onboard': { card_on_board: true },
        },
      },
    },
  });
  ctx.ansOrphans([
    { id: 'ask-onboard', page: 'main.html', d: { q: '仍在板上', note: short8 } },
    { id: 'ask-settled-send', page: 'main.html', fromServerDraft: true, d: { q: '更晚已接手', note: short8 } },
  ]);

  const box = root.querySelector('details[data-offboard-drafts]');
  assert.ok(box);
  assert.equal(box.querySelectorAll('.ans-orphan').length, 1, '已在板上的题不进已撤题列表');
  assert.doesNotMatch(box.querySelector('summary').textContent, /发送失败/, '已结案或非已撤题不标发送失败');
});


;(()=>{
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const kitSource = fs.readFileSync(path.join(__dirname,'kit.js'),'utf8');
class FakeClassList {
  constructor() {
    this._set = new Set();
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
  }
  contains(name) {
    return this._set.has(name);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) { this._set.delete(name); return false; }
      this._set.add(name); return true;
    }
    if (force) this._set.add(name);
    else this._set.delete(name);
    return !!force;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = '';
    this.name = '';
    this.autocomplete = '';
    this.children = [];
    this.parentNode = null;
    this.attrs = Object.create(null);
    this.classList = new FakeClassList();
    this.listeners = Object.create(null);
    this._text = '';
    this.value = '';
    this.defaultValue = '';
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.type = '';
    this.rows = 0;
    this.maxLength = 0;
    this.placeholder = '';
    this.style = {};
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v == null ? '' : v);
    this.children = [];
  }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
  }
  get nextSibling() {
    return this.nextElementSibling;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }
  get attributes() {
    return Object.keys(this.attrs).map(k => ({ name: k, value: this.attrs[k] }));
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'id') this.id = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'autocomplete') this.autocomplete = String(v);
  }
  getAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    return Object.prototype.hasOwnProperty.call(this.attrs, k);
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx < 0) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  replaceChild(newChild, oldChild) {
    const idx = this.children.indexOf(oldChild);
    if (idx < 0) throw new Error('oldChild not found');
    if (newChild.parentNode) newChild.remove();
    oldChild.parentNode = null;
    newChild.parentNode = this;
    this.children[idx] = newChild;
    return oldChild;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur._matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev.type;
    const payload = typeof ev === 'string' ? { type, preventDefault() {} } : ev;
    for (const fn of (this.listeners[type] || [])) fn.call(this, payload);
  }
  click() {
    if (this.tagName === 'BUTTON' && this.disabled) return;
    this.dispatchEvent('click');
  }
  focus() {
    if (this._doc) this._doc.activeElement = this;
  }
  cloneNode(deep = true) {
    const copy = new FakeElement(this.tagName);
    copy.id = this.id;
    copy.name = this.name;
    copy.autocomplete = this.autocomplete;
    copy.attrs = Object.assign(Object.create(null), this.attrs);
    for (const cls of this.classList._set) copy.classList.add(cls);
    copy._text = this._text;
    copy.value = this.value;
    copy.defaultValue = this.defaultValue;
    copy.disabled = this.disabled;
    copy.hidden = this.hidden;
    copy.type = this.type;
    copy.rows = this.rows;
    copy.placeholder = this.placeholder;
    if (deep) {
      for (const ch of this.children) copy.appendChild(ch.cloneNode(true));
    }
    return copy;
  }
  _matchesOne(sel) {
    const clean = sel.replace(/^:scope\s*>\s*/, '');
    const parts = clean.match(/([a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g) || [];
    if (!parts.length) return false;
    for (const part of parts) {
      if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('[')) {
        const inner = part.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq < 0) {
          if (!this.hasAttribute(inner)) return false;
        } else {
          const k = inner.slice(0, eq);
          const want = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
          if (this.getAttribute(k) !== want) return false;
        }
      } else {
        if (this.tagName !== part.toUpperCase()) return false;
      }
    }
    return true;
  }
  _matches(selector) {
    return selector.split(',').some(group => {
      const trimmed = group.trim();
      if (trimmed.startsWith(':scope >')) {
        return this._matchesOne(trimmed);
      }
      const tokens = trimmed.split(/\s+/);
      if (!this._matchesOne(tokens[tokens.length - 1])) return false;
      let cur = this.parentNode;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !cur._matchesOne(tokens[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    });
  }
  querySelectorAll(selector) {
    if (selector.trim().startsWith(':scope >')) {
      const target = selector.trim().replace(/^:scope\s*>\s*/, '');
      return this.children.filter(ch => ch._matchesOne(target));
    }
    const out = [];
    const walk = node => {
      for (const ch of node.children) {
        if (ch._matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function extractFunction(src, name) {
  const m = src.match(new RegExp('\\n  function ' + name + '\\(.*?\\n  \\}\\n', 's'));
  assert.ok(m, 'missing function ' + name + ' in kit.js');
  return m[0];
}

function makeCardEl(doc, { id, q, opts = ['同意', '暂缓'], page = '', smallRows = null } = {}) {
  const cd = doc.createElement('div');
  cd.classList.add('card');
  cd.setAttribute('data-ack', id);
  if (page) cd.setAttribute('data-proj-page', page);
  const h2 = doc.createElement('h2');
  h2.classList.add('q');
  h2.textContent = q;
  cd.appendChild(h2);

  if (smallRows) {
    cd.setAttribute('data-small', '1');
    for (const row of smallRows) {
      const cr = doc.createElement('div');
      cr.classList.add('accept-small-i');
      cr.setAttribute('data-row', row.k);
      const txt = doc.createElement('div');
      txt.classList.add('txt');
      txt.textContent = row.title;
      cr.appendChild(txt);
      cd.appendChild(cr);
    }
  } else if (opts && opts.length) {
    const optsEl = doc.createElement('div');
    optsEl.classList.add('opts');
    for (const label of opts) {
      const o = doc.createElement('div');
      o.classList.add('opt');
      const b = doc.createElement('b');
      b.textContent = label;
      o.appendChild(b);
      optsEl.appendChild(o);
    }
    cd.appendChild(optsEl);
  }
  return cd;
}

function createHarness({ page = 'creator-board.html', ans = {}, drafts = {}, localDrafts = {}, watchDrafts = {} } = {}) {
  const root = new FakeElement('main');
  const zoneWant = new FakeElement('div');
  zoneWant.id = 'zone-want';
  zoneWant.classList.add('zone');
  const zh = new FakeElement('h2');
  zh.textContent = '要你的';
  zoneWant.appendChild(zh);
  root.appendChild(zoneWant);

  const document = {
    activeElement: null,
    body: root,
    createElement(tag) {
      const el = new FakeElement(tag);
      el._doc = document;
      return el;
    },
    importNode(node, deep) {
      const cloned = node.cloneNode(deep);
      const bindDoc = n => {
        n._doc = document;
        for (const ch of n.children) bindDoc(ch);
      };
      bindDoc(cloned);
      return cloned;
    },
    getElementById(id) {
      return id === zoneWant.id ? zoneWant : null;
    },
    querySelector: sel => root.querySelector(sel),
    querySelectorAll: sel => root.querySelectorAll(sel),
  };

  const localDraftStore = Object.create(null);
  localDraftStore[page] = structuredClone(localDrafts);
  const watchStore = Object.create(null);
  watchStore['watch:' + page] = structuredClone(watchDrafts);

  const calls = {
    draftSet: [],
    ansSave: [],
    ansMarkConflict: [],
    hints: [],
    copied: [],
    refresh: 0,
  };

  const ctx = {
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    Object,
    String,
    RegExp,
    JSON,
    encodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: {},
    location: { protocol: 'https:', href: 'https://board.example.test/' + page },
    HTTP: false,
    document,
    ANS_PAGE: page,
    ANS: structuredClone(ans),
    ANS_OWN: structuredClone(ans),
    ANS_P: {},
    ANS_DRAFTS: structuredClone(drafts),
    ANS_DRAFTS_OWN: structuredClone(drafts),
    ANS_DRAFTS_P: {},
    ANS_CARDS: [],
    DRAFT_LEFT: {},
    zoneOf: new WeakMap(),
    LIVE_ARRIVAL_SEQ: new WeakMap(),
    LIVE_CARD_SEQ: 0,
    ansEl(tag, text) {
      const el = document.createElement(tag);
      if (text !== undefined) el.textContent = text;
      return el;
    },
    ansFlat: s => String(s || '').replace(/\s+/g, ' ').trim(),
    ansWhen: iso => String(iso || '').slice(11, 16),
    ansSig: (choice, note) => String(choice || '') + '\x1f' + String(note || '').trim(),
    ansStampMs: a => (a && a.ts ? (Date.parse(String(a.ts)) || 0) : 0),
    ansSubbed: a => !!(a && (a.sub || a.choice || (a.note && String(a.note).trim()))),
    ansEff: rec => ({ a: ctx.ANS[rec.id] || null }),
    ansConfirmedOnServer: rec => !!(ctx.ANS[rec.id] && (ctx.ANS[rec.id].choice || ctx.ANS[rec.id].note)),
    ansAdopt(map) {
      ctx.ANS = Object.assign({}, map);
      ctx.ANS_OWN = ctx.ANS;
    },
    ansAdoptDrafts(map) {
      ctx.ANS_DRAFTS = Object.assign({}, map);
      ctx.ANS_DRAFTS_OWN = ctx.ANS_DRAFTS;
    },
    ansBaseSync(rec, srv) {
      rec.baseLoaded = true;
      rec.baseChoice = srv ? String(srv.choice || '') : '';
      rec.baseNote = srv ? String(srv.note || '').trim() : '';
      rec.baseTs = ctx.ansStampMs(srv);
      rec.baseTsRaw = srv && srv.ts ? String(srv.ts) : '';
      rec.baseSig = ctx.ansSig(rec.baseChoice, rec.baseNote);
    },
    ansIsRemoteConflict(rec, srv) {
      if (!srv) return false;
      const srvSig = ctx.ansSig(String(srv.choice || ''), String(srv.note || '').trim());
      const curSig = ctx.ansSig(String(rec.pick || ''), rec.note ? rec.note.value.trim() : '');
      if (srvSig === curSig) return false;
      if (!rec.baseLoaded) return true;
      return srvSig !== rec.baseSig;
    },
    ansIsDraftConflict: () => false,
    ansConflictMsg: () => '发现本地与服务器版本不一致',
    ansPaintOpts(rec) {
      for (const o of (rec.opts || [])) {
        o.el.classList.toggle('on', rec.pick === o.title);
      }
      if (rec.other) rec.other.classList.toggle('on', rec.pick === '');
    },
    ansPaintButtons: () => {},
    ansPaintCard(rec, keepInput) {
      if (keepInput) return;
      const srv = ctx.ANS[rec.id];
      if (srv) {
        rec.pick = srv.choice !== undefined ? srv.choice : (rec.opts.length ? '' : undefined);
        if (rec.note) {
          rec.note.value = srv.note || '';
          rec.lastNoteVal = rec.note.value;
        }
      } else {
        rec.pick = undefined;
        if (rec.note) {
          rec.note.value = '';
          rec.lastNoteVal = '';
        }
      }
      ctx.ansPaintOpts(rec);
    },
    ansHint(rec, msg) {
      calls.hints.push({ id: rec.id, msg });
      if (rec.hint) rec.hint.textContent = msg;
    },
    ansClip(text) {
      calls.copied.push(text);
      return Promise.resolve(true);
    },
    ansRefresh() {
      calls.refresh += 1;
    },
    ansZoneHead: () => {},
    paintToc: () => {},
    ansFab: () => {},
    ansDockWire: () => {},
    ansSubmitState: () => {},
    ansTypeTick: () => {},
    ansUndo: () => {},
    ansDiscardDraft: () => {},
    ansHasContent: rec => !!(rec.pick || (rec.note && rec.note.value.trim())),
    ansIsExactSent: () => false,
    ansCurSig: rec => ctx.ansSig(rec.pick || '', rec.note ? rec.note.value.trim() : ''),
    ansSyncAutoOther(rec) {
      if (!rec.other || !rec.opts || !rec.opts.length) return false;
      const hasText = !!(rec.note && rec.note.value.trim());
      if (hasText && (rec.pick === undefined || rec.pick === null)) {
        rec.pick = '';
        rec.autoOther = true;
        return true;
      }
      return false;
    },
    ansWireOpt(rec, el, title) {
      el.addEventListener('click', () => {
        rec.pick = title;
        rec.localEdit = true;
        rec.localRev = (rec.localRev || 0) + 1;
        ctx.ansPaintOpts(rec);
      });
    },
    ansMountInFlow(rec, el) {
      rec.cd.appendChild(el);
    },
    ansSave(rec, explicit, mode) {
      calls.ansSave.push({
        id: rec.id,
        explicit: !!explicit,
        mode,
        pick: rec.pick,
        note: rec.note ? rec.note.value : '',
      });
      return Promise.resolve(true);
    },
    ansMarkConflict(rec, srv, fromExplicit) {
      calls.ansMarkConflict.push({ id: rec.id, srv: structuredClone(srv), fromExplicit: !!fromExplicit });
      rec.conflict = { srv, srvTs: ctx.ansStampMs(srv), fromExplicit: !!fromExplicit };
      ctx.ansPaintConflict(rec);
    },
    draftPageId: pg => pg || page,
    draftNormText: s => String(s || '').replace(/\r\n?/g, '\n').trim(),
    draftAll: pg => structuredClone(localDraftStore[pg || page] || {}),
    draftPut(map, pg) {
      localDraftStore[pg || page] = structuredClone(map);
    },
    draftSet(rec) {
      calls.draftSet.push({
        id: rec.id,
        q: rec.q,
        pick: rec.pick,
        note: rec.note ? rec.note.value : '',
      });
      const pg = rec.page || page;
      const m = localDraftStore[pg] || {};
      m[rec.id] = {
        q: rec.q,
        choice: rec.pick,
        note: rec.note ? rec.note.value : '',
        t: Date.now(),
      };
      localDraftStore[pg] = m;
    },
    draftNormalizeEntry(raw) {
      if (!raw || typeof raw !== 'object') return null;
      return {
        q: raw.q || '',
        choice: raw.choice,
        note: typeof raw.note === 'string' ? raw.note : '',
        except: Array.isArray(raw.except) ? raw.except : [],
        t: raw.t || 0,
        queued: !!raw.queued,
        autoOther: !!raw.autoOther,
        baseSig: raw.baseSig || '',
        baseTs: raw.baseTs || 0,
        baseTsRaw: raw.baseTsRaw || '',
        draftTsRaw: raw.draftTsRaw || '',
      };
    },
    draftVersionsMatch(a, b, ignoreChoice) {
      if (!a || !b) return false;
      const nA = String(a.note || '').replace(/\r\n?/g, '\n').trim();
      const nB = String(b.note || '').replace(/\r\n?/g, '\n').trim();
      if (nA !== nB) return false;
      if (!ignoreChoice && String(a.choice || '') !== String(b.choice || '')) return false;
      return true;
    },
    draftWatchKey: pg => 'watch:' + (pg || page),
    draftReadJsonMap: key => structuredClone(watchStore[key] || {}),
    draftWatchDrop: () => {},
    orphanRenderAll: () => {},
    orphanRunCheck: () => {},
    cardAgeMark: () => {},
    doneStateMark: () => '',
    smallExcept: () => [],
    findYoursZone: d => d.querySelector('.zone'),
    collectYoursSourceCards: d => d.querySelectorAll('.card'),
    cardRawFp: el => String(el.getAttribute('data-ack') || '') + '::' + el.textContent,
    isPartialProgressInDoc: () => false,
    ansIsAuthorCard: () => true,
    wrapLongFirstCells: () => {},
    vzAsks: () => {},
    vzDropDates: () => {},
    tameAll: () => {},
    wireOtextCopy: () => {},
    paintRowYou: () => {},
    orderYours: () => {},
    paintRecentPasses: () => {},
    paintBlocked: () => {},
    ensureAnswerRuntime: () => {},
  };

  vm.createContext(ctx);
  const fns = [
    'ansCardFieldKey',
    'ansCardIdentityOk',
    'ansNormQuestion',
    'ansDraftQuestionMatches',
    'ansPaintMismatchNotice',
    'ansPaintConflict',
    'ansApplyRemoteMap',
    'paintOnBoardDraftDiff',
    'ansDraftRestore',
    'smallWire',
    'ansBuild',
    'syncYoursCards',
  ];
  for (const fn of fns) {
    vm.runInContext(extractFunction(kitSource, fn), ctx, { filename: 'kit.js' });
  }

  return { ctx, root, zoneWant, document, calls, localDraftStore, watchStore };
}

test('跨卡表单隔离：ansBuild 与 smallWire 为不同卡生成唯一 name/id 且禁用 autocomplete', () => {
  const { ctx, root, document } = createHarness();
  const c1 = makeCardEl(document, { id: 'card-overview', q: '【总览】投流达人阶段汇总' });
  const c2 = makeCardEl(document, { id: 'card-other', q: '【达人】单条脚本复审' });
  const c3 = makeCardEl(document, {
    id: 'card-small',
    q: '小修清单',
    smallRows: [{ k: 'r1', title: '条目1' }, { k: 'r2', title: '条目2' }],
  });
  root.appendChild(c1);
  root.appendChild(c2);
  root.appendChild(c3);

  const r1 = ctx.ansBuild(c1);
  const r2 = ctx.ansBuild(c2);
  const r3 = ctx.ansBuild(c3);

  assert.notEqual(r1.note.name, 'ans-note');
  assert.notEqual(r1.note.name, r2.note.name);
  assert.notEqual(r1.note.id, r2.note.id);
  assert.equal(r1.note.getAttribute('autocomplete'), 'off');
  assert.equal(r2.note.getAttribute('autocomplete'), 'off');
  assert.equal(r1.note.getAttribute('data-ans-card-id'), 'card-overview');
  assert.equal(r2.note.getAttribute('data-ans-card-id'), 'card-other');
  assert.equal(r1.note.defaultValue, '');
  assert.equal(r1.localRev, 0);

  assert.equal(r3.smallUi.length, 2);
  assert.notEqual(r3.smallUi[0].ta.name, r3.smallUi[1].ta.name);
  assert.equal(r3.smallUi[0].ta.getAttribute('autocomplete'), 'off');
  assert.equal(r3.smallUi[0].ta.getAttribute('data-ans-card-id'), 'card-small');
});

test('#b735 核心复现：未核对预填 DOM 不得升级为本地版本/弹发送本地版本，原内容保全且不波及其他卡', () => {
  const short20 = '另一张卡二十字短稿内容用于复现串台问题测试';
  const fail115 = '另一张卡一百一十五字发送失败完整长稿内容'.repeat(5) + '结尾补充验证原稿完整不删不改';

  const { ctx, root, document, calls, localDraftStore } = createHarness({
    ans: {
      'card-overview': { choice: '同意', note: '', ts: '2026-12-15T10:00:00+08:00', sub: '2026-12-15T10:00:00+08:00' },
      'card-clean': { choice: '同意', note: '', ts: '2026-12-15T09:50:00+08:00', sub: '2026-12-15T09:50:00+08:00' },
    },
    drafts: {
      'card-other': {
        choice: '',
        note: short20,
        ts: '2026-12-15T09:00:00+08:00',
        conflicts: [{ source: 'send', note: fail115, ts: '2026-12-15T09:05:00+08:00' }],
      },
    },
    localDrafts: {
      'card-other': { q: '【达人】单条脚本复审', choice: '', note: short20, t: 1734224400000 },
    },
  });

  const cOverview = makeCardEl(document, { id: 'card-overview', q: '【总览】投流达人阶段汇总' });
  const cOther = makeCardEl(document, { id: 'card-other', q: '【达人】单条脚本复审' });
  const cClean = makeCardEl(document, { id: 'card-clean', q: '【正常】无关正常卡' });
  root.appendChild(cOverview);
  root.appendChild(cOther);
  root.appendChild(cClean);

  const rOverview = ctx.ansBuild(cOverview);
  const rOther = ctx.ansBuild(cOther);
  const rClean = ctx.ansBuild(cClean);
  ctx.ANS_CARDS.push(rOverview, rOther, rClean);

  // 模拟浏览器旧页自动填充/表单恢复：直接给总览卡 textarea.value 写入另一卡 20 字短稿，不触发 input
  rOverview.note.value = short20;
  assert.equal(rOverview.localEdit, undefined);
  assert.equal(rOverview.localRev, 0);
  assert.equal(rOverview.baseLoaded, undefined);

  ctx.ansApplyRemoteMap(ctx.ANS, undefined, ctx.ANS_DRAFTS);

  // 1. 禁止升级为 localEdit / 禁止写 draftSet / 禁止弹「发送本地版本」
  assert.equal(Boolean(rOverview.localEdit), false);
  assert.equal(calls.draftSet.length, 0);
  assert.equal(calls.ansMarkConflict.length, 0);
  assert.equal(cOverview.querySelector('[data-conflict-use-local]'), null);

  // 2. 总览卡恢复服务端空备注选项，同时以只读提示完整保全被预填的 20 字内容
  assert.equal(rOverview.pick, '同意');
  assert.equal(rOverview.note.value, '');
  assert.equal(rOverview.baseLoaded, true);
  const notice = cOverview.querySelector('.ans-draft-diff[data-draft-mismatch="1"]');
  assert.ok(notice, '应展示只读保全提示');
  assert.equal(notice.getAttribute('data-draft-mismatch-kind'), 'unverified_dom');
  assert.ok(notice.textContent.includes(short20), '保留原稿必须完整展示');

  // 3. 另一张卡的 20 字短稿与 115 字失败稿毫发无损（禁止跨卡清理/去重）
  assert.equal(localDraftStore['creator-board.html']['card-other'].note, short20);
  assert.equal(ctx.ANS_DRAFTS['card-other'].conflicts[0].note, fail115);

  // 4. 同页正常卡无冲突（勿整屏冲突）
  assert.equal(rClean.conflict, null);
  assert.equal(cClean.querySelector('.ans-draft-diff'), null);
});

test('勿丢真实编辑：首轮拉取前用户主动输入，远端返回时完整保留真实编辑', () => {
  const { ctx, root, document, calls } = createHarness({
    ans: {
      'card-edit': { choice: '同意', note: '', ts: '2026-12-15T10:00:00+08:00', sub: '2026-12-15T10:00:00+08:00' },
    },
  });

  const cEdit = makeCardEl(document, { id: 'card-edit', q: '用户真实编辑卡' });
  root.appendChild(cEdit);
  const rEdit = ctx.ansBuild(cEdit);
  ctx.ANS_CARDS.push(rEdit);

  // 用户在首轮远端拉取返回前真实输入（触发 input 事件）
  rEdit.note.value = '这是我刚手打的真实修改意见';
  rEdit.note.dispatchEvent('input');
  assert.equal(rEdit.localEdit, true);
  assert.equal(rEdit.localRev, 1);

  ctx.ansApplyRemoteMap(ctx.ANS, undefined, {});

  // 真实编辑完整保留，不误判为 unverified_dom，且冲突面板允许发送本地版本
  assert.equal(rEdit.note.value, '这是我刚手打的真实修改意见');
  assert.equal(cEdit.querySelector('[data-draft-mismatch="1"]'), null);
  assert.equal(calls.ansMarkConflict.length, 1);
  const sendLocalBtn = cEdit.querySelector('[data-conflict-use-local="1"]');
  assert.ok(sendLocalBtn, '同卡真实冲突应显示发送本地版本按钮');
  assert.equal(sendLocalBtn.disabled, false);
  sendLocalBtn.click();
  assert.equal(calls.ansSave.length, 1);
  assert.equal(calls.ansSave[0].note, '这是我刚手打的真实修改意见');
});

test('老稿与原题不匹配（localStorage 恢复 / watch 兜底 / diff / conflict）：禁止误填误发且原稿保全', () => {
  const alienNote = '另一道题的二十字短稿内容不可误发给总览卡';
  const { ctx, root, document, calls, localDraftStore } = createHarness({
    ans: {
      'card-overview': { choice: '同意', note: '', ts: '2026-12-15T10:00:00+08:00', sub: '2026-12-15T10:00:00+08:00' },
    },
    localDrafts: {
      'card-overview': {
        q: '【达人】完全不同的旧题目名称',
        choice: '暂缓',
        note: alienNote,
        t: 1734224400000,
      },
    },
    watchDrafts: {
      'card-watch': {
        q: '【达人】另一张卡的兜底旧题',
        choice: '暂缓',
        note: '兜底跨题草稿不得填入',
      },
    },
  });

  const cOverview = makeCardEl(document, { id: 'card-overview', q: '【总览】投流达人阶段汇总' });
  const cWatch = makeCardEl(document, { id: 'card-watch', q: '【总览】全新独立议题' });
  root.appendChild(cOverview);
  root.appendChild(cWatch);

  const rOverview = ctx.ansBuild(cOverview);
  const rWatch = ctx.ansBuild(cWatch);
  ctx.ANS_CARDS.push(rOverview, rWatch);

  // 1. ansDraftRestore：原题不匹配时禁止填入，原稿留在 localStorage 不删除
  ctx.ansDraftRestore();
  assert.equal(rOverview.note.value, '');
  assert.equal(rOverview.pick, undefined);
  assert.equal(Boolean(rOverview.localEdit), false);
  assert.equal(localDraftStore['creator-board.html']['card-overview'].note, alienNote, '原稿必须保全在 localStorage');
  const mismatchPanel = cOverview.querySelector('.ans-draft-diff[data-draft-mismatch="1"]');
  assert.ok(mismatchPanel);
  assert.equal(mismatchPanel.getAttribute('data-draft-mismatch-kind'), 'question_mismatch');
  assert.ok(mismatchPanel.textContent.includes(alienNote));

  // 2. watch 兜底：原题不匹配时同样禁止填入
  ctx.ansDraftRestore(undefined, true);
  assert.equal(rWatch.note.value, '');
  assert.equal(Boolean(rWatch.localEdit), false);
  const watchPanel = cWatch.querySelector('.ans-draft-diff[data-draft-mismatch="1"]');
  assert.ok(watchPanel);
  assert.equal(watchPanel.getAttribute('data-draft-mismatch-kind'), 'watch_question_mismatch');

  // 3. ansPaintConflict 纵深防御：冲突对象带不匹配的 draftQ 时，禁用「发送本地版本」且采用服务器版不删原稿
  rOverview.conflict = {
    srv: { choice: '同意', note: '' },
    draftQ: '【达人】完全不同的旧题目名称',
  };
  ctx.ansPaintConflict(rOverview);
  const useLocalBtn = cOverview.querySelector('[data-conflict-use-local="1"]');
  assert.ok(useLocalBtn);
  assert.equal(useLocalBtn.disabled, true);
  assert.equal(useLocalBtn.getAttribute('data-conflict-send-blocked'), '1');
  useLocalBtn.click();
  assert.equal(calls.ansSave.length, 0, '禁用态点击不得触发发送');

  const useSrvBtn = cOverview.querySelector('[data-conflict-use-server="1"]');
  assert.ok(useSrvBtn);
  useSrvBtn.click();
  assert.equal(
    localDraftStore['creator-board.html']['card-overview'].note,
    alienNote,
    '跨题阻断后点采用服务器版仍须保全原稿不删除'
  );
});

test('同卡同题正常恢复与编辑照常（含前缀标签变体匹配）', () => {
  assert.equal(ctxMatch('【急】投流达人阶段汇总', '投流达人阶段汇总'), true);
  assert.equal(ctxMatch('投流达人阶段汇总', '单条脚本复审'), false);

  const { ctx, root, document } = createHarness({
    localDrafts: {
      'card-same': {
        q: '【急】投流达人阶段汇总',
        choice: '暂缓',
        note: '同卡同题未发草稿应照常恢复',
        t: 1734224400000,
      },
    },
  });
  const cSame = makeCardEl(document, { id: 'card-same', q: '投流达人阶段汇总' });
  root.appendChild(cSame);
  const rSame = ctx.ansBuild(cSame);
  ctx.ANS_CARDS.push(rSame);

  ctx.ansDraftRestore();
  assert.equal(rSame.note.value, '同卡同题未发草稿应照常恢复');
  assert.equal(rSame.pick, '暂缓');
  assert.equal(rSame.localEdit, true);
  assert.equal(rSame.draftNeedsClick, true);
  assert.equal(cSame.querySelector('[data-draft-mismatch="1"]'), null);
});

test('syncYoursCards 增量替换：同卡同题保留真实编辑，同 id 换题禁止串填并保全原稿', () => {
  const { ctx, root, zoneWant, document } = createHarness();

  // 初始两张卡：card-same（同题更新）与 card-reuse（同 id 换题）
  const cSameOld = makeCardEl(document, { id: 'card-same', q: '投流达人复盘卡' });
  const cReuseOld = makeCardEl(document, { id: 'card-reuse', q: '旧题：达人单条脚本审批' });
  root.appendChild(cSameOld);
  root.appendChild(cReuseOld);
  ctx.zoneOf.set(cSameOld, '要你的');
  ctx.zoneOf.set(cReuseOld, '要你的');

  const rSameOld = ctx.ansBuild(cSameOld);
  const rReuseOld = ctx.ansBuild(cReuseOld);
  ctx.ANS_CARDS.push(rSameOld, rReuseOld);

  // 两张卡均有真实编辑
  rSameOld.note.value = '同题进行中的真实编辑';
  rSameOld.note.dispatchEvent('input');
  rReuseOld.note.value = '旧题原稿不得串到新题';
  rReuseOld.note.dispatchEvent('input');

  // 构造新版文档
  const newRoot = new FakeElement('main');
  const newZone = new FakeElement('div');
  newZone.classList.add('zone');
  newRoot.appendChild(newZone);

  const cSameNew = makeCardEl(document, { id: 'card-same', q: '投流达人复盘卡', opts: ['同意', '暂缓', '补充'] });
  const cReuseNew = makeCardEl(document, { id: 'card-reuse', q: '新题：完全不同的总览汇总' });
  newRoot.appendChild(cSameNew);
  newRoot.appendChild(cReuseNew);

  const newDoc = {
    querySelector: sel => newRoot.querySelector(sel),
    querySelectorAll: sel => newRoot.querySelectorAll(sel),
  };

  const res = ctx.syncYoursCards(newDoc, null);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);

  const rSameAfter = ctx.ANS_CARDS.find(r => r.id === 'card-same');
  const rReuseAfter = ctx.ANS_CARDS.find(r => r.id === 'card-reuse');
  assert.ok(rSameAfter);
  assert.ok(rReuseAfter);

  // 同卡同题：真实编辑完整保留
  assert.equal(rSameAfter.note.value, '同题进行中的真实编辑');
  assert.equal(rSameAfter.localEdit, true);

  // 同 id 换题：禁止串填，弹出保全提示（先由 syncYoursCards 拦下，再由 ansDraftRestore 兜底保全）
  assert.equal(rReuseAfter.note.value, '');
  assert.equal(Boolean(rReuseAfter.localEdit), false);
  const notice = rReuseAfter.cd.querySelector('.ans-draft-diff[data-draft-mismatch="1"]');
  assert.ok(notice, '同 id 换题时应弹出原稿保全提示');
  assert.ok(
    ['sync_question_mismatch', 'question_mismatch'].includes(notice.getAttribute('data-draft-mismatch-kind')),
    '应标记为跨题阻断类型'
  );
  assert.ok(notice.textContent.includes('旧题原稿不得串到新题'));
  assert.ok(zoneWant);
});

test('syncYoursCards 撤卡与只读保全复制：未交互预填 DOM 撤卡不写 draftSet，复制原稿不改动当前卡', async () => {
  const { ctx, root, document, calls } = createHarness({
    ans: {
      'card-overview': { choice: '同意', note: '', ts: '2026-12-15T10:00:00+08:00', sub: '2026-12-15T10:00:00+08:00' },
    },
  });

  const cOverview = makeCardEl(document, { id: 'card-overview', q: '【总览】投流达人阶段汇总' });
  const cGone = makeCardEl(document, { id: 'card-gone', q: '即将撤走的卡' });
  root.appendChild(cOverview);
  root.appendChild(cGone);
  ctx.zoneOf.set(cOverview, '要你的');
  ctx.zoneOf.set(cGone, '要你的');

  const rOverview = ctx.ansBuild(cOverview);
  const rGone = ctx.ansBuild(cGone);
  ctx.ANS_CARDS.push(rOverview, rGone);

  // 未交互预填 DOM
  rOverview.note.value = '二十字跨卡预填内容验证复制按钮功能';
  rGone.note.value = '未交互预填内容在撤卡时不得误落草稿';

  // 触发撤卡（新版只保留 card-overview）
  const newRoot = new FakeElement('main');
  const newZone = new FakeElement('div');
  newZone.classList.add('zone');
  newRoot.appendChild(newZone);
  newRoot.appendChild(makeCardEl(document, { id: 'card-overview', q: '【总览】投流达人阶段汇总' }));
  const newDoc = {
    querySelector: sel => newRoot.querySelector(sel),
    querySelectorAll: sel => newRoot.querySelectorAll(sel),
  };
  ctx.syncYoursCards(newDoc, null);
  assert.equal(calls.draftSet.length, 0, '未交互预填 DOM 在撤卡时绝不写 draftSet');

  // 触发 unverified_dom 保全提示并点击「复制原稿」
  const liveOverview = ctx.ANS_CARDS.find(r => r.id === 'card-overview');
  liveOverview.note.value = '二十字跨卡预填内容验证复制按钮功能';
  ctx.ansApplyRemoteMap(ctx.ANS, undefined, {});
  const copyBtn = liveOverview.cd.querySelector('[data-mismatch-copy="1"]');
  assert.ok(copyBtn, '只读保全提示应包含复制原稿按钮');
  copyBtn.click();
  await Promise.resolve();
  assert.equal(calls.copied.length, 1);
  assert.ok(calls.copied[0].includes('二十字跨卡预填内容验证复制按钮功能'));
  assert.equal(liveOverview.note.value, '', '复制原稿不得改动当前卡编辑框');
});

function ctxMatch(a, b) {
  const { ctx } = createHarness();
  return ctx.ansDraftQuestionMatches(a, b);
}

})();
