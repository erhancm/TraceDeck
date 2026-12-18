// Does a peak's position over its limit line depend on how far the view is zoomed in?
//
// Reported by the owner (2026-10-09): on a trace with a peak over a limit line, "the peak moves
// up or down the further I zoom in".
//
// What was happening: a plain wheel ran chartjs-plugin-zoom's own zoom in 'xy' mode, so every
// notch rescaled the *amplitude* axis by 4% as well as the frequency axis. The peak-to-limit
// height in dB never changed — that is a property of the data — but the height on screen did:
// 3.4x over thirty notches, with the limit line walking out of the view. The plugin also
// anchored on a linear fraction of the value range, which is not the point under the cursor on
// a logarithmic frequency axis, so the peak being zoomed into slid sideways as well.
//
// Section 1 checks the axes directly (fast, no fixture): a plain wheel must move the frequency
// axis only and hold the frequency under the cursor; Ctrl+wheel must move the amplitude axis
// only, holding the amplitude under the cursor; and neither may move the other axis.
//
// Section 2 (FULL=1) drives the owner's own DO160D file through the real Import Workspace,
// finds the largest exceedance of a trace over a limit line, and zooms into it thirty notches
// with the cursor held still on the peak, checking at every step that the exceedance the eye
// reads off the screen is the data's own, that the amplitude axis has not moved, and that the
// peak and its limit line have not moved on screen. Screenshots of the first and last step are
// written for a side-by-side look.
//
// Section 3 (GESTURE=1, which implies FULL=1) asks the same question of the frames painted *while
// the wheel is still turning*. Those come from the WebGL gesture layer drawing the window the
// gesture started with, so a deep zoom can leave the whole view inside one of that window's
// min/max buckets — the peak is then stroked as a slope under its limit line. It reads the
// layer's own vertex list and checks that no frame strokes the view with segment-wide gaps and
// that every frame carries the data's own peak.
//
// Usage: node tests/e2e/zoom-peak-drift.e2e.mjs        (add FULL=1 for section 2, GESTURE=1 for 2+3)
//
// Knobs: NOTCHES=<n> wheel notches per burst, GRAPH=<substring> measure one named window,
// PROJECT=<path.lvproj> measure a saved project instead of importing the DO160D file (its own
// viewport, not one this harness frames), DIAGNOSE=1 report what the page is doing while a
// project loads, SHOTS=<dir> where the before/after screenshots go.
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const FULL = process.env.FULL === '1' || process.env.GESTURE === '1' || !!process.env.PROJECT;
const GESTURE = process.env.GESTURE === '1';
const PAGE = process.env.PAGE || 'graph_viewer.html';
const NOTCHES = Number(process.env.NOTCHES || 30);
// The widest straight segment a zoom frame may stroke across the view: a min/max bucket of the
// window it paints. Two pixels is what a settled window gives (2200 points over the view).
const FRAME_GAP_PX = Number(process.env.FRAME_GAP_PX || 4);
// How many of the view's own vertices a zoom frame must carry before its window counts as
// depicting the view: a vertex per few pixels, not per few buckets (see section 3).
const MIN_VIEW_VERTICES = Number(process.env.MIN_VIEW_VERTICES || 24);
// Which imported window to measure, by name substring (e.g. GRAPH=Notch1). Empty: the largest
// exceedance anywhere in the file, which is what the first chip's [H] window holds.
const GRAPH = process.env.GRAPH || '';
// A saved project to measure instead of importing the DO160D file — the owner's own view, at the
// viewport the project stores rather than one this harness frames.
const PROJECT = process.env.PROJECT ? resolve(process.env.PROJECT) : '';
const SHOTS = process.env.SHOTS || join(repo, 'tests/e2e/.shots/zoom-peak-drift');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.TIL': 'application/octet-stream',
};

const num = (v, d = 2) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : 'n/a');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

async function freePort() {
  return await new Promise((ok) => {
    const s = createTcpServer();
    s.once('error', () => ok(0));
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => ok(p));
    });
  });
}

function startServer(port) {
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
    server.listen(port, '127.0.0.1', () => ok(server));
  });
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The real Import Workspace: twelve graph chips, each preview added, then one commit. */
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
  console.log(`  ${chips} graph chips`);
  for (let i = 0; i < chips; i++) {
    await page.eval(`(() => {
      const chips = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      if (chips[${i}]) chips[${i}].click();
      return true;
    })()`);
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0;
    })()`, { timeoutMs: 120000 });
    await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
    await page.waitFor(`document.querySelectorAll('#iws-rule-list .iws-rule').length === ${i + 1}`, { timeoutMs: 60000 });
  }
  await page.click('#iws-commit');
  await page.waitFor(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) > 0`, { timeoutMs: 120000 });
  // The workspace is a drawer over the chart: close it so the wheel reaches the canvas.
  await page.eval(`document.getElementById('iws-close').click()`);
  await sleep(600);
}

/** Page-side probe: exceedances, framing, and what the chart is painting right now. */
const INSTALL_PROBE = `(() => {
  const traceById = (id) => {
    for (const g of Object.values(window.__labProject.project.graphs)) {
      for (const t of (g.traces || [])) if (t.id === id) return t;
    }
    return null;
  };
  const rawOf = (trace) => {
    if (trace && trace.freqs && trace.freqs.length) return { freqs: trace.freqs, amps: trace.amps };
    const c = LDV.graphDataCache && LDV.graphDataCache.get(trace && trace.id);
    return c && c.freqs ? { freqs: c.freqs, amps: c.amps } : null;
  };
  window.__zoomProbe = {
    /**
     * Every window in the committed project, with the limit lines it actually draws and the level
     * each one takes at a few frequencies. Which line a window draws is the window's own answer —
     * two lines that cross mean a peak can sit over one and under the other.
     */
    windows(freqs) {
      const fs = Array.isArray(freqs) && freqs.length ? freqs : [30, 104.74, 120];
      return Object.entries(window.__labProject.project.graphs).map(([id, g]) => ({
        id: id, name: g.name, traces: (g.traces || []).length,
        limits: Object.keys(g.limits || {}).filter((k) => LDV.printLimitChecked(g, k)).map((k) => ({
          label: (g.limits[k] || {}).label || k,
          labelLooksDo160: /do160/i.test(String((g.limits[k] || {}).label || '')),
          do160InKey: String(k).includes('do160'),
          points: (((g.limits[k] || {}).data) || []).length,
          at: fs.map((f) => LDV.getLimitAtFreq(k, f, g.limits)),
          // The line as it will be stroked: the points themselves, so a staircase can be told
          // from a ramp between two of them.
          line: ((((g.limits[k] || {}).data) || [])).slice(0, 30)
            .map((p) => p.x.toFixed(3) + ':' + p.y.toFixed(2)).join(' '),
        })),
      }));
    },
    exceedances(minMargin) {
      const out = [];
      for (const [gid, g] of Object.entries(window.__labProject.project.graphs)) {
        for (const t of (g.traces || [])) {
          const raw = rawOf(t);
          if (!raw) continue;
          for (const key of Object.keys(limitDefinitions)) {
            const el = document.getElementById(key);
            if (el && !el.checked) continue; // only limits this view actually draws
            let best = null;
            for (let i = 0; i < raw.freqs.length; i++) {
              const L = LDV.getLimitAtFreq(key, raw.freqs[i], limitDefinitions);
              if (!isFinite(L)) continue;
              const m = raw.amps[i] - L;
              if (!best || m > best.margin) best = { freq: raw.freqs[i], amp: raw.amps[i], limitVal: L, margin: m };
            }
            if (best && best.margin >= (minMargin || 0.5)) {
              out.push(Object.assign({
                graphId: gid, graph: g.name, traceId: t.id, trace: t.label || t.name,
                key: key, limitLabel: (limitDefinitions[key] || {}).label || key,
              }, best));
            }
          }
        }
      }
      out.sort((a, b) => b.margin - a.margin);
      return out;
    },
    /** Frame the exceedance: the peak mid-screen with its limit line and noise floor around it. */
    frame(f0, yLo, yHi, spanFactor) {
      const f = spanFactor || 2.2;
      projectState.defaultViewport = { xMin: f0 / f, xMax: f0 * f, yMin: yLo, yMax: yHi };
      applyDefaultViewport();
      return projectState.defaultViewport;
    },
    showLimit(key) {
      const el = document.getElementById(key);
      if (!el) return 'no checkbox';
      if (!el.checked) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); }
      return el.checked ? 'on' : 'off';
    },
    /**
     * What the chart holds and paints right now. Vertex maxima are not the whole story: the
     * drawn polyline is straight segments between min/max bucket extremes, so a segment arriving
     * from a sample outside the view paints ink no vertex inside it has. The clip is applied
     * where Chart.js applies it — the chart area edges.
     */
    measure(f0, traceId, key) {
      const c = emcChart;
      const sx = c.scales.x, sy = c.scales.y;
      const visLo = sx.min, visHi = sx.max;
      let di = -1;
      c.data.datasets.forEach((d, i) => { if (d.traceId === traceId) di = i; });
      const ds = di >= 0 ? c.data.datasets[di] : null;
      const data = (ds && ds.data) || [];
      const at = (f) => LDV.getLimitAtFreq(key, f, limitDefinitions);

      let drawn = null, drawnX = null, inView = 0;
      for (const p of data) {
        if (!isFinite(p.x) || !isFinite(p.y)) continue;
        if (p.x < visLo || p.x > visHi) continue;
        inView++;
        if (drawn === null || p.y > drawn) { drawn = p.y; drawnX = p.x; }
      }
      let ink = null, inkX = null;
      const consider = (x, y) => { if (ink === null || y > ink) { ink = y; inkX = x; } };
      for (let i = 0; i < data.length; i++) {
        const p = data[i], q = data[i + 1];
        if (!isFinite(p.x) || !isFinite(p.y)) continue;
        if (p.x >= visLo && p.x <= visHi) consider(p.x, p.y);
        if (!q || !isFinite(q.x) || !isFinite(q.y) || p.x === q.x) continue;
        for (const edge of [visLo, visHi]) {
          if ((p.x - edge) * (q.x - edge) < 0) {
            const t = (edge - p.x) / (q.x - p.x);
            consider(edge, p.y + t * (q.y - p.y));
          }
        }
      }
      const raw = rawOf(traceById(traceId));
      let trueMax = null, trueX = null, samples = 0;
      if (raw) {
        for (let i = 0; i < raw.freqs.length; i++) {
          const f = raw.freqs[i];
          if (f < visLo || f > visHi) continue;
          samples++;
          if (trueMax === null || raw.amps[i] > trueMax) { trueMax = raw.amps[i]; trueX = f; }
        }
      }
      return {
        points: data.length, inView: inView, samples: samples,
        xMin: sx.min, xMax: sx.max, yMin: sy.min, yMax: sy.max,
        drawn: drawn, drawnX: drawnX, ink: ink, inkX: inkX,
        trueMax: trueMax, trueX: trueX,
        marginInk: ink === null ? null : ink - at(inkX),
        marginTrue: trueMax === null ? null : trueMax - at(trueX),
        pxInk: ink === null ? null : sy.getPixelForValue(ink),
        pxLimitInk: ink === null ? null : sy.getPixelForValue(at(inkX)),
        pxTrue: trueMax === null ? null : sy.getPixelForValue(trueMax),
        pxLimitTrue: trueMax === null ? null : sy.getPixelForValue(at(trueX)),
        pxFreq: sx.getPixelForValue(f0),
        pxAmp: sy.getPixelForValue(27.5),
        pxLimitAtAmp: sy.getPixelForValue(25),
      };
    },
    /**
     * What the gesture layer can paint right now, for one trace: the highest amplitude among its
     * vertices inside the visible span — and among the segments crossing the span's edges, which
     * is ink a vertex outside the view still paints — against the data's own maximum there.
     *
     * Null unless a gesture frame is on screen: the resting picture is Chart.js's, and measure()
     * above is the one for that. While a gesture is in flight the trace datasets hold the stand-in
     * (see planGestureFrame), so this vertex list is the whole of what the eye is being shown.
     *
     * inView against rawSamples is what says whether the frame is showing *this* view: the
     * window a zoom frame is painted from is the one the gesture started with, so as the view
     * shrinks its min/max buckets stretch out on screen and the vertices inside the view thin out
     * until the trace is a couple of straight lines between samples that are both off screen —
     * peaks standing over their limit lines then simply go undrawn. A view-matched window carries
     * at least the vertices the view's own samples ask for (down to a hand-downsampling floor), so
     * comparing the two tells a coarse window from a trace that is genuinely that sparse.
     */
    gestureFrame(traceId, key) {
      const paint = window.__gesturePaint ? window.__gesturePaint() : null;
      if (!paint || !paint.interacting || !emcChart) return null;
      const c = emcChart, sx = c.scales.x;
      const visLo = sx.min, visHi = sx.max;
      const geom = paint.geometry || [];
      const item = geom.find((g) => g && g.id === traceId);
      const data = (item && item.data) || [];
      const at = (f) => LDV.getLimitAtFreq(key, f, limitDefinitions);
      let ink = null, inkX = null, gapPx = 0, inView = 0;
      const consider = (x, y) => { if (ink === null || y > ink) { ink = y; inkX = x; } };
      for (let i = 0; i < data.length; i++) {
        const p = data[i], q = data[i + 1];
        if (!p || !isFinite(p.x) || !isFinite(p.y)) continue;
        if (p.x >= visLo && p.x <= visHi) { inView++; consider(p.x, p.y); }
        if (!q || !isFinite(q.x) || !isFinite(q.y) || p.x === q.x) continue;
        const px = sx.getPixelForValue(p.x), qx = sx.getPixelForValue(q.x);
        if (p.x >= visLo && p.x <= visHi && q.x >= visLo && q.x <= visHi) {
          const g = Math.abs(qx - px);
          if (g > gapPx) gapPx = g;
        }
        for (const edge of [visLo, visHi]) {
          if ((p.x - edge) * (q.x - edge) < 0) {
            const u = (edge - p.x) / (q.x - p.x);
            consider(edge, p.y + u * (q.y - p.y));
          }
        }
      }
      const raw = rawOf(traceById(traceId));
      let trueMax = null, trueX = null, rawSamples = 0;
      if (raw) {
        for (let i = 0; i < raw.freqs.length; i++) {
          const f = raw.freqs[i];
          if (f < visLo || f > visHi) continue;
          rawSamples++;
          if (trueMax === null || raw.amps[i] > trueMax) { trueMax = raw.amps[i]; trueX = f; }
        }
      }
      const px = (v) => (Number.isFinite(v) ? c.scales.y.getPixelForValue(v) : null);
      return {
        layerPaints: !!paint.layerPaints, traces: geom.length, points: data.length,
        xMin: visLo, xMax: visHi, gapPx: gapPx, inView: inView, rawSamples: rawSamples,
        // The amplitude axis and the two rows that say whether the trace slides down on the
        // line as the wheel turns: the ink's own row and the limit's row at the same frequency.
        yMin: paint.yMin, yMax: paint.yMax,
        pxInk: ink === null ? null : px(ink),
        pxLimit: ink === null ? null : px(at(inkX)),
        pxTrue: trueMax === null ? null : px(trueMax),
        ink: ink, inkX: inkX, trueMax: trueMax, trueX: trueX,
        marginInk: ink === null ? null : ink - at(inkX),
        marginTrue: trueMax === null ? null : trueMax - at(trueX),
      };
    },
    /** The peak's own client pixel, and the client pixel of the plot area's centre. */
    pixelOf(f, amp) {
      const c = emcChart;
      const r = document.getElementById('emcChart').getBoundingClientRect();
      return { x: r.left + c.scales.x.getPixelForValue(f), y: r.top + c.scales.y.getPixelForValue(amp) };
    },
  };
  return { limits: Object.keys(limitDefinitions).length };
})()`;

const measureRow = (page, f0, traceId, key) =>
  page.eval(`window.__zoomProbe.measure(${f0}, ${JSON.stringify(traceId)}, ${JSON.stringify(key)})`);

/** The scales, plus the pixels that must not move: a fixed frequency and two fixed amplitudes. */
const axes = (page) => page.eval(`(() => {
  const c = emcChart, sx = c.scales.x, sy = c.scales.y, a = c.chartArea;
  return { xMin: sx.min, xMax: sx.max, yMin: sy.min, yMax: sy.max,
    px160: sx.getPixelForValue(160), pyPeak: sy.getPixelForValue(27.5), pyLimit: sy.getPixelForValue(25),
    area: { left: a.left, top: a.top, width: a.width, height: a.height } };
})()`);

async function wheel(page, pt, deltaY, modifiers = 0) {
  await page.cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: Math.round(pt.x), y: Math.round(pt.y),
    deltaX: 0, deltaY, modifiers, pointerType: 'mouse',
  });
  await sleep(60);
}

const shot = async (page, file) => {
  const res = await page.cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(file, Buffer.from(res.data, 'base64'));
  return file;
};

/** Section 1: the axes themselves, on the file's default view, with no data loaded. */
async function axisSection(browser, url) {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitMs: 2000 });
    await page.waitFor(`!!window.__labProject && !!emcChart`, { timeoutMs: 20000 });
    // A frame like the DO160D notch view: 142-202 MHz, 5-30 dBµV, a peak at 27.5 over a limit
    // line at 25.
    await page.eval(`(() => {
      projectState.defaultViewport = { xMin: 142, xMax: 202, yMin: 5, yMax: 30 };
      applyDefaultViewport();
      return true;
    })()`);
    await sleep(900);

    const geom = await page.eval(`(() => {
      const c = emcChart, r = document.getElementById('emcChart').getBoundingClientRect(), a = c.chartArea;
      return { left: r.left + a.left, top: r.top + a.top, w: a.width, h: a.height };
    })()`);
    const fracX = (a, b) => (Math.log10(a) - Math.log10(b)) / (Math.log10(202) - Math.log10(142));
    const onPeak = { x: geom.left + fracX(160, 142) * geom.w, y: geom.top + ((30 - 27.5) / 25) * geom.h };
    // What the app promises: the frequency under the cursor stays under it. Asked of the chart
    // itself (getValueForPixel at the cursor's canvas x), so a plot area that moves under the
    // gesture — a relayout, a scrollbar — cannot be mistaken for a drifting anchor.
    const underCursor = () => page.eval(`(() => {
      const c = emcChart, r = document.getElementById('emcChart').getBoundingClientRect();
      const a = c.chartArea, x = ${onPeak.x} - r.left;
      return { f: c.scales.x.getValueForPixel(x), x: x, left: a.left, width: a.width };
    })()`);

    // --- a plain wheel: frequency only, anchored on the cursor -------------------------------
    let before = await axes(page);
    const atBefore = await underCursor();
    for (let i = 0; i < NOTCHES; i++) await wheel(page, onPeak, -120, 0);
    let after = await axes(page);
    const atAfter = await underCursor();
    console.log(`  plain wheel x${NOTCHES}: x ${num(before.xMin, 1)}..${num(before.xMax, 1)} -> ` +
      `${num(after.xMin, 2)}..${num(after.xMax, 2)} MHz, y ${num(before.yMin, 1)}..${num(before.yMax, 1)} -> ` +
      `${num(after.yMin, 1)}..${num(after.yMax, 1)} dBµV, peak pixel y ${num(before.pyPeak, 1)} -> ${num(after.pyPeak, 1)}, ` +
      `limit pixel y ${num(before.pyLimit, 1)} -> ${num(after.pyLimit, 1)}, 160 MHz pixel x ${num(before.px160, 1)} -> ${num(after.px160, 1)}`);
    console.log(`  cursor sits at canvas x ${num(atBefore.x, 1)} (plot ${num(atBefore.left, 1)}..${num(atBefore.left + atBefore.width, 1)}): ` +
      `${num(atBefore.f, 4)} MHz under it before, ${num(atAfter.f, 4)} MHz after`);
    check('a plain wheel leaves the amplitude axis exactly where it was',
      after.yMin === before.yMin && after.yMax === before.yMax,
      `${num(before.yMin, 2)}..${num(before.yMax, 2)} -> ${num(after.yMin, 2)}..${num(after.yMax, 2)}`);
    check('a plain wheel keeps a peak and its limit line at the same height on screen',
      Math.abs(after.pyPeak - before.pyPeak) < 0.5 && Math.abs(after.pyLimit - before.pyLimit) < 0.5
        && Math.abs((after.pyLimit - after.pyPeak) - (before.pyLimit - before.pyPeak)) < 0.5,
      `peak ${num(before.pyPeak, 1)} -> ${num(after.pyPeak, 1)} px, limit ${num(before.pyLimit, 1)} -> ${num(after.pyLimit, 1)} px`);
    check('a plain wheel zooms the frequency axis in', after.xMax - after.xMin < (before.xMax - before.xMin) * 0.9);
    check('a plain wheel holds the frequency under the cursor',
      Math.abs(Math.log10(atAfter.f) - Math.log10(atBefore.f)) < 0.002,
      `${num(atBefore.f, 4)} -> ${num(atAfter.f, 4)} MHz under a cursor ${num(atBefore.x, 1)} px into the plot ` +
      `(160 MHz itself: ${num(before.px160, 1)} -> ${num(after.px160, 1)} px)`);

    // --- Ctrl+wheel: amplitude only, anchored on the cursor -----------------------------------
    await page.eval(`(() => { projectState.defaultViewport = { xMin: 142, xMax: 202, yMin: 5, yMax: 30 }; applyDefaultViewport(); return true; })()`);
    await sleep(700);
    before = await axes(page);
    for (let i = 0; i < 8; i++) await wheel(page, onPeak, -120, 2);
    after = await axes(page);
    console.log(`  Ctrl+wheel x8: y ${num(before.yMin, 2)}..${num(before.yMax, 2)} -> ${num(after.yMin, 2)}..${num(after.yMax, 2)} dBµV, ` +
      `peak pixel y ${num(before.pyPeak, 1)} -> ${num(after.pyPeak, 1)}`);
    check('Ctrl+wheel leaves the frequency axis exactly where it was',
      after.xMin === before.xMin && after.xMax === before.xMax,
      `${num(before.xMin, 2)}..${num(before.xMax, 2)} -> ${num(after.xMin, 2)}..${num(after.xMax, 2)}`);
    check('Ctrl+wheel zooms the amplitude axis in', after.yMax - after.yMin < (before.yMax - before.yMin) * 0.9);
    check('Ctrl+wheel holds the amplitude under the cursor',
      Math.abs(after.pyPeak - before.pyPeak) < 2, `peak ${num(before.pyPeak, 1)} -> ${num(after.pyPeak, 1)} px`);
  } finally {
    await page.close().catch(() => {});
  }
}

/** Section 2: the owner's own file, the largest exceedance in it, thirty notches held on it. */
async function fixtureSection(browser, url) {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitMs: 2000 });
    await page.waitFor(`!!window.__labProject && !!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
    if (PROJECT) {
      console.log(`  importing ${PROJECT} through the app's own Import .lvproj…`);
      await setFileInput(page, '#project-import-input', [PROJECT]);
      if (process.env.DIAGNOSE === '1') {
        for (let i = 0; i < 20; i++) {
          await sleep(3000);
          const s = await page.eval(`(() => {
            const gs = Object.values(window.__labProject.project.graphs);
            return { name: window.__labProject.project.name || '(unnamed)', graphs: gs.length,
              traces: gs.reduce((n, g) => n + (g.traces || []).length, 0),
              withData: gs.reduce((n, g) => n + (g.traces || []).filter(t => t.freqs && t.freqs.length).length, 0),
              cached: LDV.graphDataCache ? LDV.graphDataCache.size : -1 };
          })()`).catch((e) => ({ err: String(e.message).slice(0, 80) }));
          console.log(`    +${(i + 1) * 3}s ${JSON.stringify(s)}` +
            (page.dialogs.length ? ` dialogs=${JSON.stringify(page.dialogs.slice(-3))}` : '') +
            (page.errors.length ? ` errors=${JSON.stringify(page.errors.slice(-2))}` : ''));
        }
        console.log(`    logs: ${JSON.stringify(page.logs.slice(-8))}`);
        return;
      }
      // A 36 MB project loads its traces lazily (memory saver): what arrives first is the graph
      // structure, so wait for that and report where the sample data actually lives.
      await page.waitFor(`Object.values(window.__labProject.project.graphs)
        .filter(g => (g.traces || []).length > 0).length >= 2`, { timeoutMs: 300000 });
      await sleep(2500);
      const state = await page.eval(`(() => {
        const gs = Object.values(window.__labProject.project.graphs);
        const traces = gs.reduce((n, g) => n + (g.traces || []).length, 0);
        const withData = gs.reduce((n, g) => n + (g.traces || [])
          .filter(t => t.freqs && t.freqs.length > 0).length, 0);
        return { project: window.__labProject.project.name, graphs: gs.length, traces: traces,
          withData: withData, cached: LDV.graphDataCache ? LDV.graphDataCache.size : -1,
          names: gs.map(g => g.name) };
      })()`);
      console.log(`  loaded ${JSON.stringify(state.project)}: ${state.graphs} graph(s), ${state.traces} trace(s), ` +
        `${state.withData} holding data, ${state.cached} in the data cache`);
      console.log(`  graphs: ${state.names.map((n) => JSON.stringify(n)).join(', ')}`);
    } else {
      console.log('  importing the DO160D test through the Import Workspace…');
      await importFixture(page);
    }
    await page.eval(INSTALL_PROBE);
    const wins = await page.eval(`window.__zoomProbe.windows(${JSON.stringify([30, 104.74, 120])})`);
    console.log('  windows and the limit lines they draw (level at 30 / 104.74 / 120 MHz):');
    wins.forEach((g) => {
      console.log(`    ${JSON.stringify(g.name)} — ${g.traces} trace(s): ` +
        (g.limits.length
          ? g.limits.map((l) => `${JSON.stringify(l.label)} ${l.points}pt ` +
              `[${l.at.map((v) => num(v, 2)).join(' / ')}]`).join('; ')
          : 'no limit line checked'));
      g.limits.forEach((l) => console.log(`        ${JSON.stringify(l.label)}: ${l.line}`));
    });
    const found = await page.eval(`window.__zoomProbe.exceedances(0.5)`);
    const exc = GRAPH ? found.filter((e) => String(e.graph || '').includes(GRAPH)) : found;
    if (!exc.length) {
      console.log(GRAPH
        ? `  no exceedance of a drawn limit line in a window matching "${GRAPH}" (${found.length} elsewhere)`
        : '  no exceedance of any drawn limit line in this file — nothing to measure');
      return;
    }
    console.log(`  ${exc.length} exceedance(s)${GRAPH ? ` in a window matching "${GRAPH}"` : ''} ` +
      `(of ${found.length}); the largest few:`);
    exc.slice(0, 5).forEach((e) => console.log(
      `    ${e.graph} / ${e.trace} vs ${e.limitLabel}: ${num(e.amp)} dBµV at ${num(e.freq, 4)} MHz, ` +
      `limit ${num(e.limitVal)}, margin +${num(e.margin)} dB`));
    const t = exc[0];
    await page.eval(`switchToGraph(${JSON.stringify(t.graphId)})`);
    await sleep(1200);
    await page.eval(`window.__zoomProbe.showLimit(${JSON.stringify(t.key)})`);
    await sleep(500);
    const vp = await page.eval(`(() => {
      const v = projectState.currentGraph.defaultViewport || {};
      return { xMin: v.xMin, xMax: v.xMax, yMin: v.yMin, yMax: v.yMax,
        x: emcChart.scales.x.min, xMaxNow: emcChart.scales.x.max,
        y: emcChart.scales.y.min, yMaxNow: emcChart.scales.y.max };
    })()`);
    console.log(`  viewport after the switch: stored x ${num(vp.xMin, 3)}..${num(vp.xMax, 3)} ` +
      `y ${num(vp.yMin, 1)}..${num(vp.yMax, 1)}; drawn x ${num(vp.x, 3)}..${num(vp.xMaxNow, 3)} ` +
      `y ${num(vp.y, 1)}..${num(vp.yMaxNow, 1)}`);
    if (PROJECT) {
      // The owner's own viewport is the one to reproduce — framing it here would measure the
      // harness's framing instead of the picture being reported.
      await sleep(1200);
    } else {
      await page.eval(`window.__zoomProbe.frame(${t.freq}, ${t.limitVal - 8}, ${t.amp + 8}, 2.2)`);
      await sleep(1200);
    }

    let anchor = await page.eval(`window.__zoomProbe.pixelOf(${t.freq}, ${t.amp})`);
    const rows = [await measureRow(page, t.freq, t.traceId, t.key)];
    await mkdir(SHOTS, { recursive: true });
    await shot(page, join(SHOTS, 'step-00.png'));
    for (let i = 1; i <= NOTCHES; i++) {
      await wheel(page, anchor, -120, 0);
      await sleep(250);
      rows.push(await measureRow(page, t.freq, t.traceId, t.key));
      anchor = await page.eval(`window.__zoomProbe.pixelOf(${t.freq}, ${t.amp})`);
    }
    await shot(page, join(SHOTS, `step-${String(NOTCHES).padStart(2, '0')}.png`));
    rows.forEach((m, i) => console.log(
      `    ${String(i).padStart(2)}  x=[${num(m.xMin, 2)},${num(m.xMax, 2)}] y=[${num(m.yMin, 1)},${num(m.yMax, 1)}]  ` +
      `ink ${num(m.ink)} dBµV @${num(m.inkX, 4)} against limit ${num(m.ink - m.marginInk)}  margin +${num(m.marginInk)} dB ` +
      `(data +${num(m.marginTrue)})  px: ink y ${num(m.pxInk, 1)} limit ${num(m.pxLimitInk, 1)}  pts ${m.points}`));

    const first = rows[0], last = rows[rows.length - 1];
    const margins = rows.map((m) => m.marginInk);
    const spread = Math.max(...margins) - Math.min(...margins);
    check('the exceedance the eye reads off the screen is the data\'s own at every zoom step',
      spread < 0.01, `spread ${num(spread, 4)} dB over ${rows.length} steps`);
    check('the drawn trace still carries the data\'s own peak at every zoom step',
      rows.every((m) => m.drawn === null || Math.abs(m.drawn - m.trueMax) < 1e-4),
      `worst drawn-vs-data gap ${num(Math.max(...rows.map((m) => Math.abs((m.drawn ?? m.trueMax) - m.trueMax))), 6)} dB`);
    check('the amplitude axis does not move while zooming in on the peak',
      rows.every((m) => m.yMin === first.yMin && m.yMax === first.yMax),
      `${num(first.yMin, 2)}..${num(first.yMax, 2)} dBµV held over ${NOTCHES} notches`);
    check('the peak holds its height over the limit line on screen',
      Math.abs(last.pxInk - first.pxInk) < 2 && Math.abs(last.pxLimitInk - first.pxLimitInk) < 2,
      `peak ${num(first.pxInk, 1)} -> ${num(last.pxInk, 1)} px, limit ${num(first.pxLimitInk, 1)} -> ${num(last.pxLimitInk, 1)} px`);
    console.log(`  screenshots: ${join(SHOTS, 'step-00.png')} and step-${String(NOTCHES).padStart(2, '0')}.png`);
    if (GESTURE) await gestureBurst(page, t);
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Section 3 (GESTURE=1): what a zoom paints while the wheel is still turning.
 *
 * A zoom frame is repainted from the window the gesture started with, through the scales the
 * wheel is moving (see synchronizeDownsampledTraces in graph_viewer.html). That window was
 * sampled at the *interactive* detail — whatever the draw budget allowed at the time — and its
 * min/max buckets are the coarsest thing in the picture. Zoom far enough without a fresh window
 * and the whole view falls inside one bucket: the trace is then stroked as a straight segment
 * between two samples that are both off screen, and a peak standing over its limit line is not
 * drawn at all. The datasets cannot be asked about this — for the length of the gesture they hold
 * the stand-in — so this section reads the layer's own vertex list (window.__gesturePaint).
 */
async function gestureBurst(page, t) {
  // WHEEL_CTRL=1 holds Ctrl, which is the app's amplitude-only zoom, and WHEEL_OUT=1 reverses the
  // notch so that axis widens rather than narrows. Both exist because that pair is the one live
  // path on the current build that moves the trace against its limit line — the question this
  // section is asked most often ("did the trace slide down onto the line while I zoomed?").
  const mods = process.env.WHEEL_CTRL === '1' ? 2 : 0;
  const delta = process.env.WHEEL_OUT === '1' ? 120 : -120;
  console.log(`\n  section 3: the frames this zoom paints — ${NOTCHES} notches of ${mods ? 'Ctrl+wheel' : 'plain wheel'} ` +
    `(${delta < 0 ? 'narrowing' : 'widening'}), re-anchored on the peak`);
  await page.eval(`window.__zoomProbe.frame(${t.freq}, ${t.limitVal - 8}, ${t.amp + 8}, 2.2)`);
  await sleep(1200);
  let anchor = await page.eval(`window.__zoomProbe.pixelOf(${t.freq}, ${t.amp})`);
  const frames = [];
  let idle = 0;
  for (let i = 0; i < NOTCHES; i++) {
    await wheel(page, anchor, delta, mods);
    const m = await page.eval(
      `window.__zoomProbe.gestureFrame(${JSON.stringify(t.traceId)}, ${JSON.stringify(t.key)})`);
    if (m) frames.push(m); else idle++;
    anchor = await page.eval(`window.__zoomProbe.pixelOf(${t.freq}, ${t.amp})`);
  }

  const painted = frames.filter((m) => m.layerPaints && m.ink !== null);
  const lost = painted.filter((m) => m.ink < m.trueMax - 1e-4);
  // A frame painted from a window the view has outgrown has hardly any of its vertices left
  // inside the view: the rest of them are off screen, and the straight segments between them are
  // what the eye gets. A frame showing *this* view carries the vertices this view's own samples
  // ask for, down to a hand-downsampling floor (a vertex per few pixels, not per few buckets).
  const stale = painted.filter((m) => m.inView < Math.min(m.rawSamples, MIN_VIEW_VERTICES));
  const worstGap = frames.reduce((a, m) => Math.max(a, m.gapPx), 0);
  const worstMargin = painted.reduce((a, m) => (m.marginInk === null ? a
    : Math.max(a, Math.abs(m.marginInk - m.marginTrue))), 0);
  console.log(`    ${painted.length} layer frame(s), ${frames.length - painted.length} drawn by Chart.js, ` +
    `${idle} settled sample(s); window ${num(frames[0] && frames[0].xMin, 2)}..${num(frames[0] && frames[0].xMax, 2)} MHz ` +
    `-> ${num(frames[frames.length - 1] && frames[frames.length - 1].xMin, 4)}..${num(frames[frames.length - 1] && frames[frames.length - 1].xMax, 4)} MHz`);
  frames.forEach((m, i) => {
    if (i % Math.max(1, Math.round(frames.length / 8)) !== 0) return;
    console.log(`    ${String(i).padStart(2)}  pts ${String(m.points).padStart(5)}  ` +
      `y=[${num(m.yMin, 1)},${num(m.yMax, 1)}]  ink row ${num(m.pxInk, 1)} limit row ${num(m.pxLimit, 1)} ` +
      `(${num((m.pxInk ?? 0) - (m.pxLimit ?? 0), 1)} px)  in view ${m.inView}/${m.rawSamples} raw  ` +
      `paints ${num(m.ink)} vs data ${num(m.trueMax)}  margin +${num(m.marginInk)}`);
  });
  if (lost.length) {
    const w = lost.reduce((a, m) => (m.trueMax - m.ink > a.trueMax - a.ink ? m : a));
    console.log(`    worst: the frame painted ${num(w.ink)} dBµV where the window holds ${num(w.trueMax)} ` +
      `(${num(w.trueMax - w.ink)} dB short, ${w.inView} of its ${w.points} vertices in view, ` +
      `widest segment ${num(w.gapPx, 1)} px)`);
  }

  check('every zoom frame the layer paints carries the data\'s own peak',
    lost.length === 0, lost.length
      ? `${lost.length} of ${painted.length} frame(s) short by up to ${num(Math.max(...lost.map((m) => m.trueMax - m.ink)))} dB`
      : `all ${painted.length} layer frame(s), worst ${num(worstMargin, 6)} dB of margin error`);
  check('a zoom frame shows the view it is drawn through, not a window from before the zoom',
    stale.length === 0, stale.length
      ? `${stale.length} of ${painted.length} frame(s) had too few vertices in view, worst ` +
        `${stale.reduce((a, m) => Math.min(a, m.inView), Infinity)} vertices for ${stale[0].rawSamples} raw samples ` +
        `(widest segment ${num(worstGap, 1)} px)`
      : `all ${painted.length} layer frame(s) carry the view's vertices (widest segment ${num(worstGap, 1)} px)`);

  // The report this section exists for: the trace sliding down onto its limit line as the wheel
  // turns. Measured where the eye sees it — the amplitude axis, and the two rows on screen.
  const axes = painted.map((m) => `${m.yMin}|${m.yMax}`);
  const movedAxis = painted.filter((m) => `${m.yMin}|${m.yMax}` !== axes[0]);
  const gaps = painted.filter((m) => m.pxInk !== null && m.pxLimit !== null)
    .map((m) => m.pxInk - m.pxLimit);
  const gapSpread = gaps.length ? Math.max(...gaps) - Math.min(...gaps) : 0;
  const wrongRow = painted.filter((m) => m.pxInk !== null && m.pxTrue !== null
    && Math.abs(m.pxInk - m.pxTrue) > 2);
  check('the amplitude axis does not move while the wheel is turning',
    movedAxis.length === 0 && painted.length > 0,
    movedAxis.length
      ? `${movedAxis.length} of ${painted.length} frame(s) painted y=[${num(movedAxis[0].yMin, 1)},${num(movedAxis[0].yMax, 1)}] ` +
        `while the first frame was y=[${num(painted[0].yMin, 1)},${num(painted[0].yMax, 1)}]`
      : `y=[${num(painted[0] && painted[0].yMin, 1)},${num(painted[0] && painted[0].yMax, 1)}] over ${painted.length} frame(s)`);
  check('the peak holds its row over the limit line while the wheel is turning',
    gapSpread < 2,
    `${num(gaps.length ? Math.min(...gaps) : NaN, 1)}..${num(gaps.length ? Math.max(...gaps) : NaN, 1)} px ` +
    `(spread ${num(gapSpread, 1)} px over ${gaps.length} frame(s))`);
  check('no frame paints the trace at a height its data does not have',
    wrongRow.length === 0,
    wrongRow.length ? `${wrongRow.length} frame(s) off by up to ${num(Math.max(...wrongRow.map((m) => Math.abs(m.pxInk - m.pxTrue))))} px`
      : `every frame within 2 px of the data's own row`);
}

async function main() {
  const [httpPort, cdpPort] = [await freePort(), await freePort()];
  const server = await startServer(httpPort);
  const browser = await launch({ port: cdpPort, extraArgs: ['--window-size=1600,1000'] });
  const url = `http://127.0.0.1:${httpPort}/${PAGE}`;
  try {
    console.log('section 1: wheel zoom on the axes');
    await axisSection(browser, url);
    if (FULL) {
      console.log('\nsection 2: the DO160D peak over its limit line, thirty notches in');
      await fixtureSection(browser, url);
    } else {
      console.log('\n(section 2 skipped — set FULL=1 to import the DO160D file and zoom its largest exceedance)');
    }
  } finally {
    await browser.close();
    server.close();
  }
  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

await main();
