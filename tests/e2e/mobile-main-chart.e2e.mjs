// Mobile touch walkthrough of the main Spectrum chart gestures at 390px: one-finger
// pan keeps the page still, two-finger pinch zooms frequency around the fingers with no
// sideways drift on the log axis, clamps to the axis limits, and stops at the drawable
// minimum span instead of collapsing the window.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-main-chart.e2e.mjs
//   PORT=8863 CDP_PORT=9463 node tests/e2e/mobile-main-chart.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8863);
const CDP_PORT = Number(process.env.CDP_PORT || 9463);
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
    const p = LDV.normalizeProjectShape({
      name: 'Mobile main chart gestures', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 160; i++) { freqs.push(30 * Math.pow(1000 / 30, i / 160)); amps.push(35 + 8 * Math.sin(i / 9)); }
    g.traces = [
      { id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 't2', label: 'Second trace', borderColor: '#10b981', hidden: false, freqs, amps: amps.map(a => a + 6) },
    ];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1'); renderTabBar(); updateProjectDisplay();
    document.getElementById('emcChart').scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(1600);

  const touch = (type, pts) => page.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id ?? i })),
  });
  const state = () => page.eval(`(() => {
    const c = document.getElementById('emcChart');
    const r = c.getBoundingClientRect();
    const a = emcChart.chartArea;
    return {
      xMin: emcChart.scales.x.min, xMax: emcChart.scales.x.max,
      yMin: emcChart.scales.y.min, yMax: emcChart.scales.y.max,
      oMin: emcChart.options.scales.x.min, oMax: emcChart.options.scales.x.max,
      scrollY, scale: window.visualViewport ? visualViewport.scale : 1,
      touchAction: getComputedStyle(c).touchAction,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      area: { l: a.left, r: a.right, t: a.top, b: a.bottom, w: a.width, h: a.height },
    };
  })()`);
  const plotPoint = (st, frac) => ({
    x: st.rect.x + st.area.l + st.area.w * frac,
    y: st.rect.y + (st.area.t + st.area.b) / 2,
  });
  const freqAtFrac = (st, frac) => {
    const lo = Math.log10(st.xMin), hi = Math.log10(st.xMax);
    return Math.pow(10, lo + frac * (hi - lo));
  };
  const decades = (st) => Math.log10(st.xMax / st.xMin);
  const resetView = async () => {
    await page.eval(`(() => {
      emcChart.options.scales.x.min = 30; emcChart.options.scales.x.max = 1000;
      emcChart.options.scales.y.min = 0; emcChart.options.scales.y.max = 80;
      emcChart.update('none'); refreshAllChartObjects();
      return true;
    })()`);
    await sleep(700);
  };
  const pinch = async (st, fx, fromHalf, toHalf, steps = 6) => {
    const p = plotPoint(st, fx);
    const p1 = { x: p.x - fromHalf, y: p.y, id: 1 };
    const p2 = { x: p.x + fromHalf, y: p.y, id: 2 };
    // The fingers land one after the other, as on a phone, then move symmetrically apart/together.
    await touch('touchStart', [p1]);
    await sleep(20);
    await touch('touchStart', [p1, p2]);
    for (let i = 1; i <= steps; i++) {
      const half = fromHalf + (toHalf - fromHalf) * (i / steps);
      await touch('touchMove', [
        { x: p.x - half, y: p.y, id: 1 },
        { x: p.x + half, y: p.y, id: 2 },
      ]);
      await sleep(18);
    }
    await touch('touchEnd', []);
    await sleep(450);
  };

  // ---- 1. Emulation and canvas gesture surface ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no horizontal overflow at 390px', (await page.eval(`document.documentElement.scrollWidth - innerWidth`)) <= 0);
  let st = await state();
  check('the chart canvas claims the touch gesture (touch-action: none)', st.touchAction === 'none', st.touchAction);

  // ---- 2. One-finger drag pans the view without scrolling the page ----
  const beforeDrag = st;
  const p0 = plotPoint(st, 0.5);
  await touch('touchStart', [{ x: p0.x, y: p0.y, id: 1 }]);
  for (let i = 1; i <= 6; i++) {
    await touch('touchMove', [{ x: p0.x - i * 10, y: p0.y + i * 3, id: 1 }]);
    await sleep(25);
  }
  await touch('touchEnd', []);
  await sleep(700);
  const afterDrag = await state();
  check('a one-finger drag pans the frequency window', afterDrag.xMin > beforeDrag.xMin && afterDrag.xMax > beforeDrag.xMax,
    `${beforeDrag.xMin.toFixed(1)}..${beforeDrag.xMax.toFixed(1)} -> ${afterDrag.xMin.toFixed(1)}..${afterDrag.xMax.toFixed(1)}`);
  check('the drag keeps the frequency span', Math.abs(decades(afterDrag) - decades(beforeDrag)) < 0.02,
    `${decades(beforeDrag).toFixed(3)} -> ${decades(afterDrag).toFixed(3)} decades`);
  check('the drag also pans the amplitude window', afterDrag.yMin !== beforeDrag.yMin || afterDrag.yMax !== beforeDrag.yMax);
  check('the drag does not scroll the page', Math.abs(afterDrag.scrollY - beforeDrag.scrollY) <= 1,
    `${beforeDrag.scrollY} -> ${afterDrag.scrollY}`);
  check('the drag does not zoom the page', afterDrag.scale === 1, String(afterDrag.scale));

  // ---- 3. Two-finger pinch zooms frequency around the fingers (no sideways drift) ----
  await resetView();
  const beforePinch = await state();
  const focalFrac = 0.30;
  const focalBefore = freqAtFrac(beforePinch, focalFrac);
  await pinch(beforePinch, focalFrac, 20, 55, 7);
  const afterPinch = await state();
  const focalAfter = freqAtFrac(afterPinch, focalFrac);
  check('pinch out narrows the frequency span', decades(afterPinch) < decades(beforePinch) * 0.7,
    `${decades(beforePinch).toFixed(3)} -> ${decades(afterPinch).toFixed(3)} decades`);
  const driftPct = Math.abs(focalAfter - focalBefore) / focalBefore * 100;
  check('the frequency under the pinch midpoint stays put', driftPct < 2,
    `${focalBefore.toFixed(2)} -> ${focalAfter.toFixed(2)} MHz (${driftPct.toFixed(2)}%)`);
  check('pinch leaves the amplitude window alone', Math.abs(afterPinch.yMin - beforePinch.yMin) < 1e-9
    && Math.abs(afterPinch.yMax - beforePinch.yMax) < 1e-9,
    `${afterPinch.yMin.toFixed(2)}..${afterPinch.yMax.toFixed(2)}`);
  check('pinch does not scroll the page', Math.abs(afterPinch.scrollY - beforePinch.scrollY) <= 1,
    `${beforePinch.scrollY} -> ${afterPinch.scrollY}`);
  check('pinch does not zoom the page', afterPinch.scale === 1, String(afterPinch.scale));

  // ---- 4. Pinch-in (fingers closer) widens the span but stays inside the axis limits ----
  for (let k = 0; k < 4; k++) await pinch(await state(), 0.5, 60, 8, 6);
  const wide = await state();
  check('pinching in widens the frequency span', decades(wide) > decades(afterPinch),
    `${decades(afterPinch).toFixed(3)} -> ${decades(wide).toFixed(3)} decades`);
  check('pinch-out clamps at the axis frequency limits',
    wide.xMin >= 0.099 && wide.xMax <= 110000.1,
    `${wide.xMin.toFixed(2)}..${wide.xMax.toFixed(1)} MHz`);

  // ---- 5. Repeated pinch-out stops at the drawable minimum span ----
  for (let k = 0; k < 9; k++) await pinch(await state(), 0.5, 10, 70, 6);
  const tiny = await state();
  check('pinch-out stops at the drawable minimum span', decades(tiny) >= 1e-4 * 0.999,
    `${decades(tiny).toExponential(2)} decades (floor 1e-4)`);
  check('the collapsed guard leaves a finite, ordered frequency window',
    Number.isFinite(tiny.xMin) && Number.isFinite(tiny.xMax) && tiny.xMin > 0 && tiny.xMax > tiny.xMin,
    `${tiny.xMin}..${tiny.xMax}`);
  check('the amplitude window survives the pinch storm', Number.isFinite(tiny.yMin) && tiny.yMax > tiny.yMin);

  // ---- 6. The gesture surface recovers: a fresh drag still pans ----
  const p1 = plotPoint(tiny, 0.5);
  await touch('touchStart', [{ x: p1.x, y: p1.y, id: 1 }]);
  for (let i = 1; i <= 4; i++) { await touch('touchMove', [{ x: p1.x - i * 8, y: p1.y, id: 1 }]); await sleep(25); }
  await touch('touchEnd', []);
  await sleep(500);
  const recovered = await state();
  check('a drag after pinching still pans the chart', recovered.xMin !== tiny.xMin || recovered.xMax !== tiny.xMax,
    `${tiny.xMin.toPrecision(6)} -> ${recovered.xMin.toPrecision(6)}`);

  // ---- 7. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
