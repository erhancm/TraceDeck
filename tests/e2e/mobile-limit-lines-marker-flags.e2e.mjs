// Mobile touch walkthrough of the Limit Lines and Marker Flag Settings cards at
// 390px: every control must be a finger-sized tap target and the page must not
// scroll sideways.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-limit-lines-marker-flags.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8939);
const CDP_PORT = Number(process.env.CDP_PORT || 9639);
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
    const p = LDV.normalizeProjectShape({ name: 'Mobile limit/marker', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.limits = {
      'limit-cispr11-a-3m': { label: 'CISPR 11 Class A (3m)', color: '#ef4444', thickness: 2, dashType: 'dashed', defaultChecked: false, data: [{x:30,y:50},{x:230,y:50},{x:230,y:57},{x:1000,y:57}] }
    };
    p.graphs.g1 = g; p.currentGraphId = 'g1';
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
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list, minW, minH) => list.length > 0 && list.every((b) => b.w >= minW && b.h >= minH);
  const withinViewport = (list) => list.every((b) => b.w <= 390);

  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  // Limit Lines card (normal viewer mode)
  const limitChecks = await boxesOf('.card[data-resize-key="limit-lines"] #all-limit-lines input[type="checkbox"]');
  check('limit-line checkboxes are at least 24x24', allBig(limitChecks, 24, 24), JSON.stringify(limitChecks));

  const limitColors = await boxesOf('.card[data-resize-key="limit-lines"] #all-limit-lines input[type="color"]');
  check('limit-line colour pickers are at least 36px tall', allBig(limitColors, 36, 36), JSON.stringify(limitColors));

  const limitSelects = await boxesOf('.card[data-resize-key="limit-lines"] #all-limit-lines select');
  check('limit-line selects are at least 36px tall', allBig(limitSelects, 40, 36), JSON.stringify(limitSelects));

  // Marker Flag Settings card
  const markerSelects = await boxesOf('.card[data-resize-key="marker-flags"] select');
  check('marker-flags selects are at least 32px tall', allBig(markerSelects, 200, 32), JSON.stringify(markerSelects));

  const markerColors = await boxesOf('.card[data-resize-key="marker-flags"] input[type="color"]');
  check('marker-flags colour picker is at least 36px tall', allBig(markerColors, 40, 36), JSON.stringify(markerColors));

  const markerLabels = await boxesOf('.card[data-resize-key="marker-flags"] .checkbox-label');
  check('marker-flags checkbox labels are at least 32px tall', allBig(markerLabels, 100, 32), JSON.stringify(markerLabels));

  const markerChecks = await boxesOf('.card[data-resize-key="marker-flags"] .checkbox-label input[type="checkbox"]');
  check('marker-flags checkboxes are at least 24x24', allBig(markerChecks, 24, 24), JSON.stringify(markerChecks));

  await browser.close();
} finally {
  server.close();
}
process.exit(failures ? 1 : 0);