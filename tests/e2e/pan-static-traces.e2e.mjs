// Does a drag-pan move the traces, or only the grid behind them?
//
// The report this exists to answer: "When I pan in the trace viewer, I see the background move,
// but the traces itself are static."
//
// Screenshots taken over CDP cannot answer it: a capture costs tens of milliseconds, so the
// frame it returns may be one the app painted after the gesture settled (160 ms of quiet), and
// then every number describes the resting picture rather than the drag. So the measurement is
// taken inside the page instead, per painted frame, while the drag is running:
//
//   * `glTraceLayer.draw` is wrapped, and immediately after the layer has drawn, its own pixels
//     are read back with `readPixels` (still in the same task, before the drawing buffer is
//     recycled). That is what the gesture layer put on screen this frame.
//   * `Chart.prototype.draw` is wrapped too, and the chart canvas is read back after it. That is
//     what Chart.js put on screen this frame — traces included, when it drew them.
//   * each frame also records the x window, the pixel the scale gives a fixed frequency (the
//     background's own position), whether a gesture is in flight, and what the gesture layer was
//     asked to draw.
//
// From those per-frame ink profiles the ink's displacement is read off the pictures (best
// profile alignment, ±120 px) and compared with the grid's displacement in the same frame pair.
// A pan on this log x axis slides both by the same number of pixels, so the ratio is the answer:
// 1.00 means the traces follow the pan, 0.00 means they are static while the background moves.
//
// Usage:
//   node tests/e2e/pan-static-traces.e2e.mjs
//
// Env:
//   STEPS=40     drag steps, one input event each
//   STEP_PX=16   how far each step moves the pointer
//   SHOT=<dir>   also write CDP screenshots (before / a few during / after) there
//   GPU=1        run the browser with its GPU instead of software rasterisation
//   HEADFUL=1    run with a visible window
//   PAGE=…       which viewer to drive (default graph_viewer.html)
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const PAGE = process.env.PAGE || 'graph_viewer.html';
const STEPS = Number(process.env.STEPS || 40);
const STEP_PX = Number(process.env.STEP_PX || 16);
const SHOT_DIR = process.env.SHOT || null;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.til': 'application/octet-stream', '.TIL': 'application/octet-stream',
};

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? PAGE : path);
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
    server.listen(0, '127.0.0.1', () => ok(server));
  });
}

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
  const before = await page.eval(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0)`);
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
    await page.eval(`(() => {
      const c = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      if (c[${i}]) c[${i}].click();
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
    .reduce((n, g) => n + (g.traces || []).length, 0) > ${before}`, { timeoutMs: 120000 });
}

const canvasBox = (page) => page.eval(`(() => {
  const el = document.getElementById('emcChart');
  const b = el.getBoundingClientRect();
  return { x: b.x, y: b.y, w: b.width, h: b.height };
})()`);

const sendInput = (page, params) => page.cdp.send('Input.dispatchMouseEvent', params);

/** How far a profile has to move to line up with the next one: the ink's own displacement.
 *
 *  Sum of absolute differences over every integer shift in ±max, taking the shift that best
 *  matches, plus the margin over the runner-up so a flat profile cannot masquerade as a
 *  measurement. Two frames of a pan show the same curve in a different place, so this reads the
 *  displacement off the picture itself rather than trusting a centroid — a pan genuinely moves
 *  the centroid by much less than the grid, because curve enters at one edge and leaves at the
 *  other, and that artefact once looked like the bug being hunted here. */
function shiftOf(a, b, max = 120) {
  if (!a || !b || a.length < 8 || b.length < 8) return null;
  const n = Math.min(a.length, b.length);
  const costs = [];
  for (let s = -max; s <= max; s++) {
    let cost = 0, counted = 0;
    for (let i = 0; i < n; i++) {
      const j = i + s;
      if (j < 0 || j >= n) continue;
      cost += Math.abs(a[i] - b[j]);
      counted++;
    }
    if (counted) costs.push({ shift: s, cost: cost / counted });
  }
  if (!costs.length) return null;
  const sorted = [...costs].sort((x, y) => x.cost - y.cost);
  const best = sorted[0];
  const sum = a.reduce((x, y) => x + y, 0) + b.reduce((x, y) => x + y, 0);
  return {
    shift: best.shift,
    cost: +best.cost.toFixed(3),
    runnerUp: sorted[1] ? +sorted[1].cost.toFixed(3) : null,
    margin: sorted[1] && best.cost > 0 ? +(1 - best.cost / sorted[1].cost).toFixed(3) : 1,
    ink: sum,
  };
}

// ---------------------------------------------------------------------------------------------

let server = null, browser = null;
try {
  server = await startServer();
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/${PAGE}`;
  console.log(`pan-static-traces: ${url}`);

  browser = await launch({
    headless: !process.env.HEADFUL,
    disableGpu: process.env.GPU !== '1',
    extraArgs: ['--window-size=1600,1000'],
  });
  const page = await browser.newPage();
  await page.goto(url, { waitMs: 1500 });
  await page.waitFor(`!!window.__labProject && !!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
  await page.eval(`localStorage.clear()`);

  const t0 = Date.now();
  await importFixture(page);
  console.log(`imported ${basename(FIXTURE)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await sleep(4000); // let the post-commit repaints and the worker settle

  const box = await canvasBox(page);
  const cx = Math.round(box.x + box.w * 0.5), cy = Math.round(box.y + box.h * 0.5);
  console.log(`chart canvas ${Math.round(box.w)}x${Math.round(box.h)} at (${Math.round(box.x)}, ${Math.round(box.y)})`);

  // ---- The per-frame recorder -----------------------------------------------------------------
  const armed = await page.eval(`(() => {
    const chart = window.Chart && Chart.getChart(document.getElementById('emcChart'));
    if (!chart) return 'no chart';
    if (typeof glTraceLayer === 'undefined' || !glTraceLayer) return 'no gesture layer';
    const area = chart.chartArea;
    const dpr = chart.currentDevicePixelRatio || window.devicePixelRatio || 1;
    const glCanvas = document.getElementById('emcChartGL');
    const gl = glCanvas.getContext('webgl2') || glCanvas.getContext('webgl');
    const chartCanvas = document.getElementById('emcChart');
    const cctx = chartCanvas.getContext('2d');
    // One horizontal band per layer: the x structure is what is being measured, and reading a
    // whole 1123x520 buffer back per frame would stall the very gesture under test.
    const bandTop = Math.round(area.top * dpr + (area.height * dpr) * 0.45);
    const bandRows = Math.max(8, Math.round((area.height * dpr) * 0.25));
    const cols = Math.round(area.width * dpr);
    // Trace ink only: within 30 of a trace colour AND clearly coloured, so the axis and grid
    // greys cannot be mistaken for a trace.
    const rgb = (hex) => {
      const s = String(hex).trim();
      if (s.charAt(0) !== '#') return null;
      if (s.length === 4) return [parseInt(s[1] + s[1], 16), parseInt(s[2] + s[2], 16), parseInt(s[3] + s[3], 16)];
      return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
    };
    const wanted = chart.data.datasets.filter((d) => d && d.traceId && d.borderColor)
      .map((d) => rgb(d.borderColor)).filter(Boolean);
    const near = (r, g, b) => {
      if (Math.max(r, g, b) - Math.min(r, g, b) < 40) return false;
      for (const w of wanted) {
        if (Math.abs(r - w[0]) <= 30 && Math.abs(g - w[1]) <= 30 && Math.abs(b - w[2]) <= 30) return true;
      }
      return false;
    };
    const state = () => {
      const sx = chart.scales.x;
      return {
        t: +performance.now().toFixed(1),
        xMin: +sx.min.toFixed(4), xMax: +sx.max.toFixed(4),
        // Where the scale puts a fixed frequency: the background's own position.
        px100: +sx.getPixelForValue(100).toFixed(2),
        interacting: (typeof interacting !== 'undefined') ? interacting : null,
        geometry: (typeof gestureGeometry !== 'undefined' && gestureGeometry) ? gestureGeometry.length : null,
        standIn: chart.data.datasets.filter((d, i) => {
          if (!d || !d.traceId) return false;
          const data = Array.isArray(d.data) ? d.data : [];
          return data.length > 1 && data[0] && data[0].x === 0 && data[data.length - 1].x === 0;
        }).length,
        traces: chart.data.datasets.filter((d) => d && d.traceId).length,
        hiddenTraces: chart.data.datasets.filter((d, i) => d && d.traceId
          && chart.getDatasetMeta(i) && chart.getDatasetMeta(i).visible === false).length,
      };
    };
    // The chart canvas: what Chart.js painted, traces included.
    const chartProfile = () => {
      const img = cctx.getImageData(Math.round(area.left * dpr), bandTop, cols, bandRows).data;
      const prof = new Array(cols).fill(0);
      for (let i = 0; i < cols * bandRows; i++) {
        const o = i * 4;
        if (img[o + 3] < 32) continue;
        if (near(img[o], img[o + 1], img[o + 2])) prof[i % cols]++;
      }
      return prof;
    };
    // The gesture layer: its own pixels, read back straight after it has drawn, before the
    // drawing buffer is recycled.
    const glProfile = () => {
      const w = glCanvas.width, h = glCanvas.height;
      const x0 = Math.round(area.left * dpr);
      const y0 = Math.max(0, h - bandTop - bandRows); // GL reads bottom-up
      const buf = new Uint8Array(cols * bandRows * 4);
      gl.readPixels(x0, y0, cols, bandRows, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const prof = new Array(cols).fill(0);
      for (let i = 0; i < cols * bandRows; i++) if (buf[i * 4 + 3] > 32) prof[i % cols]++;
      return prof;
    };

    const rec = window.__pan = {
      frames: [], chartDraws: 0, glDraws: 0, glDrawn: 0, markers: [],
      mark(label) { rec.markers.push({ label: label, i: rec.frames.length, t: +performance.now().toFixed(1) }); },
      reset() { rec.frames.length = 0; rec.chartDraws = 0; rec.glDraws = 0; rec.glDrawn = 0; rec.markers.length = 0; },
    };
    const origDraw = glTraceLayer.draw.bind(glTraceLayer);
    glTraceLayer.draw = function (c) {
      const ok = origDraw(c);
      // BROKEN_GL=1: the pixels are still read back so the harness knows what the layer *would*
      // have painted, but the app is told what a machine without a WebGL context is told — that
      // nothing was painted. The app then clears the layer and leaves the frame to Chart.js.
      const reported = window.__breakGl ? false : ok;
      rec.glDraws++;
      rec.glDrawn += reported ? 1 : 0;
      const s = state();
      s.kind = 'gl';
      s.glOk = !!reported;
      s.glWouldDraw = !!ok;
      s.glInk = null;
      try { s.glProfile = glProfile(); } catch (err) { s.glError = String(err && err.message); }
      rec.pendingGl = { ok: !!reported, profile: s.glProfile };
      rec.frames.push(s);
      return reported;
    };
    const Chart_ = window.Chart;
    const origChartDraw = Chart_.prototype.draw;
    Chart_.prototype.draw = function (...args) {
      const out = origChartDraw.apply(this, args);
      if (this.canvas && this.canvas.id === 'emcChart') {
        rec.chartDraws++;
        const s = state();
        s.kind = 'chart';
        try { s.chartProfile = chartProfile(); } catch (err) { s.chartError = String(err && err.message); }
        // What the eye sees this frame: the gesture layer's pixels only survive on the canvas
        // when the app believed they were painted, and the Chart.js canvas sits on top of the
        // layer with everything transparent but its own ink. The two profiles added together
        // are therefore the composited picture, measured without a screenshot in the way.
        if (rec.pendingGl && rec.pendingGl.ok && rec.pendingGl.profile) {
          const gp = rec.pendingGl.profile;
          const cp = s.chartProfile || new Array(gp.length).fill(0);
          s.visibleProfile = cp.map((v, i) => v + (gp[i] || 0));
          s.visibleSource = 'gesture layer + chart';
        } else {
          s.visibleProfile = s.chartProfile;
          s.visibleSource = 'chart only';
        }
        rec.pendingGl = null;
        rec.frames.push(s);
      }
      return out;
    };
    return 'armed: band top ' + bandTop + ', ' + bandRows + ' rows, ' + cols + ' columns, '
      + wanted.length + ' trace colours';
  })()`);
  console.log(armed);
  if (!String(armed).startsWith('armed')) throw new Error(`the recorder could not be armed: ${armed}`);

  // The layer cannot always paint: `init()` fails when the browser will not give the canvas a
  // WebGL context, `draw()` fails when the chart has no area to draw into. BROKEN_GL=1 makes
  // that state deterministic so what the viewer shows then can be measured instead of argued
  // about: it is the same answer `glTraceLayer.draw()` itself gives on a machine with WebGL
  // unavailable — false, with nothing painted.
  if (process.env.BROKEN_GL === '1') {
    await page.eval(`(window.__breakGl = true)`);
    console.log('gesture layer forced to report that it cannot paint (BROKEN_GL=1)');
  }

  if (SHOT_DIR) {
    mkdirSync(SHOT_DIR, { recursive: true });
    const clip = { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 };
    const s = await page.cdp.send('Page.captureScreenshot', { format: 'png', clip });
    await writeFile(join(SHOT_DIR, 'rest.png'), Buffer.from(s.data, 'base64'));
  }

  // A busy worker is the other way a drag frame ends up with nothing for the gesture layer to
  // draw: the app asks for the new window on the first pan event, and until that reply lands the
  // layer has no geometry. JAM=<ms> holds the app's data requests back for that long, which is
  // what a worker still sampling an import, or answering a save ahead of them, does on its own.
  if (Number(process.env.JAM || 0) > 0) {
    const jam = Number(process.env.JAM);
    await page.eval(`(() => {
      const proto = Worker.prototype;
      const real = proto.postMessage;
      let held = 0;
      proto.postMessage = function (msg, ...rest) {
        const type = msg && msg.type;
        if (type === 'REQUEST_VIEWPORT_DATA' || type === 'REQUEST_FULL_RANGE_DATA') {
          held++;
          setTimeout(() => real.call(this, msg, ...rest), ${jam});
          return;
        }
        return real.call(this, msg, ...rest);
      };
      window.__pan.jammed = () => held;
      return true;
    })()`);
    console.log(`worker data requests held back by ${jam} ms (JAM)`);
  }

  // ---- The drag, with the recorder running -----------------------------------------------------
  await page.eval(`window.__pan.reset()`);
  await page.eval(`window.__pan.mark('press')`);
  await sendInput(page, { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 0; i < STEPS; i++) {
    await sendInput(page, {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: cx + Math.round((i + 1) * STEP_PX), y: cy,
    });
    await sleep(Number(process.env.STEP_MS || 20));
  }
  await page.eval(`window.__pan.mark('release')`);
  await sendInput(page, { type: 'mouseReleased', x: cx + STEPS * STEP_PX, y: cy, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(1200);
  if (SHOT_DIR) {
    const clip = { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 };
    const s = await page.cdp.send('Page.captureScreenshot', { format: 'png', clip });
    await writeFile(join(SHOT_DIR, 'after-settled.png'), Buffer.from(s.data, 'base64'));
  }

  const data = await page.eval(`(() => {
    const rec = window.__pan;
    return { frames: rec.frames, chartDraws: rec.chartDraws, glDraws: rec.glDraws, glDrawn: rec.glDrawn, markers: rec.markers };
  })()`);

  // ---- What the frames say ---------------------------------------------------------------------
  const frames = data.frames;
  const glFrames = frames.filter((f) => f.kind === 'gl' && f.glProfile);
  const chartFrames = frames.filter((f) => f.kind === 'chart' && f.chartProfile);
  console.log('');
  console.log(`${frames.length} painted frames recorded during the drag: Chart.js drew ${data.chartDraws},` +
    ` the gesture layer was asked to draw ${data.glDraws} times and drew ${data.glDrawn}`);
  console.log(`${glFrames.length} frames carry gesture-layer pixels, ${chartFrames.length} carry Chart.js pixels`);

  const report = (rows, key, title) => {
    const pairs = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1], b = rows[i];
      const al = shiftOf(a[key], b[key]);
      const gridShift = +(b.px100 - a.px100).toFixed(1);
      if (al) pairs.push({ gridShift, inkShift: al.shift, margin: al.margin, cost: al.cost,
                           ink: al.ink, interacting: b.interacting, t: b.t, glOk: b.glOk,
                           geometry: b.geometry, standIn: b.standIn });
    }
    // A pair only measures something when there was ink to move and the alignment is better than
    // the runner-up: zero ink would otherwise "align perfectly" at whatever shift came first.
    const usable = pairs.filter((p) => p.ink > 0 && p.margin > 0.02 && Math.abs(p.gridShift) >= 2);
    const noInk = pairs.filter((p) => p.ink === 0).length;
    console.log('');
    console.log(`${title}: ${pairs.length} frame pairs, ${usable.length} usable, ${noInk} with no ink at all`);
    for (const p of usable.slice(0, 14)) {
      console.log(`   t ${String(p.t).padStart(9)}  grid ${String(p.gridShift).padStart(6)} px` +
        `  ink ${String(p.inkShift).padStart(5)} px  ratio ${(p.inkShift / p.gridShift).toFixed(2)}` +
        `  margin ${p.margin}  ink px ${p.ink}  interacting ${p.interacting}  geom ${p.geometry}`);
    }
    if (usable.length > 14) console.log(`   … ${usable.length - 14} more`);
    const ratios = usable.map((p) => p.inkShift / p.gridShift);
    const mean = ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null;
    const sorted = [...ratios].sort((a, b) => a - b);
    // A frame whose ink stayed within a quarter of the grid's own movement painted the traces in
    // the place the gesture started. One of those is the bug; a drag is dozens of frames, so the
    // fraction is what the verdict is about, not whether a single frame was perfect.
    const staticPairs = usable.filter((p) => Math.abs(p.inkShift) < Math.max(2, Math.abs(p.gridShift) * 0.25)).length;
    return { pairs: pairs.length, usable: usable.length, noInk, mean, staticPairs,
             median: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
             ratios: ratios.map((r) => +r.toFixed(2)) };
  };

  const glReport = report(glFrames, 'glProfile', 'the gesture layer (what it painted on the frames it painted)');
  const chartReport = report(chartFrames, 'chartProfile', 'the chart canvas (what Chart.js drew, traces included)');
  const visibleReport = report(chartFrames, 'visibleProfile', 'the composited picture (what the drag actually showed)');
  const fmt = (v) => (v === null ? 'n/a' : v.toFixed(2));
  console.log('');
  console.log(`mean ink/grid displacement: gesture layer ${fmt(glReport.mean)},` +
    ` chart canvas ${fmt(chartReport.mean)}, on screen ${fmt(visibleReport.mean)}`);
  console.log(`  (1.00 = the traces follow the pan, 0.00 = static while the background moves)`);
  console.log(`frames that painted the traces where the gesture started: ` +
    `on screen ${visibleReport.staticPairs}/${visibleReport.usable},` +
    ` chart canvas ${chartReport.staticPairs}/${chartReport.usable},` +
    ` gesture layer ${glReport.staticPairs}/${glReport.usable}`);
  if (visibleReport.ratios.length) console.log(`  on-screen ratios, in order: ${visibleReport.ratios.join(' ')}`);

  const stuck = (r) => r.usable >= 3 && (r.staticPairs / r.usable > 0.1 || (r.mean !== null && r.mean < 0.5));
  const bug = stuck(visibleReport);
  console.log(bug
    ? 'VERDICT: frames of this drag painted the traces where they started while the background moved — the reported bug reproduces here.'
    : 'VERDICT: every frame of this drag moved the trace ink with the background.');
  if (process.env.DUMP) {
    await writeFile(process.env.DUMP, JSON.stringify({
      frames: frames.map(({ glProfile, chartProfile, visibleProfile, ...rest }) => rest),
      profiles: { gl: glFrames.length, chart: chartFrames.length },
    }, null, 1));
    console.log(`frames written to ${process.env.DUMP}`);
  }
  console.log('PAN_JSON ' + JSON.stringify({
    frames: frames.length, chartDraws: data.chartDraws, glDraws: data.glDraws, glDrawn: data.glDrawn,
    brokenGl: process.env.BROKEN_GL === '1', jamMs: Number(process.env.JAM || 0),
    gl: { pairs: glReport.pairs, usable: glReport.usable, noInk: glReport.noInk, mean: glReport.mean, staticPairs: glReport.staticPairs },
    chart: { pairs: chartReport.pairs, usable: chartReport.usable, noInk: chartReport.noInk, mean: chartReport.mean, staticPairs: chartReport.staticPairs },
    screen: { pairs: visibleReport.pairs, usable: visibleReport.usable, noInk: visibleReport.noInk, mean: visibleReport.mean, staticPairs: visibleReport.staticPairs },
    verdict: bug ? 'static-traces' : 'traces-follow',
  }));
  if (bug) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  if (server) server.close();
}
