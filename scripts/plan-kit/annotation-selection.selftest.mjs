// node scripts/plan-kit/annotation-selection.selftest.mjs
// 需要 Playwright 和 Chromium。隔离 HOME 可用 ANNOTATION_TEST_PLAYWRIGHT 指定本机 Playwright
// 的包目录，再用 PLAYWRIGHT_BROWSERS_PATH 指定浏览器缓存。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  try { return require(process.env.ANNOTATION_TEST_PLAYWRIGHT || 'playwright'); }
  catch (err) {
    throw new Error('需要 Playwright。安装后可通过 ANNOTATION_TEST_PLAYWRIGHT 指向包目录。', { cause: err });
  }
}

const { chromium } = loadPlaywright();
const temp = await mkdtemp(join(tmpdir(), 'plan-annotation-'));
const draft = `---
title: 11-28 周复查
line: 测试线
date: 2026-11-28
status: 提议中
annotate: true
---

**这周板上漏掉的事少了，** 还要复查两处。

## 我决定做的两件事

两件都不用你动手，回头我来复查。

## 核过的事

这两件已经核对。

## 接下来

下周再看数据。

## 备注

这里保留原话。
`;

let browser;
try {
  const file = join(temp, 'weekly-1128.html');
  const plan = fileURLToPath(new URL('../plan.py', import.meta.url));
  const html = execFileSync('python3', ['-B', '-c',
    'import runpy, sys; p = runpy.run_path(sys.argv[1]); print(p["build"](p["parse_doc"](sys.stdin.read())))', plan],
    { cwd: dirname(plan), input: draft, encoding: 'utf8' });
  await writeFile(file, html);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.goto(pathToFileURL(file).href);
  assert.match(await page.locator('#plan h1').textContent(), /11-28 周复查/);
  assert.equal(await page.locator('#plan > section').count(), 4);

  async function check(label, selectionSuffix, quote, expectedStart) {
    await page.locator('#anno-pick').waitFor({ state: 'visible' });
    const info = await page.evaluate(() => {
      const selection = getSelection(), range = selection.getRangeAt(0);
      const start = range.startContainer;
      const element = start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement;
      return {
        selection: selection.toString(), start: element.tagName + '.' + element.className,
        offset: range.startOffset, hidden: document.querySelector('#anno-pick').hidden,
      };
    });
    console.log(label, JSON.stringify(info));
    assert.ok(info.selection.endsWith(selectionSuffix), label);
    assert.equal(info.start, expectedStart, label);
    assert.equal(info.hidden, false, label);
    await page.locator('#anno-pick').click();
    assert.equal(await page.locator('#anno-quote').textContent(), quote, label);
    await page.locator('#anno-close').click();
  }

  const paragraphQuote = '两件都不用你动手，';
  const [a,b] = await page.evaluate(length => {
    const node = document.querySelector('#s1 > p').firstChild;
    const range = document.createRange();
    range.setStart(node, 0); range.setEnd(node, length);
    const rect = range.getClientRects()[0];
    const number = document.querySelector('#s1 h2 .n').getBoundingClientRect();
    return [[number.right - 2, (number.top + number.bottom) / 2], [rect.right - 2, (rect.top + rect.bottom) / 2]];
  }, paragraphQuote.length);
  await page.mouse.move(...a);
  await page.mouse.down();
  await page.mouse.move(...b, { steps: 5 });
  await page.mouse.up();
  await check('鼠标从序号末尾拖进正文', paragraphQuote, '我决定做的两件事', 'SPAN.n');

  await page.evaluate(length => {
    const heading = document.querySelector('#s1 h2 .t').firstChild;
    const paragraph = document.querySelector('#s1 > p').firstChild;
    const range = document.createRange();
    range.setStart(heading, heading.length); range.setEnd(paragraph, length);
    const selection = getSelection();
    selection.removeAllRanges(); selection.addRange(range);
  }, paragraphQuote.length);
  await check('起点在节标题末尾但只划到了正文', paragraphQuote, paragraphQuote, 'SPAN.t');

  const leadQuote = '这周板上漏掉的事少了，';
  await page.evaluate(length => {
    const lead = document.querySelector('.lead');
    const range = document.createRange();
    range.setStart(lead.parentElement, Array.from(lead.parentElement.childNodes).indexOf(lead));
    range.setEnd(lead.querySelector('b').firstChild, length);
    const selection = getSelection();
    selection.removeAllRanges(); selection.addRange(range);
  }, leadQuote.length);
  await check('开头结论的选区从 main 子节点边界开始', leadQuote, leadQuote, 'MAIN.');
  console.log('批注选区 3/3 通过');
} finally {
  try { await browser?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
}
