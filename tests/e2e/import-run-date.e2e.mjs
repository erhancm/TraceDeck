// End-to-end check that an imported run is filed under the day the test was performed.
//
// A .TIL stores a timestamp on every object it writes. The first one is the profile's own
// session stamp — the date TILE prints in the document — and the Import Workspace reads it,
// shows it on the file card, and gives it to the run it creates on commit. Before this, every
// imported run was dated with the day the file happened to be imported.
//
//   node tests/e2e/import-run-date.e2e.mjs
//   PORT=8807 CDP_PORT=9407 node tests/e2e/import-run-date.e2e.mjs
//
// Everything asserted is read out of the running app: the fact chip the renderer built from
// the parsed file, the hint the target select rewrote, and the run the real commit button
// created in the project model.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
// Small enough to keep this test quick, and it carries a real stamp: its first object was
// written 2026-06-01 07:38:37 UTC.
const TIL = join(repo, 'data/testfile.TIL');
const TIL_DATE = '2026-06-01T07:38:37.000Z';
const HTTP_PORT = Number(process.env.PORT || 8807);
const CDP_PORT = Number(process.env.CDP_PORT || 9407);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  // ---- 1. A test to import into, created the way the owner creates one ----
  await page.click('#tg-add-test');
  await page.fill('#tg-add-eut-name', 'FAP V5.3');
  await page.fill('#tg-add-mode-name', 'QTP');
  await page.fill('#tg-add-name', 'DO-160D Radiated Emissions');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });
  const testId = await page.eval('Object.keys(projectState.project.tests)[0]');

  // ---- 2. The file card says when the test was performed ----
  await page.click('#btn-import-traces');
  await sleep(400);
  await setFileInput(page, '#import-ws-input', [TIL]);
  await page.waitFor(`document.querySelector('#iws-file-list .iws-file-name')`, { timeoutMs: 60000 });
  await page.waitFor(`!/parsing/.test((document.querySelector('#iws-file-list .iws-file .iws-hint') || {}).textContent || '')`, { timeoutMs: 60000 });
  // The card opens on a click of its header; the facts live in the body.
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (box && !box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
  })()`);
  await sleep(400);
  const expected = await page.eval(`new Date(${JSON.stringify(TIL_DATE)}).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })`);
  const facts = await page.eval(`Array.from(document.querySelectorAll('#iws-file-list .iws-fact')).map(e => e.textContent)`);
  check('the queued file card carries the test date read from the profile',
    facts.includes('Test date: ' + expected),
    JSON.stringify({ facts: facts.slice(0, 4), expected }));

  // ---- 3. Stage the graph the file names, so there is something to commit ----
  await page.waitFor(`document.querySelectorAll('#iws-graph-chip-bar .iws-graph-chip, .iws-graph-chip').length > 0`, { timeoutMs: 60000 });
  await page.eval(`document.querySelector('.iws-graph-chip').click()`);
  await page.waitFor(`document.getElementById('iws-graph-preview-overlay').classList.contains('active')`, { timeoutMs: 30000 });
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await page.waitFor(`/1 staged/.test((document.getElementById('iws-stage-count') || {}).textContent || '')`, { timeoutMs: 30000 });

  // ---- 4. Point the import at the test, and the hint says which date the run gets ----
  await page.eval(`(() => {
    const sel = document.getElementById('iws-org-test');
    sel.value = ${JSON.stringify(testId)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);
  const hint = await page.eval(`document.getElementById('iws-org-hint').textContent`);
  check('the commit hint names the run date before anything is committed',
    hint.includes('dated ' + expected),
    JSON.stringify({ hint }));

  // The landing block has to name the view the way the tab bar does — by its role and the
  // test it belongs to — rather than by the file name it was imported from.
  const landingScope = await page.eval(`(document.querySelector('.iws-landing-scope') || {}).textContent || ''`);
  check('the staged row names the role and test of the view it will land in',
    /^Horizontal view · FAP V5\.3 \/ QTP \/ DO-160D Radiated Emissions · planned \(no run\)$/.test(landingScope),
    JSON.stringify({ landingScope }));
  const landingGroups = await page.eval(`(document.querySelector('.iws-dest-select') || {}).innerHTML || ''`);
  check('and its choices are grouped under the test, with the view named by role',
    /<optgroup label="FAP V5\.3 \/ QTP \/ DO-160D Radiated Emissions">/.test(landingGroups)
      && /Vertical · planned/.test(landingGroups),
    JSON.stringify({ landingGroups: landingGroups.slice(0, 260) }));

  // ---- 5. Commit, and the new run is filed under the test's date, not today ----
  const runsBefore = await page.eval('Object.keys(projectState.project.runs).length');
  await page.click('#iws-commit');
  await page.waitFor(`Object.keys(projectState.project.runs).length > ${runsBefore}`, { timeoutMs: 30000 });
  const run = await page.eval(`(() => {
    const p = projectState.project;
    const runs = Object.values(p.runs);
    const newest = runs[runs.length - 1];
    const viewIds = Object.keys(newest.views);
    const graph = viewIds.length ? p.graphs[newest.views[viewIds[0]]] : null;
    return { date: newest.date, views: viewIds, traces: graph && graph.traces ? graph.traces.length : 0 };
  })()`);
  check('the run carries the profile\'s date and time, not the import day',
    run.date === TIL_DATE,
    JSON.stringify(run));
  // The file's one graph is the vertical sweep, so the run holds it as its vertical view.
  check('and it holds the staged graph as its view',
    run.views.length === 1 && run.views[0] === 'vertical' && run.traces > 0,
    JSON.stringify(run));

  // The file card's chip and the run date are the same instant, seen twice.
  const runDateLocal = await page.eval(`new Date(${JSON.stringify(run.date)}).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })`);
  check('the run date the organizer shows is the date the card promised',
    runDateLocal === expected,
    JSON.stringify({ runDateLocal, expected }));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
