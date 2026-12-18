// Does a page load draw the traces, or does the chart stay empty until something moves it?
//
// The report this exists to answer: "When I load a page, I don't see a graph. Until I move the
// graph or zoom in, then I see the traces."
//
// What it was: the app opens a view by naming its traces to the worker (`ADD_TRACES`, ids only)
// and asking straight away for the window it is showing (`REQUEST_VIEWPORT_DATA`, plus
// `REQUEST_FULL_RANGE_DATA` for the print/peaks data). On a view the worker has never held —
// which is every view after a page load — it answers all three in order: `TRACE_DATA_NEEDED`
// naming the traces it lacks, then both window requests **with no frames in them**. The app
// handed the traces over and stopped there, so the reply that opened the view was spent: axis,
// grid and limit lines drawn, every trace dataset at zero points, until the first wheel tick or
// drag raised a fresh request. `reaskWindowsAfterTraceData()` in graph_viewer.html is the fix —
// the same two windows are asked for again once the traces have been handed over, one round
// trip, and only on a view the worker did not already hold.
//
// Measured on the owner's own DO160D test (61 traces, auto-restored page load, no input at all;
// 56 of the 61 traces carry more than one point — the file itself holds five one-point runs):
//
//   before   coloured ink 1 109 px, 0 points across all 61 trace datasets, `fullRangeCache` empty
//   after    coloured ink 130 398 px, 18 997 points, `fullRangeCache` holding all 61 traces —
//            the same picture the import itself paints
//
// Usage:
//   node tests/e2e/load-draws-traces.e2e.mjs
//
// Env:
//   SHOT=<dir>   also write the two PNGs (01-after-import / 02-after-reload)
//   HEADFUL=1    run with a visible window
//   GPU=1        run with the browser's GPU instead of software rasterisation
//   CDP_PORT=…   the debugging port (default 9413)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const SHOT_DIR = process.env.SHOT || null;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.til': 'application/octet-stream', '.TIL': 'application/octet-stream' };

let failures = 0;
function check(what, ok, detail) {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? `\n        ${detail}` : ''}`);
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(0, '127.0.0.1', () => ok(s));
});
const URL_BASE = `http://127.0.0.1:${server.address().port}/graph_viewer.html`;

// The trace ink is read off the chart's own canvas through getImageData: pixels that are
// coloured (a trace or a coloured limit line) against everything the page paints. Grid, axis
// text and frame are near-grey, so they do not count; a chart with no traces shows only the
// few hundred coloured pixels of the limit lines' legend marks.
const INK = `(() => {
  const c = document.getElementById('emcChart');
  if (!c || !c.width) return null;
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let colored = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 16) continue;
    const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
    if (mx - mn > 40 && mx > 70) colored++;
  }
  return colored;
})()`;

// What the chart holds, and what it was given: the trace datasets' own lengths, how many chart
// elements Chart.js positioned, and whether the worker's full-extent cache was filled too.
const STATE = `(() => {
  const out = { restored: Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) };
  if (typeof emcChart === 'undefined' || !emcChart) return out;
  const ds = emcChart.data.datasets.filter((d) => d && d.traceId);
  out.traces = ds.length;
  out.withPoints = ds.filter((d) => d.data && d.data.length > 1).length;
  out.points = ds.reduce((n, d) => n + (d.data ? d.data.length : 0), 0);
  out.positioned = ds.filter((d) => {
    const m = emcChart.getDatasetMeta(emcChart.data.datasets.indexOf(d));
    return m && m.visible && m.data && m.data.length > 1;
  }).length;
  out.fullRange = typeof fullRangeCache === 'object' && fullRangeCache ? Object.keys(fullRangeCache).length : -1;
  out.x = emcChart.scales.x ? [Math.round(emcChart.scales.x.min), Math.round(emcChart.scales.x.max)] : null;
  return out;
})()`;

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The import, as the other harnesses drive it: the real workspace, the file's twelve graph
 *  chips, each preview added, one commit. */
async function importFixture(page) {
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`(() => {
    const h = document.querySelector('#iws-file-list .iws-file .iws-hint');
    return !!h && !!h.textContent && !/parsing/.test(h.textContent);
  })()`, { timeoutMs: 300000 });
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`, { timeoutMs: 60000 });
  const chips = await page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`);
  for (let i = 0; i < chips; i++) {
    await page.eval(`(() => { const c = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      if (c[${i}]) c[${i}].click(); return true; })()`);
    await page.waitFor(`(() => { const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0; })()`, { timeoutMs: 120000 });
    await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
    await page.waitFor(`document.querySelectorAll('#iws-rule-list .iws-rule').length === ${i + 1}`, { timeoutMs: 60000 });
  }
  await page.click('#iws-commit');
  await page.waitFor(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) > 0`, { timeoutMs: 120000 });
}

let browser = null;
try {
  browser = await launch({ port: Number(process.env.CDP_PORT || 9413), extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
  await page.goto(URL_BASE, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 30000 });
  await importFixture(page);
  await sleep(4000);

  const before = await page.eval(STATE), inkBefore = await page.eval(INK);
  console.log(`imported: ${before.traces} traces, ${before.points} points, ${inkBefore} px of ink`);
  check('the import itself draws its traces (so the reload check has a baseline to match)',
    before.traces > 0 && before.withPoints >= before.traces * 0.9 && inkBefore > 20000,
    JSON.stringify({ ...before, inkBefore }));
  if (SHOT_DIR) await page.screenshot(join(SHOT_DIR, '01-after-import.png'));

  // Save it locally, so the page load has a project to auto-restore (this is the path the
  // report describes: open the site, the last project comes back).
  page.queueDialogs([{ accept: true, text: 'Load Draws Traces' }]);
  await page.eval(`document.getElementById('btn-project-save').click()`);
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 60000 });
  await page.waitFor(`readLocalProjectManifest().some((m) => m.id === localStorage.getItem('labviewer:currentProjectId'))`,
    { timeoutMs: 60000 });
  await sleep(2500); // let the IndexedDB blob write land
  console.log(`saved locally as ${await page.eval(`localStorage.getItem('labviewer:currentProjectId')`)}`);

  // ---- the page load, and then nothing at all: no pointer, no wheel, no key ----
  await page.goto(URL_BASE, { waitMs: 1200 });
  await page.waitFor(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) > 0`, { timeoutMs: 120000 });
  const deadline = Date.now() + 30000;
  let after = await page.eval(STATE);
  while (after.withPoints < before.withPoints && Date.now() < deadline) {
    await sleep(250);
    after = await page.eval(STATE);
  }
  const inkAfter = await page.eval(INK);
  if (SHOT_DIR) await page.screenshot(join(SHOT_DIR, '02-after-reload.png'));
  console.log(`after reload, untouched: ${after.traces} traces, ${after.withPoints} with points, `
    + `${after.points} points, ${after.positioned} positioned, fullRangeCache ${after.fullRange}, ${inkAfter} px of ink`);

  check('a page load restores the project', after.restored > 0 && after.traces === before.traces,
    `${after.restored} traces in the model, ${after.traces} on the chart`);
  check('every trace the import drew is drawn again by the load, with no input at all',
    after.withPoints >= before.withPoints && after.points >= before.points * 0.98,
    `${after.withPoints}/${before.withPoints} traces have points, ${after.points} against ${before.points} points`);
  check('Chart.js positioned those points, not just the arrays',
    after.positioned > 0 && after.positioned === after.withPoints,
    `${after.positioned} positioned of ${after.withPoints} with points`);
  check('the full-extent reply landed too (peaks/print data, same round trip)',
    after.fullRange >= before.traces * 0.9, `fullRangeCache holds ${after.fullRange} of ${before.traces}`);
  check('the traces are actually inked on the chart',
    inkAfter > inkBefore * 0.5, `${inkAfter} px after the reload against ${inkBefore} px after the import`);
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
