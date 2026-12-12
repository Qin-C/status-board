// node scripts/plan-kit/plan.selftest.mjs
// PLAN_TEST_PLAYWRIGHT can point at a locally installed Playwright package.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAN_TEST_PLAYWRIGHT || 'playwright');

const planCss = readFileSync(new URL('plan.css', import.meta.url), 'utf8');
const planJs = readFileSync(new URL('plan.js', import.meta.url), 'utf8');
const filename = 'plan-refresh-1212.html';
const url = 'https://plan-test.invalid/proposals/' + filename;

function renderHtml(ver) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>自动刷新自测 v${ver}</title>
<style>${planCss}
.spacer { height: 2200px; }
</style>
</head>
<body>
<main id="plan" data-title="自动刷新自测" data-date="2026-12-12" data-ver="${ver}">
  <h1>自动刷新自测 v${ver}</h1>
  <section id="sec-1">
    <h2><span class="t">方案选择</span></h2>
    <div class="decision" id="pick" data-q="要选哪个方案？">
      <div class="k">要你定 1 / 1</div>
      <label class="opt"><input type="radio" name="pick" value="选甲"><span>选甲</span></label>
      <label class="opt"><input type="radio" name="pick" value="选乙"><span>选乙</span></label>
      <textarea class="note" rows="2"></textarea>
      <p class="ans" hidden></p>
    </div>
  </section>
  <div class="spacer"></div>
</main>
<button id="next" type="button"></button>
<button id="resp" type="button">生成回复</button>
<dialog id="dlg"><pre id="out"></pre><button id="copy" type="button">复制</button><button id="close" type="button">关</button><span id="ok"></span></dialog>
<script>${planJs}</script>
</body>
</html>`;
}

const browser = await chromium.launch();
const failures = [];

async function runCase(label, fn) {
  const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
  page.setDefaultTimeout(5000);
  const state = { docLoads: 0, mtime: 1000, answers: {}, writeStatus: 200 };
  try {
    await page.clock.install({ time: new Date('2026-12-12T10:00:00Z') });
    await page.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/proposals/' + filename) {
        state.docLoads += 1;
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: renderHtml(state.docLoads) });
      }
      if (pathname === '/_answers') {
        return route.fulfill({ status: 200, json: { answers: state.answers, mtime: state.mtime } });
      }
      if (pathname === '/_answer') {
        if (state.writeStatus !== 200) {
          return route.fulfill({ status: state.writeStatus, json: { error: 'fail' } });
        }
        const body = route.request().postDataJSON();
        if (body.clear) delete state.answers[body.id];
        else if (body.id) state.answers[body.id] = { choice: body.choice, note: body.note, ts: body.ts };
        return route.fulfill({ status: 200, json: { answers: state.answers } });
      }
      return route.abort();
    });
    const firstAnswers = page.waitForResponse(r => new URL(r.url()).pathname === '/_answers');
    await page.goto(url);
    await firstAnswers;
    await fn(page, state);
    console.log('✓ ' + label);
  } catch (err) {
    failures.push(label);
    console.log('✗ ' + label + ' · ' + err.message);
  } finally {
    await page.close();
  }
}

try {
  await runCase('mtime 变化 + 失焦 60s ⇒ reload 且恢复滚动位置', async (page, state) => {
    await page.evaluate(() => {
      window.scrollTo(0, 480);
      document.hasFocus = () => false;
    });
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), 480);

    state.mtime = 2000;
    const reloaded = page.waitForEvent('load');
    await page.clock.runFor(76000);
    await reloaded;
    await page.clock.runFor(200);

    assert.equal(state.docLoads, 2);
    assert.equal(await page.locator('#plan').getAttribute('data-ver'), '2');
    const restoredY = await page.evaluate(() => Math.round(window.scrollY));
    assert.ok(Math.abs(restoredY - 480) <= 5, `expected scrollY ~480, got ${restoredY}`);
  });

  await runCase('有未保存选项 ⇒ 不 reload，出角标', async (page, state) => {
    state.writeStatus = 503;
    await page.locator('#pick input[value="选乙"]').check();
    await page.clock.runFor(500);
    await page.locator('#pick').getByRole('button', { name: '没交上,再点一次', exact: true }).waitFor();

    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    state.mtime = 2000;
    await page.clock.runFor(80000);

    assert.equal(state.docLoads, 1);
    const hint = page.locator('#plan-update-hint');
    await hint.waitFor({ state: 'visible' });
    assert.equal(await hint.textContent(), '这一页有新版,停手就换上');
  });

  await runCase('输入/textarea 有焦点 ⇒ 不 reload', async (page, state) => {
    const note = page.locator('#pick .note');
    await note.focus();
    assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.tagName), 'TEXTAREA');

    state.mtime = 2000;
    await page.clock.runFor(80000);

    assert.equal(state.docLoads, 1);
    const hint = page.locator('#plan-update-hint');
    await hint.waitFor({ state: 'visible' });
    assert.equal(await hint.textContent(), '这一页有新版,停手就换上');
  });

  await runCase('页面 hidden 时直接 reload 且恢复滚动位置', async (page, state) => {
    await page.evaluate(() => {
      window.scrollTo(0, 420);
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    });
    assert.equal(await page.evaluate(() => Math.round(window.scrollY)), 420);

    state.mtime = 2000;
    const reloaded = page.waitForEvent('load');
    await page.clock.runFor(76000);
    await reloaded;
    await page.clock.runFor(200);

    assert.equal(state.docLoads, 2);
    const restoredY = await page.evaluate(() => Math.round(window.scrollY));
    assert.ok(Math.abs(restoredY - 420) <= 5, `expected scrollY ~420, got ${restoredY}`);
  });
} finally {
  await browser.close();
}

assert.deepEqual(failures, []);
