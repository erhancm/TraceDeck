// End-to-end check of what a phone shows first: at 390px the columns stack into one column,
// and the chart (centre column) must come before the long settings stack in both DOM and
// visual order. The regression this guards: on a phone the Spectrum card sat below Tests,
// Active Layer Order, Report Docs, Marker Flags, Viewport, View Mode and Limit Lines — about
// 2,800px down the page — so the page opened on settings instead of the chart. Wide windows
// must keep the desktop left/centre/right columns and their resizable layout.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-first-paint.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8893);
const CDP_PORT = Number(process.env.CDP_PORT || 9493);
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
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  const phone = () => page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const desktop = () => page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
  await phone();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });
  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Mobile first paint walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 60; i++) { freqs.push(30 * Math.pow(1000/30, i/60)); amps.push(35 + 4*Math.sin(i/9)); }
    g.traces = [
      { id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 't2', label: 'Second trace', borderColor: '#10b981', hidden: false, freqs, amps: amps.map(a => a + 4) },
      { id: 't3', label: 'Third trace', borderColor: '#f59e0b', hidden: false, freqs, amps: amps.map(a => a - 4) },
    ];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(800);

  const layout = () => page.eval(`(() => {
    const q = (s) => document.querySelector(s);
    const top = (el) => Math.round(el.getBoundingClientRect().top + scrollY);
    const chart = q('.chart-container-card');
    const tests = q('#tg-tests-card');
    const centre = q('.panel-column[data-column="center"]');
    const left = q('.panel-column[data-column="left"]');
    const right = q('.panel-column[data-column="right"]');
    const keys = [...document.querySelectorAll('.card[data-resize-key]')].map(c => c.dataset.resizeKey);
    return {
      childOrder: [...q('.dashboard').children].map(el => el.dataset.column),
      chartTop: top(chart), testsTop: top(tests),
      chartBeforeTestsDom: !!(chart.compareDocumentPosition(tests) & Node.DOCUMENT_POSITION_FOLLOWING),
      centreLeft: Math.round(centre.getBoundingClientRect().left), leftLeft: Math.round(left.getBoundingClientRect().left),
      centreTop: top(centre), leftTop: top(left),
      leftRight: Math.round(left.getBoundingClientRect().right),
      keys,
      overflow: document.documentElement.scrollWidth - innerWidth,
      canvas: (() => { const r = q('#emcChart').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })()
    };
  })()`);

  // ---- 1. Phone: the chart comes first, above the settings stack ----
  const narrow = await layout();
  check('phone stacks the centre column before the left settings stack (DOM order)',
    narrow.childOrder.join(',') === 'center,left,right', narrow.childOrder.join(','));
  check('phone shows the chart near the top of the page',
    narrow.chartTop <= 400, `chartTop=${narrow.chartTop}`);
  check('phone no longer opens on the Tests card above the chart',
    narrow.testsTop > narrow.chartTop, `chartTop=${narrow.chartTop} testsTop=${narrow.testsTop}`);
  check('chart precedes the Tests card in the DOM (focus order matches)',
    narrow.chartBeforeTestsDom);
  check('phone has no horizontal overflow', narrow.overflow <= 0, `overflow=${narrow.overflow}`);
  check('phone still holds every panel', narrow.keys.length === 12, `${narrow.keys.length} panels`);
  check('the chart canvas has a usable size on the phone',
    narrow.canvas.w > 200 && narrow.canvas.h > 200, JSON.stringify(narrow.canvas));

  // ---- 2. Wide window: desktop columns are restored in their original order ----
  await desktop();
  await sleep(500);
  const wide = await layout();
  check('wide layout restores left, centre, right DOM order',
    wide.childOrder.join(',') === 'left,center,right', wide.childOrder.join(','));
  check('wide layout puts the sidebar left of the chart',
    wide.leftLeft < wide.centreLeft && wide.centreLeft >= wide.leftRight - 2,
    `left=${wide.leftLeft}..${wide.leftRight} centre=${wide.centreLeft}`);
  check('wide layout lays the chart out beside the sidebar, not below it',
    Math.abs(wide.chartTop - wide.testsTop) <= 2 && Math.abs(wide.centreTop - wide.leftTop) <= 2,
    `centreTop=${wide.centreTop} leftTop=${wide.leftTop} chartTop=${wide.chartTop} testsTop=${wide.testsTop}`);

  // ---- 3. Panel bookkeeping still works after the column wrappers are reordered ----
  await page.eval(`__ldv.move('marker-flags', 'right', 0); true`);
  await sleep(300);
  check('a panel can still be moved to the right column',
    await page.eval(`document.querySelector('#column-right').dataset.collapsed === 'false' && __ldv.columns().right.join(',') === 'marker-flags'`));
  await page.eval(`__ldv.move('marker-flags', 'left', 0); true`);
  await sleep(300);

  // ---- 4. Back to phone width: chart returns to the top ----
  await phone();
  await sleep(500);
  const narrowAgain = await layout();
  check('returning to phone width moves the chart first again',
    narrowAgain.childOrder.join(',') === 'center,left,right' && narrowAgain.chartTop <= 400,
    `${narrowAgain.childOrder.join(',')} chartTop=${narrowAgain.chartTop}`);

  console.log(failures === 0 ? '\nAll mobile first-paint checks passed.' : `\n${failures} check(s) failed.`);
} catch (err) {
  console.error(err);
  failures++;
} finally {
  if (browser) await browser.close();
  server.close();
}
process.exit(failures ? 1 : 0);
