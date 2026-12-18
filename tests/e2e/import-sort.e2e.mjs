// End-to-end check of the alphabetical ordering in the Import Workspace.
//
// The complaint this guards: a batch of .TIL files arrived in the order the file picker (or
// the drag) handed them over, and the staged imports appeared in the order the graphs
// happened to be clicked. Both lists are now read alphabetically — the queue by file name,
// and the staged rows by the source file they came from, keeping each file's own graph order.
//
//   node tests/e2e/import-sort.e2e.mjs
//
// The files are loaded newest-name-first on purpose. Everything asserted comes from the
// running app's own DOM: the card names, the staged rows' "From …" lines, and the two
// ordering controls (the row arrows and the header's A–Z button).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const OLDER = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const NEWER = join(repo, 'data/examples/03 - Sample A, Horizontal, 30-1000 MHz.TIL');
const NAMES = {
  older: '01 - Sample A, Vertical, 30-1000 MHz.TIL',
  newer: '03 - Sample A, Horizontal, 30-1000 MHz.TIL',
};
const HTTP_PORT = Number(process.env.PORT || 8806);
const CDP_PORT = Number(process.env.CDP_PORT || 9406);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise(done => server.listen(HTTP_PORT, '127.0.0.1', () => done(server)));
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const cardNames = `Array.from(document.querySelectorAll('#iws-file-list .iws-file-name')).map(e => e.textContent)`;
const ruleMetas = `Array.from(document.querySelectorAll('#iws-rule-list .iws-rule-meta')).map(e => e.textContent)`;

/** Open one file's card on its Manual tab, pick everything and stage it as individual traces. */
async function stageEach(page, fileName) {
  await page.eval(`(() => {
    const box = Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
      .find(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(fileName)});
    if (!box) return false;
    box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await sleep(300);
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    const tab = box && Array.from(box.querySelectorAll('.iws-file-tab')).find(t => t.dataset.tab === 'manual');
    if (tab) tab.click();
    return !!tab;
  })()`);
  await sleep(400);
  await page.eval(`document.getElementById('iws-pick-all').click()`);
  await sleep(300);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(500);
}

/** The n-th staged row's "From …" line, shortened to the file name it starts with. */
const fromOf = (metas, index) => {
  const match = /^From ([^→]+) →/.exec(metas[index] || '');
  return match ? match[1].trim() : '';
};

/** Click a row's own arrow (↑ or ↓). */
async function moveRow(page, index, arrow) {
  await page.eval(`(() => {
    const rows = document.querySelectorAll('#iws-rule-list .iws-rule');
    const btn = Array.from(rows[${index}].querySelectorAll('.iws-mini')).find(b => b.textContent === ${JSON.stringify(arrow)});
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await sleep(400);
}

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);

  // ---- 1. The source queue reads alphabetically, whatever the picker's order was ----
  await setFileInput(page, '#import-ws-input', [NEWER, OLDER]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 2`, { timeoutMs: 60000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 2`, { timeoutMs: 60000 });

  const cards = await page.eval(cardNames);
  check('the two queued files are listed alphabetically, not in the order they were picked',
    JSON.stringify(cards) === JSON.stringify([NAMES.older, NAMES.newer]),
    JSON.stringify(cards));

  // ---- 2. Staged imports group under their source file, not under the click order ----
  // Staged newest-file-first: the first row must still be the older file's import.
  await stageEach(page, NAMES.newer);
  await stageEach(page, NAMES.older);

  let metas = await page.eval(ruleMetas);
  check('two staged imports are listed', metas.length === 2, `${metas.length} rows`);
  check('the staged imports are ordered by source file, not by staging time',
    metas.length === 2 && fromOf(metas, 0) === NAMES.older && fromOf(metas, 1) === NAMES.newer,
    JSON.stringify(metas.map((m, i) => fromOf(metas, i))));
  check('the header offers the A–Z control once there is an order to change',
    await page.eval(`getComputedStyle(document.getElementById('iws-sort-rules')).display !== 'none'`));

  // ---- 3. A manual move is respected, and the next Add does not silently undo it ----
  await moveRow(page, 0, '↓');
  metas = await page.eval(ruleMetas);
  check('the down arrow moves a row, as it says',
    fromOf(metas, 0) === NAMES.newer && fromOf(metas, 1) === NAMES.older,
    JSON.stringify(metas.map((m, i) => fromOf(metas, i))));

  await stageEach(page, NAMES.newer);
  metas = await page.eval(ruleMetas);
  check('a new staged import appends while the user has set a manual order',
    metas.length === 3 && fromOf(metas, 0) === NAMES.newer && fromOf(metas, 1) === NAMES.older
      && fromOf(metas, 2) === NAMES.newer,
    JSON.stringify(metas.map((m, i) => fromOf(metas, i))));

  // ---- 4. A–Z puts it back: files alphabetical, each file's rows in staging order ----
  await page.eval(`document.getElementById('iws-sort-rules').click()`);
  await sleep(400);
  metas = await page.eval(ruleMetas);
  check('A–Z regroups the queue by source file',
    metas.length === 3 && fromOf(metas, 0) === NAMES.older && fromOf(metas, 1) === NAMES.newer
      && fromOf(metas, 2) === NAMES.newer,
    JSON.stringify(metas.map((m, i) => fromOf(metas, i))));
  check('the same file\'s rows keep the order they were staged in',
    /^From 01/.test(metas[0]) && /^From 03/.test(metas[1]) && /^From 03/.test(metas[2]),
    JSON.stringify(metas.map(m => m.slice(0, 46))));

  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
