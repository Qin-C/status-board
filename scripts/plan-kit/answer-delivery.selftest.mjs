// node scripts/plan-kit/answer-delivery.selftest.mjs [shot.png]
// PLAN_TEST_PLAYWRIGHT can point at a locally installed Playwright package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAN_TEST_PLAYWRIGHT || 'playwright');
const plan = fileURLToPath(new URL('../plan.py', import.meta.url));
const filename = 'plansend1207.html';
const url = 'https://plan-test.invalid/' + filename;
const render = input => execFileSync('python3', ['-B', '-c',
  'import runpy,sys; p=runpy.run_path(sys.argv[1]); print(p["build"](p["parse_doc"](sys.stdin.read())))', plan], {
  cwd: dirname(plan), encoding: 'utf8', input,
});
const html = render(`---
title: 答复送达自测
line: 测试线
date: 2026-12-07
status: 提议中
---

**这是一张测试方案页。**

## 确认方案怎么选

\`\`\`decision
要选哪个方案？
cost: 等确认后再安排。
id: pick
- *选甲 | 先采用现有方案。
- 选乙 | 改用新的方案。
\`\`\`
`);
const rowHtml = render(readFileSync(new URL('examples/good-batch-rows.md', import.meta.url), 'utf8'));

const browser = await chromium.launch();
const results = [];
async function test(label, { read = 200, write = 200, cache, copy, answers = {}, rows = false }, check) {
  const page = await browser.newPage();
  page.setDefaultTimeout(3500);
  const posts = [];
  let writeResult = write;
  try {
    await page.addInitScript(({ cache, copy, filename }) => {
      if (cache !== undefined) localStorage.setItem('plan-answers:' + filename, cache);
      if (copy !== undefined) {
        Object.defineProperty(navigator, 'clipboard', { value: undefined });
        document.execCommand = () => {
          if (copy === 'throw') throw new Error('copy denied');
          return copy;
        };
      }
    }, { cache, copy, filename });
    await page.route('**/*', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/' + filename) return route.fulfill({ contentType: 'text/html', body: rows ? rowHtml : html });
      if (pathname === '/_answers') return route.fulfill({ status: read, json: { answers } });
      if (pathname === '/_answer') {
        const body = route.request().postDataJSON();
        posts.push(body);
        if (writeResult === 'network') return route.abort();
        if (writeResult === 200 && body.clear) delete answers[body.id];
        else if (writeResult === 200 && body.id) {
          const { choice, note, ts } = body;
          answers[body.id] = { choice, note, ts };
        }
        return route.fulfill({ status: writeResult, json: { answers,
          submitted: body.submit?.filter(id => answers[id]).length } });
      }
      return route.abort();
    });
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/_answers');
    await page.goto(url);
    await loaded;
    await check(page, posts, status => { writeResult = status; });
    console.log('✓ ' + label);
  } catch (err) {
    results.push(label);
    console.log('✗ ' + label + ' · ' + err.message);
    if (!rows) console.log('  卡上状态 ' + JSON.stringify(await card(page).locator('.ans').textContent().catch(() => null)));
  } finally {
    await page.close();
  }
}
const card = page => page.locator('#pick');
const selected = page => card(page).locator('input[value="选乙"]');
const cache = JSON.stringify({ pick: { choice: '选乙', note: 'plansend1207', ts: '2026-12-07T02:00:00Z' } });

try {
  await test('POST 503 保留选择和补充，点原选项重试，收到 2xx 才显示已交', { write: 503 }, async (page, posts, setWrite) => {
    await selected(page).check();
    await card(page).locator('.note').fill('plansend1207');
    const failed = card(page).getByRole('button', { name: '没交上,再点一次', exact: true });
    await failed.waitFor();
    assert.equal(await selected(page).isChecked(), true);
    assert.equal(await card(page).locator('.note').inputValue(), 'plansend1207');
    assert.equal(await card(page).getByText(/已交/).count(), 0);
    const shot = process.argv[2];
    if (shot) {
      await card(page).locator('.note').blur();
      await card(page).screenshot({ path: shot });
    }
    setWrite(200);
    await selected(page).click();
    await card(page).getByText(/已交/).waitFor();
    assert.deepEqual(posts.map(({ choice, note }) => [choice, note]), [
      ['选乙', 'plansend1207'], ['选乙', 'plansend1207'],
    ]);
  });
  await test('仅补充时网络断开，重载保留草稿，点击按钮才重新发送', { write: 'network' }, async (page, posts, setWrite) => {
    await card(page).locator('.note').fill('plansend1207');
    await card(page).getByRole('button', { name: '没交上,再点一次', exact: true }).waitFor();
    await page.reload();
    await card(page).getByText('这是本机存的,还没同步', { exact: true }).waitFor();
    assert.equal(await card(page).locator('.note').inputValue(), 'plansend1207');
    assert.equal(posts.length, 1);
    setWrite(200);
    await card(page).getByRole('button', { name: '交这份答复', exact: true }).click();
    await card(page).getByText(/已交/).waitFor();
    assert.deepEqual(posts.map(({ choice, note }) => [choice, note]), [
      ['选甲', 'plansend1207'], ['选甲', 'plansend1207'],
    ]);
  });
  await test('GET 503 恢复本机副本并标注来源', { read: 503, cache }, async (page, posts) => {
    await card(page).getByText('这是本机存的,还没同步', { exact: true }).waitFor();
    assert.equal(await selected(page).isChecked(), true);
    assert.equal(await card(page).locator('.note').inputValue(), 'plansend1207');
    assert.equal(posts.length, 0);
  });
  await test('GET 503 且本机副本损坏，明确提示', { read: 503, cache: '{invalid' }, async page => {
    await card(page).getByText('本机副本读不出来', { exact: true }).waitFor();
  });
  await test('整页提交不写自动占位，主动跳过和有补充的行仍可交', { rows: true }, async (page, posts) => {
    const rows = page.locator('.decision[data-row-of]');
    const untouched = rows.nth(0);
    const skipped = rows.nth(1);
    const withNote = rows.nth(2);
    await withNote.locator('.note').fill('plansend1207');
    await page.locator('#row-submit').click();
    await page.locator('#row-submit').getByText('已发给 AI ✓').waitFor();
    const untouchedId = await untouched.getAttribute('id');
    assert.equal(posts.some(body => body.id === untouchedId || body.submit?.includes(untouchedId)), false);
    assert.equal(await untouched.getAttribute('data-answer-placeholder'), 'auto');
    await untouched.getByText('没选', { exact: true }).waitFor();
    await skipped.getByRole('button', { name: '跳过', exact: true }).click();
    await skipped.getByText(/已交.*没选/).waitFor();
    await page.locator('#row-submit').click();
    await page.locator('#row-submit').getByText('已发给 AI ✓').waitFor();
    const skippedId = await skipped.getAttribute('id');
    const noteId = await withNote.getAttribute('id');
    assert.equal(posts.find(body => body.id === skippedId).choice, '跳过');
    assert.equal(posts.find(body => body.id === noteId).note, 'plansend1207');
    assert.deepEqual(posts.at(-1).submit.sort(), [skippedId, noteId].sort());
    await page.reload();
    await skipped.getByText(/已交.*没选/).waitFor();
    await untouched.getByText('没选', { exact: true }).waitFor();
    const cleared = page.waitForResponse(response => {
      const request = response.request();
      return request.method() === 'POST' && request.postDataJSON().clear === true;
    });
    await skipped.getByRole('button', { name: '取消选择', exact: true }).click();
    assert.equal((await cleared).ok(), true);
    await skipped.getByText('没选', { exact: true }).waitFor();
    assert.equal(await skipped.getAttribute('data-answer-placeholder'), 'auto');
    assert.equal(posts.at(-1).id, skippedId);
  });
  for (const copy of [false, 'throw']) {
    await test('execCommand ' + copy + ' 提示手动复制', { copy }, async page => {
      await page.locator('#resp').click();
      await page.locator('#copy').click();
      assert.equal(await page.locator('#ok').textContent(), '没复制上,请手动选中复制');
    });
  }
} finally {
  await browser.close();
}
assert.deepEqual(results, []);
