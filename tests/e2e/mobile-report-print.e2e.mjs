// Mobile touch walkthrough of the Report print buttons and Print Selected panel
// at 390px: the four print/share buttons and the Print Selected confirm/cancel
// buttons must be finger-sized, checkboxes must be at least 24x24, and the
// page must not scroll sideways.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-report-print.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8928);
const CDP_PORT = Number(process.env.CDP_PORT || 9628);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(PORT, '127.0.0.1', () => ok(s));
});

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({ name: 'Mobile report print', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true });
    const g1 = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const g2 = LDV.createGraphShape('g2', 'Vertical', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    p.graphs.g1 = g1; p.graphs.g2 = g2; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1'); renderTabBar(); updateProjectDisplay(); renderMetaPanel();
    return true;
  })()`);
  await sleep(1200);

  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);
  const withinViewport = (list) => list.every((b) => b.right <= 391);

  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  const printBtns = await boxesOf('.print-btn-row .btn');
  check('print buttons are finger-sized and fit the viewport',
    printBtns.length >= 3 && printBtns.every(b => b.h >= 40) && withinViewport(printBtns),
    JSON.stringify(printBtns));

  await page.eval(`document.getElementById('btn-print-selected').click(); true`);
  await sleep(300);
  check('Print Selected panel opens', await page.eval(`getComputedStyle(document.getElementById('print-select-panel')).display !== 'none'`));

  const rows = await boxesOf('#print-select-list .print-select-row, #print-select-list label');
  check('print-select rows are at least 36px tall', rows.length > 0 && rows.every(b => b.h >= 36), JSON.stringify(rows));

  const checks = await boxesOf('#print-select-list input[type="checkbox"]');
  check('print-select checkboxes are at least 24x24', allBig(checks) && checks.length >= 1, `count=${checks.length}`);

  const actions = await boxesOf('.print-select-actions .btn');
  check('print-select action buttons are finger-sized',
    actions.length === 2 && actions.every(b => b.h >= 40) && withinViewport(actions), JSON.stringify(actions));

  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}
if (failures > 0) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log('all checks passed');
