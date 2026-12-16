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
const longPara =
  '在多阶段方案评审与读本合稿的真实协作场景中，评审者经常需要一次划选超过两百字的完整论述段落，' +
  '用来指出整段论证的前提假设、数据口径以及落地步骤之间的衔接缺口。如果前端在提交批注时悄悄将选中文本截断到两百个字符，' +
  '那么不仅后端收到的原文引用会丢失后半段核心约束，而且页面刷新后重新定位时也会出现高亮只覆盖半截的问题。' +
  '因此本次通用修复要求完整保留超两百字和跨多段原文，并在刷新、版本切换、重复短句识别与历史旧批注回显时均保持精准定位与零误标，' +
  '同时确保未修改内容不重复提交，真正覆盖工程落地的全链路验收标准。';
const dupSentence = '关键里程碑验收口径一致。';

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

第二段补充说明：跨段落划选必须完整保留两段文字，不能只截留第一段。

## 超长与重复文

${longPara}

甲方案说明：${dupSentence}甲方案收尾。

中间分隔段落。

乙方案说明：${dupSentence}乙方案收尾。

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
  await check('鼠标从序号末尾拖进正文（完整跨块）', paragraphQuote, '我决定做的两件事\n' + paragraphQuote, 'SPAN.n');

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

  // 4. 跨两段完整划选（不再只取首段）
  const crossExpected = await page.evaluate(() => {
    const ps = document.querySelectorAll('#s1 > p');
    const r = document.createRange();
    r.setStart(ps[0].firstChild, 0);
    r.setEnd(ps[1].firstChild, ps[1].firstChild.length);
    const s = getSelection();
    s.removeAllRanges(); s.addRange(r);
    return ps[0].textContent + '\n' + ps[1].textContent;
  });
  await page.locator('#anno-pick').waitFor({ state: 'visible' });
  await page.locator('#anno-pick').click();
  assert.equal(await page.locator('#anno-quote').textContent(), crossExpected, '跨多段必须完整保留');
  await page.locator('#anno-close').click();

  // 5. 超 200 字完整保留
  assert.ok(longPara.length > 220);
  await page.evaluate(() => {
    const p = document.querySelector('#s2 > p');
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = getSelection();
    s.removeAllRanges(); s.addRange(r);
  });
  await page.locator('#anno-pick').waitFor({ state: 'visible' });
  await page.locator('#anno-pick').click();
  assert.equal((await page.locator('#anno-quote').textContent()).length, longPara.length, '超 200 字不可截断');
  await page.locator('#anno-close').click();

  // 6. 重复文不误定位 + 版本隔离 + 旧批注可读（含正文改写进未定位条）
  const restoreCheck = await page.evaluate(({ dup }) => {
    const ps = Array.from(document.querySelectorAll('#s2 > p'));
    const pDup1 = ps[1], pDup2 = ps[3];
    const dupOff = pDup2.textContent.indexOf(dup);
    // Construct v2 annotation targeting ONLY the 2nd occurrence (sb=4 in #s2: h2.t=0, long=1, dup1=2, mid=3, dup2=4)
    const metaDup2 = {
      v: 2, sec: 's2', ver: 0, sb: 4, so: dupOff, eb: 4, eo: dupOff + dup.length,
      lens: [dup.length],
      pre: pDup2.textContent.slice(Math.max(0, dupOff - 24), dupOff),
      suf: pDup2.textContent.slice(dupOff + dup.length, dupOff + dup.length + 24),
      bh: ''
    };
    // Construct v2 annotation for s3 version=1 (must NOT show on v0!)
    const metaV1 = {
      v: 2, sec: 's3', ver: 1, sb: 0, so: 0, eb: 0, eo: 6,
      lens: [6], pre: '', suf: '', bh: ''
    };
    // Construct legacy annotation (no choice metadata) on s4 ('这里保留原话。')
    // And an orphaned legacy annotation whose text no longer exists
    window.__planKitAnnoV2.restore({
      'anno-11111111.4.6': { quote: dup, note: '仅标乙方案', choice: 'anno52:' + JSON.stringify(metaDup2) },
      'anno-22222222.0.0': { quote: '下周再看数据', note: '仅限 v1 显示', choice: 'anno52:' + JSON.stringify(metaV1) },
      'anno-33333333.99.0': { quote: '这里保留原话。', note: '旧版无 meta 批注应可读' },
      'anno-44444444.99.0': { quote: '已删除的旧正文句子', note: '改写后应进入未定位条' }
    });
    return {
      dup1Marks: pDup1.querySelectorAll('mark.anno-mark').length,
      dup2Marks: pDup2.querySelectorAll('mark.anno-mark').length,
      s3MarksOnV0: document.querySelectorAll('#s3 mark.anno-mark').length,
      s4LegacyMarks: document.querySelectorAll('#s4 mark.anno-mark').length,
      orphanBarText: (document.querySelector('.anno-orphan-bar') || {}).textContent || ''
    };
  }, { dup: dupSentence });
  assert.equal(restoreCheck.dup1Marks, 0, '重复文不可误标第 1 处');
  assert.equal(restoreCheck.dup2Marks, 1, '重复文应精确标第 2 处');
  assert.equal(restoreCheck.s3MarksOnV0, 0, 'v1 批注不可在 v0 串标');
  assert.equal(restoreCheck.s4LegacyMarks, 1, '旧版无 meta 批注应可读可高亮');
  assert.ok(restoreCheck.orphanBarText.includes('改写后应进入未定位条'), '正文变动后的旧批注应进入未定位条仍可读');

  // 7. 跨三段长引用完整保留
  const cross3Expected = await page.evaluate(() => {
    const ps = Array.from(document.querySelectorAll('#s2 > p'));
    const r = document.createRange();
    r.setStart(ps[0].firstChild, 0);
    r.setEnd(ps[2].firstChild, ps[2].firstChild.length);
    const s = getSelection();
    s.removeAllRanges(); s.addRange(r);
    return ps[0].textContent + '\n' + ps[1].textContent + '\n' + ps[2].textContent;
  });
  await page.locator('#anno-pick').waitFor({ state: 'visible' });
  await page.locator('#anno-pick').click();
  const cross3Got = await page.locator('#anno-quote').textContent();
  assert.equal(cross3Got, cross3Expected, '跨三段长引用必须完整保留');
  assert.equal(cross3Got.split('\n').length, 3, '跨三段必须保留 3 段换行');
  await page.locator('#anno-close').click();

  // 8. 超 16000 字不可静默截断（17500 ASCII 字符，在 65536 字节内）
  const over16kExpected = await page.evaluate(() => {
    const sec = document.querySelector('#s4');
    const p = document.createElement('p');
    p.id = 'test-over-16k';
    p.textContent = 'A'.repeat(17500);
    sec.appendChild(p);
    p.scrollIntoView({ block: 'start' });
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = getSelection();
    s.removeAllRanges(); s.addRange(r);
    return p.textContent;
  });
  await page.locator('#anno-pick').waitFor({ state: 'visible' });
  await page.locator('#anno-pick').click();
  assert.equal((await page.locator('#anno-quote').textContent()).length, over16kExpected.length, '超 16000 字不可静默截断');
  await page.locator('#anno-close').click();

  // 9. 超服务端 65536 字节真实限制时明确提示并完整保留原文与意见（不截断、不关闭、不清空）
  const over64kQuote = await page.evaluate(() => {
    const sec = document.querySelector('#s4');
    const p = document.createElement('p');
    p.id = 'test-over-64k';
    p.textContent = '测'.repeat(24000); // 72000 UTF-8 bytes > 65536
    sec.appendChild(p);
    p.scrollIntoView({ block: 'start' });
    const r = document.createRange();
    r.selectNodeContents(p);
    const s = getSelection();
    s.removeAllRanges(); s.addRange(r);
    return p.textContent;
  });
  await page.locator('#anno-pick').waitFor({ state: 'visible' });
  await page.locator('#anno-pick').click();
  assert.equal((await page.locator('#anno-quote').textContent()).length, over64kQuote.length, '超限打开编辑器时原文也不可静默截断');
  const draftNote = '超限时这条意见和原文都必须保留';
  await page.locator('#anno-note').fill(draftNote);
  await page.locator('#anno-send').click();
  const limitCheck = await page.evaluate(() => ({
    open: document.getElementById('anno-editor').open,
    status: document.getElementById('anno-status').textContent,
    quoteLen: document.getElementById('anno-quote').textContent.length,
    note: document.getElementById('anno-note').value,
  }));
  assert.equal(limitCheck.open, true, '超 65536 字节时弹窗应保持打开');
  assert.match(limitCheck.status, /65536/, '应提示服务端 65536 字节限制');
  assert.match(limitCheck.status, /保留/, '应提示原文和意见已保留');
  assert.equal(limitCheck.quoteLen, over64kQuote.length, '超限时原文引用必须完整保留');
  assert.equal(limitCheck.note, draftNote, '超限时用户输入意见必须完整保留');
  await page.locator('#anno-close').click();

  console.log('批注选区与通用跨三段/超16000字/超65536字节提示留原文/重复文/版本/旧批注 9/9 通过');
} finally {
  try { await browser?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
}
