// Tab-bar overflow is measured off the caller's synchronously forced layout and applied on
// the next animation frame, coalescing repeated requests.
//
// Reading scrollWidth inside renderTabBar / switchToGraph laid out every panel that had just
// been rebuilt (3-5 ms on a 16-view project). This pins the deferred behavior while keeping
// the visual state correct after the frame:
//   1. renderTabBar schedules the overflow check: the class flips in the next animation
//      frame, not synchronously inside the load/click handler.
//   2. Multiple requests in the same frame coalesce and still settle on the right state.
//   3. Fewer views remove has-overflow (scroll buttons hide) on the next frame.
//   4. A view tab click updates the active marker immediately and the overflow state still
//      matches the actual bar after the frame.
//   5. A window resize re-checks overflow after its debounce.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/tab-overflow-deferred.e2e.mjs
//   PORT=8898 CDP_PORT=9498 node tests/e2e/tab-overflow-deferred.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8898);
const CDP_PORT = Number(process.env.CDP_PORT || 9498);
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
      if (path.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not mocked"}'); return; }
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

const seedScript = (count) => `(() => {
  const p = LDV.normalizeProjectShape({
    name: 'Overflow defer', currentGraphId: 'view-0', graphs: {},
    sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
    showManualMarkers: true,
  });
  for (let v = 0; v < ${count}; v++) {
    const g = LDV.createGraphShape('view-' + v, 'View ' + v, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.traces = [{ id: 'tr-' + v, label: 'Trace ' + v, borderColor: '#2563eb', hidden: false,
      freqs: [30, 100, 1000], amps: [40, 45, 35] }];
    p.graphs[g.id] = g;
  }
  p.currentGraphId = 'view-0';
  projectState.project = p;
  tgResetForProject();
  loadGraphIntoUI('view-0');
  return true;
})()`;

const overflowState = `(() => {
  const w = document.getElementById('graph-tab-bar-wrapper');
  const b = document.getElementById('graph-tab-bar');
  const btn = document.getElementById('tab-scroll-left');
  return {
    marked: w.classList.contains('has-overflow'),
    actual: b.scrollWidth > b.clientWidth,
    btnShown: !!btn && getComputedStyle(btn).display !== 'none' && getComputedStyle(btn).visibility !== 'hidden',
  };
})()`;

const nextFrame = `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`;

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1100,900'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof LDV !== 'undefined' && typeof renderTabBar === 'function'`, { timeoutMs: 20000 });

  // ---- 1. Overflow appears on the frame after renderTabBar, not inside it ----
  let r = await page.eval(`(async () => {
    ${seedScript(14)}
    tgRender();
    updateProjectDisplay();
    const w = document.getElementById('graph-tab-bar-wrapper');
    renderTabBar();
    const immediate = w.classList.contains('has-overflow');
    const firstFrame = await new Promise(res => requestAnimationFrame(() => res(w.classList.contains('has-overflow'))));
    await ${nextFrame};
    return { immediate, firstFrame, state: ${overflowState} };
  })()`);
  check('renderTabBar does not force the overflow class synchronously', r.immediate === false, JSON.stringify(r));
  check('overflow is applied by the next animation frame', r.firstFrame === true);
  check('14 views overflow and the scroll button is shown', r.state.marked && r.state.actual && r.state.btnShown, JSON.stringify(r.state));

  // ---- 2. Repeated requests coalesce and settle correctly ----
  r = await page.eval(`(async () => {
    ${seedScript(3)}
    renderTabBar();
    const immediate = document.getElementById('graph-tab-bar-wrapper').classList.contains('has-overflow');
    updateTabOverflowState();
    updateTabOverflowState();
    await ${nextFrame};
    return { immediate, state: ${overflowState} };
  })()`);
  check('fewer views keep the old class until the frame', r.immediate === true, JSON.stringify(r));
  check('coalesced checks clear has-overflow and hide the scroll button', !r.state.marked && !r.state.actual && !r.state.btnShown, JSON.stringify(r.state));

  // ---- 3. A tab click moves the active marker now; overflow settles after the frame ----
  await page.eval(seedScript(14));
  await page.eval(`renderTabBar(); true`);
  await page.eval(nextFrame);
  r = await page.eval(`(async () => {
    const tab = document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-4"]');
    tab.click();
    const activeNow = document.querySelector('#graph-tab-bar .graph-tab.active').dataset.graphId;
    const markedNow = document.getElementById('graph-tab-bar-wrapper').classList.contains('has-overflow');
    await ${nextFrame};
    return { activeNow, markedNow, state: ${overflowState} };
  })()`);
  check('tab click activates the view immediately', r.activeNow === 'view-4', r.activeNow);
  check('overflow stays true across the switch on the next frame', r.markedNow && r.state.marked === r.state.actual && r.state.marked, JSON.stringify(r));

  // ---- 4. Window resize re-checks overflow after its debounce ----
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 2600, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  r = await page.eval(overflowState);
  check('widening the window clears has-overflow', !r.marked && !r.actual && !r.btnShown, JSON.stringify(r));
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  r = await page.eval(overflowState);
  check('narrowing the window restores has-overflow', r.marked && r.actual && r.btnShown, JSON.stringify(r));

  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  await browser.close().catch(() => {});
  server.close();
}
if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('all checks passed');
