// End to end through the app's own path: the Limit Lines checkbox, the worker, the chart — and the
// ink measured against the line's own definition as the window is taken down to a few hundred hertz.
//
// This is the regression guard for the clamp bug. Chart.js 4.4.1 pins every pixel coordinate it
// computes to ±32768 (`Q(t){return J(t,-32768,32767)}` in vendor/chart.umd.min.js), so a limit
// line whose breakpoints are hundreds of thousands of pixels off the canvas was stroked at the
// clamped pair's slope instead of its own. On the DO-160 Cat H rise — 36.3 dB at 30 MHz to 45.1 dB
// at 108 MHz, the app's own table — measured in a 0.5 MHz window at 70 MHz: the line came out
// **3.0 dB low (31 px on a 10.2 px/dB axis) and flat**, at the same wrong height at every deeper
// zoom, because both clamped ends stop moving. That is the report: "the limit line moves when you
// zoom in really far. In this case the limit line is sloped." A slope error is exactly what a
// clamp on both ends produces, and a flat line is what it produces once the view is small enough.
//
// The fix trims each line to the visible window before the chart sees it
// (clipLimitLineToWindow, app/src/chart/limits.ts), so the ends Chart.js receives are one margin
// outside the frame instead of 32768 px away.
//
// Usage: node tests/e2e/limit-zoom-hold.e2e.mjs          (SHOTS=1 writes the two ends of the walk)
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SHOTS = process.env.SHOTS === '1';
const SHOT_DIR = process.env.SHOT_DIR || join(repo, 'tests/e2e/.shots/limit-drift');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const freePort = () => new Promise((ok) => {
  const s = createTcpServer();
  s.once('error', () => ok(0));
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
});
function startServer(port) {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  return new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '127.0.0.1', () => ok(server)); });
}

// The line's own value over the Cat H rise: 36.3 dB at 30 MHz to 45.1 dB at 108 MHz, in
// log-frequency, which is the segment the app's table draws.
const RISE_AT = (f) => 36.3 + (45.1 - 36.3) * (Math.log10(f) - Math.log10(30)) / (Math.log10(108) - Math.log10(30));
const AT_70 = RISE_AT(70);

// Turn on one limit line the way the panel does, in a colour and stroke of its own so the ink can
// be read without another line in the way.
const USE_LIMIT = `(() => {
  for (const k of Object.keys(limitDefinitions)) {
    const cb = document.getElementById(k);
    if (!cb) continue;
    const want = k === 'limit-do160-cat-h';
    cb.checked = want;
    limitDefinitions[k].color = want ? '#ff0000' : '#00ffff';
    limitDefinitions[k].dashType = want ? 'solid' : 'dashed';
  }
  syncLimitCheckboxesToModel();
  refreshAllChartObjects();
  return Object.keys(limitDefinitions).map(k => k + ':' + document.getElementById(k).checked);
})()`;

// A window set the way the wheel sets one, then the app's own refresh — the code path a gesture
// uses. Setting only `options.scales` leaves the live scales where they were and the measurement
// then describes a window nobody is looking at.
const SET_WINDOW = (f0, f1) => `(() => {
  const chart = Chart.getChart(document.getElementById('emcChart'));
  chart.options.scales.x.min = ${f0}; chart.options.scales.x.max = ${f1};
  chart.options.scales.y.min = 20; chart.options.scales.y.max = 50;
  refreshAllChartObjects();
  return { xMin: chart.scales.x.min, xMax: chart.scales.x.max,
    yMin: chart.scales.y.min, yMax: chart.scales.y.max };
})()`;

const MEASURE = (freq) => `(() => {
  const chart = Chart.getChart(document.getElementById('emcChart'));
  const ctx = chart.canvas.getContext('2d');
  const dpr = chart.canvas.width / chart.width;
  const a = chart.chartArea;
  const col = Math.round(chart.scales.x.getPixelForValue(${freq}) * dpr);
  const y0 = Math.round(a.top * dpr), h = Math.round((a.bottom - a.top) * dpr);
  const img = ctx.getImageData(col, y0, 1, h).data;
  let lo = -1, hi = -1;
  for (let r = 0; r < h; r++) {
    const o = r * 4;
    if (img[o] > 150 && img[o+1] < 100 && img[o+2] < 100) { if (lo < 0) lo = r; hi = r; }
  }
  const ds = chart.data.datasets.find(d => d.label === 'DO-160 Category H (Custom)');
  const want = (${RISE_AT.toString()})(${freq});
  const drawn = lo < 0 ? null : chart.scales.y.getValueForPixel(a.top + (lo + hi) / 2 / dpr);
  return {
    freq: ${freq},
    xMin: +chart.scales.x.min.toFixed(6), xMax: +chart.scales.x.max.toFixed(6),
    yMin: chart.scales.y.min, yMax: chart.scales.y.max,
    ink: lo < 0 ? null : { top: +chart.scales.y.getValueForPixel(a.top + lo / dpr).toFixed(3), rows: hi - lo + 1 },
    want: +want.toFixed(3),
    drawn: drawn === null ? null : +drawn.toFixed(3),
    errPx: drawn === null ? null : +(chart.scales.y.getPixelForValue(drawn) - chart.scales.y.getPixelForValue(want)).toFixed(2),
    pointsInDataset: ds ? ds.data.length : -1,
    datasetSpan: ds ? [+ds.data[0].x.toFixed(4), +ds.data[ds.data.length - 1].x.toFixed(4)] : null,
  };
})()`;

async function main() {
  const port = await freePort();
  const server = await startServer(port);
  const b = await launch({ port: await freePort(), headless: true });
  const p = await b.newPage('about:blank');
  await p.goto(`http://127.0.0.1:${port}/`, { waitMs: 2500 });
  await p.waitFor(`typeof Chart !== 'undefined' && !!Chart.getChart(document.getElementById('emcChart'))`, { timeoutMs: 20000 });
  await mkdir(SHOT_DIR, { recursive: true });
  console.log('limits: ' + JSON.stringify(await p.eval(USE_LIMIT)));
  await sleep(400);

  // Windows from the whole band down to 100 Hz — a span of 1.5 decades down to 1e-6, which is the
  // zoom the report is about and far past where the clamp bites.
  const WINDOWS = [[30, 1000], [60, 80], [69, 71], [69.9, 70.1], [69.99, 70.01],
    [70, 70.1], [70, 70.01], [70, 70.001], [70, 70.0001]];
  const wins = [];
  for (let i = 0; i < WINDOWS.length; i++) {
    const [f0, f1] = WINDOWS[i];
    const win = await p.eval(SET_WINDOW(f0, f1));
    await sleep(120);
    const m = await p.eval(MEASURE(70));
    wins.push(m);
    console.log(`window [${f0}, ${f1}] -> [${win.xMin}, ${win.xMax}]  y [${win.yMin}, ${win.yMax}]`);
    console.log(`    dataset ${m.pointsInDataset} points spanning ${JSON.stringify(m.datasetSpan)}`);
    console.log(`    ink ${m.ink ? `${m.ink.top} dB (${m.ink.rows}px)` : 'none'}  drawn ${m.drawn}  defined ${m.want} dB  error ${m.errPx} px`);
    if (SHOTS && (i === 0 || i === WINDOWS.length - 1)) {
      await p.screenshot(join(SHOT_DIR, `limit-zoom-hold-${f0}-${f1}.png`));
    }
  }

  // And the same question of the wheel: a real burst at depth must keep shrinking the window and
  // keep the line where it belongs.
  const cursor = await p.eval(`(() => {
    const chart = Chart.getChart(document.getElementById('emcChart'));
    const r = chart.canvas.getBoundingClientRect();
    return { x: r.left + chart.scales.x.getPixelForValue(70),
      y: r.top + (chart.chartArea.top + chart.chartArea.bottom) / 2 };
  })()`);
  for (let i = 0; i < 10; i++) {
    await p.eval(`(() => { document.getElementById('emcChart').dispatchEvent(new WheelEvent('wheel', {
      deltaY: -100, clientX: ${cursor.x}, clientY: ${cursor.y}, bubbles: true, cancelable: true })); return true; })()`);
    await sleep(30);
  }
  await sleep(400);
  const afterWheel = await p.eval(MEASURE(70));
  console.log(`after 10 wheel notches on the same window: [${afterWheel.xMin}, ${afterWheel.xMax}]  ink ${afterWheel.ink ? afterWheel.ink.top : 'none'} dB  error ${afterWheel.errPx} px`);
  if (SHOTS) await p.screenshot(join(SHOT_DIR, 'limit-zoom-hold-after-wheel.png'));

  const deepest = wins[wins.length - 1];
  const withInk = wins.filter((w) => w.errPx !== null);
  const maxErr = Math.max(...withInk.map((w) => Math.abs(w.errPx)));
  check('the y axis is the one the test set (20–50 dB), so the error is a pixel error on a known scale',
    wins.every((w) => w.yMin === 20 && w.yMax === 50), `y [${deepest.yMin}, ${deepest.yMax}]`);
  check('the deepest window really is 100 Hz', Math.abs((deepest.xMax - deepest.xMin) - 0.0001) < 1e-9,
    `${((deepest.xMax - deepest.xMin) * 1000).toFixed(3)} kHz wide`);
  check('the line is drawn in every window', withInk.length === wins.length,
    `${withInk.length} of ${wins.length} windows carry ink`);
  check('the ink is the line its own definition states, to 2 px, at every zoom', maxErr <= 2,
    `worst ${maxErr.toFixed(2)} px over ${withInk.length} windows`);
  check('and it does not drift with depth: the 100 Hz window is as true as the whole-band one',
    Math.abs(Math.abs(deepest.errPx) - Math.abs(wins[0].errPx)) <= 2,
    `first ${wins[0].errPx} px, deepest ${deepest.errPx} px`);
  check('the chart is handed a line trimmed to the window, not the whole band',
    deepest.pointsInDataset > 0 && deepest.pointsInDataset <= 6
      && deepest.datasetSpan[0] > deepest.xMin - 0.01 && deepest.datasetSpan[1] < deepest.xMax + 0.01,
    `${deepest.pointsInDataset} points spanning ${JSON.stringify(deepest.datasetSpan)} for [${deepest.xMin}, ${deepest.xMax}]`);
  check('a wheel burst at depth still shrinks the window', afterWheel.xMax - afterWheel.xMin <= deepest.xMax - deepest.xMin,
    `[${afterWheel.xMin}, ${afterWheel.xMax}]`);
  check('and the line is still the line after it', afterWheel.errPx !== null && Math.abs(afterWheel.errPx) <= 2,
    `${afterWheel.errPx} px`);

  await b.close();
  server.close();
  console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
