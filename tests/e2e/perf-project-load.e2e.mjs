// Project load / view switch performance on a large multi-view fixture.
//
// Measurement harness only (no app source changes): builds a multi-view project whose views
// carry thousands of samples, then times in the real viewer (Chromium over CDP):
//   1. fixture parse (JSON.parse of the saved-blob text)
//   2. fixture load: LDV.validateImportedProject (shape checks + normalizeProjectShape)
//   3. deserializeProject (worker reset + loadGraphIntoUI + tab bar)
//   4. first chart redraw after the load (worker round trip + Chart.js draw)
//   5. switching views with loadGraphIntoUI, sync cost + chart redraw for each switch
// It also records a CDP CPU profile of validate + deserialize so hot functions are named,
// not guessed.
//
// Usage:
//   node tests/e2e/perf-project-load.e2e.mjs
//   VIEWS=16 TRACES=4 POINTS=5000 node tests/e2e/perf-project-load.e2e.mjs
//   PROFILE=0 node tests/e2e/perf-project-load.e2e.mjs      skip CPU profiles
//
// Env: VIEWS (16) · TRACES (4) · POINTS (5000) · SWITCHES (4) · TOP (12) ·
//      PORT · CDP_PORT · HEADFUL=1
// Output: readable lines plus one PERF_PROJECT_JSON line with the same numbers.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = process.env.PAGE || 'graph_viewer.html';
const VIEWS = Number(process.env.VIEWS || 16);
const TRACES = Number(process.env.TRACES || 4);
const POINTS = Number(process.env.POINTS || 5000);
const SWITCHES = Number(process.env.SWITCHES || 4);
const TOP = Number(process.env.TOP || 12);
const PROFILE = process.env.PROFILE !== '0';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
};

const instrument = `(() => { try {
  const P = window.__perf = { chart: [], posts: [], roundTrips: [] };
  P.patchChart = (Chart) => {
    if (!Chart || !Chart.prototype || Chart.prototype.__ldvTimed) return true;
    Chart.prototype.__ldvTimed = true;
    for (const name of ['update', 'render']) {
      const real = Chart.prototype[name];
      if (typeof real !== 'function') continue;
      Chart.prototype[name] = function (...args) {
        const t = performance.now();
        try { return real.apply(this, args); }
        finally { P.chart.push({ kind: name, t, ms: performance.now() - t }); }
      };
    }
    return true;
  };
  const dataRequest = { REQUEST_VIEWPORT_DATA: 'RENDER_DATA', REQUEST_FULL_RANGE_DATA: 'FULL_RANGE_DATA' };
  const queues = new WeakMap();
  const qFor = (w) => { let q = queues.get(w); if (!q) { q = { REQUEST_VIEWPORT_DATA: [], REQUEST_FULL_RANGE_DATA: [] }; queues.set(w, q); } return q; };
  const reply = (ev) => {
    const type = (ev.data && ev.data.type) || '';
    const kind = Object.keys(dataRequest).find((k) => dataRequest[k] === type);
    if (!kind) return;
    const postT = qFor(ev.target)[kind].shift();
    if (postT === undefined) return;
    P.roundTrips.push({ kind, postT, replyT: performance.now() });
  };
  const realPost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    const type = (message && message.type) || '';
    P.posts.push({ type, t: performance.now() });
    if (dataRequest[type]) qFor(this)[type].push(performance.now());
    return realPost.call(this, message, ...rest);
  };
  const RealWorker = window.Worker;
  window.Worker = class extends RealWorker {
    constructor(...args) { super(...args); super.addEventListener('message', reply); }
  };
  P.installed = true;
} catch (err) { window.__perfError = String((err && err.message) || err); } })()`;

/** Deterministic large project payload, generated inside the page before timing.
 *  `rawText` is the saved-project JSON text; the fixture load starts from its parsed copy. */
const fixtureScript = `(() => {
  const views = ${VIEWS}, traces = ${TRACES}, points = ${POINTS};
  const freqs = new Array(points), baseAmps = [];
  for (let p = 0; p < points; p++) freqs[p] = +(30 * Math.pow(1000 / 30, p / (points - 1))).toFixed(3);
  for (let t = 0; t < traces; t++) {
    const amps = new Array(points);
    for (let p = 0; p < points; p++) amps[p] = +(28 + 6 * Math.sin(p / 17 + t) + Math.cos(p / 97) * t).toFixed(2);
    baseAmps.push(amps);
  }
  const graphs = {};
  for (let v = 0; v < views; v++) {
    const gid = 'view-' + v;
    const gtraces = [];
    for (let t = 0; t < traces; t++) {
      gtraces.push({
        id: gid + '-t' + t,
        label: 'Trace ' + t + ' of view ' + v,
        borderColor: ['#2563eb', '#dc2626', '#059669'][t % 3],
        hidden: t === traces - 1 && v % 2 === 1,
        freqs: freqs.slice(),
        amps: baseAmps[t].slice(),
      });
    }
    graphs[gid] = {
      id: gid,
      name: 'View ' + v,
      traces: gtraces,
      limits: {
        l1: { label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed', defaultChecked: true,
          data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }] },
      },
      markers: [{ trace: gid + '-t0', freq: 100, amp: 31 }],
      zoomWindows: [{ name: 'Window ' + v, xMin: 30, xMax: 300, yMin: 0, yMax: 60, visible: true, enabled: true }],
      doc: { eut: 'Fixture EUT', engineer: 'Perf', notes: 'Fixture view ' + v, customFields: { bench: 'B' + v } },
      metaFieldOrder: ['eut', 'equipmentId', 'serialNumber', 'operationCondition', 'polarity', 'operatingMode', 'client', 'operator', 'engineer', 'notes', 'customNotes'],
      metaFieldVisible: { eut: true, equipmentId: false, serialNumber: false, operationCondition: false, polarity: false, operatingMode: false, client: false, operator: false, engineer: true, notes: true, customNotes: true },
      axis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
      defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
      limitCheckedStates: { l1: true },
      visibleDocFields: {},
      viewMode: 'overlay',
    };
  }
  const project = {
    name: 'Perf fixture ' + views + ' views',
    currentGraphId: 'view-0',
    graphs,
    sharedFieldKeys: ['eut'],
    sharedDoc: { eut: 'Fixture EUT' },
    defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    showManualMarkers: true,
    schemaVersion: 2,
    euts: {}, modes: {}, tests: {}, runs: {}, currentTestId: null,
  };
  const text = JSON.stringify({ type: 'project', project });
  window.__fixtureText = text;
  return { textBytes: text.length, views, traces, points };
})()`;

async function freePort() {
  return await new Promise((ok, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

function profileRows(profile, top) {
  const selfMs = new Map();
  const nodes = new Map((profile.nodes || []).map((n) => [n.id, n]));
  (profile.samples || []).forEach((id, i) => {
    const n = nodes.get(id);
    if (!n) return;
    const cf = n.callFrame || {};
    const key = `${cf.functionName || '(anonymous)'} @ ${String(cf.url || '').split('/').pop()}:${(cf.lineNumber || 0) + 1}`;
    selfMs.set(key, (selfMs.get(key) || 0) + (profile.timeDeltas[i] || 0) / 1000);
  });
  return [...selfMs.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)
    .map(([fn, ms]) => ({ fn, ms: +ms.toFixed(1) }));
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? PAGE : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(Number(process.env.PORT || 0), '127.0.0.1', () => ok(s));
});
const url = `http://127.0.0.1:${server.address().port}/${PAGE}`;
const browser = await launch({
  port: Number(process.env.CDP_PORT || await freePort()),
  headless: !process.env.HEADFUL,
  extraArgs: ['--window-size=1500,1000'],
});

const out = { page: PAGE, views: VIEWS, traces: TRACES, points: POINTS, results: {} };
try {
  const page = await browser.newPage();
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: instrument });
  await page.goto(url, { waitMs: 1200 });
  // Clear persisted projects so the page starts on an empty default project.
  await page.eval(`(async () => {
    try { indexedDB.deleteDatabase('labviewer-blobstore'); } catch (e) {}
    localStorage.clear(); return true;
  })()`);
  await page.goto(url, { waitMs: 1200 });
  await page.waitFor(`typeof LDV !== 'undefined' && typeof deserializeProject === 'function' && typeof loadGraphIntoUI === 'function'`, { timeoutMs: 15000 });
  await page.waitFor(`emcChart && typeof emcChart.update === 'function'`, { timeoutMs: 10000 });
  // Patch Chart.js as soon as it exists (the page script creates it before load).
  await page.eval(`window.__perf.patchChart(Chart); true`);

  out.fixture = await page.eval(fixtureScript);

  // 1. Parse the fixture text into a fresh raw object (saved-blob shape).
  const parseMs = await page.eval(`(() => {
    const t0 = performance.now();
    window.__fixtureRaw = JSON.parse(window.__fixtureText);
    return performance.now() - t0;
  })()`);

  // 2. Validation/normalization (fixture load before touching editor state).
  await page.cdp.send('Profiler.enable');
  if (PROFILE) {
    await page.cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await page.cdp.send('Profiler.start');
  }
  const validate = await page.eval(`(() => {
    const t0 = performance.now();
    window.__fixtureNormalized = LDV.validateImportedProject(window.__fixtureRaw);
    const t1 = performance.now();
    return { ms: t1 - t0 };
  })()`);
  if (PROFILE) {
    const { profile } = await page.cdp.send('Profiler.stop');
    validate.profile = profileRows(profile, TOP);
    await page.cdp.send('Profiler.start');
  }

  // 3. deserializeProject: worker reset, loadGraphIntoUI for the active view, tab bar.
  const deserialize = await page.eval(`(async () => {
    const t0 = performance.now();
    await deserializeProject(window.__fixtureRaw, window.__fixtureNormalized);
    const t1 = performance.now();
    window.__deserializeTiming = { start: t0, end: t1 };
    return { ms: t1 - t0 };
  })()`);
  if (PROFILE) {
    const { profile } = await page.cdp.send('Profiler.stop');
    deserialize.profile = profileRows(profile, TOP);
  }

  // 4. First chart redraw after load: wait for the active view's traces in Chart.js and a frame.
  const firstChartMs = await page.eval(`(async () => {
    const deadline = performance.now() + 15000;
    let labels = [];
    while (performance.now() < deadline) {
      labels = (emcChart && emcChart.data && emcChart.data.datasets || []).map(d => d.label || '');
      if (labels.includes('Trace 0 of view 0')) break;
      await new Promise(r => setTimeout(r, 5));
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const done = performance.now();
    const timing = window.__deserializeTiming;
    const replies = window.__perf.roundTrips.filter(r => r.replyT <= done);
    const lastReply = replies.length ? Math.max(...replies.map(r => r.replyT)) : null;
    return {
      done, lastReply, matched: labels.includes('Trace 0 of view 0'),
      sinceStartMs: done - timing.start, afterDeserializeMs: done - timing.end,
      chartCalls: window.__perf.chart.slice(-10),
    };
  })()`);

  // 5. Switch views through loadGraphIntoUI (sync cost) and wait for the chart to redraw.
  const switches = [];
  const ids = await page.eval(`Object.keys(projectState.project.graphs)`);
  const targets = ids.slice(1, 1 + SWITCHES);
  // Switch back to view 0 at the end so later runs start from the same state.
  for (const id of targets) {
    const r = await page.eval(`(async () => {
      const chartBefore = window.__perf.chart.length;
      const postsBefore = window.__perf.posts.length;
      const t0 = performance.now();
      loadGraphIntoUI(${JSON.stringify(id)});
      const t1 = performance.now();
      const want = 'Trace 0 of view ' + ${JSON.stringify(id)}.split('-').pop();
      const deadline = performance.now() + 15000;
      while (performance.now() < deadline) {
        const labels = (emcChart && emcChart.data && emcChart.data.datasets || []).map(d => d.label || '');
        if (labels.includes(want)) break;
        await new Promise(r => setTimeout(r, 5));
      }
      const t2 = performance.now();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const t3 = performance.now();
      return {
        id: ${JSON.stringify(id)}, syncMs: t1 - t0, dataReadyMs: t2 - t0, frameReadyMs: t3 - t0,
        chartCalls: window.__perf.chart.length - chartBefore,
        posts: window.__perf.posts.slice(postsBefore).map(p => p.type),
      };
    })()`);
    switches.push(r);
  }

  out.results = {
    parseMs: +parseMs.toFixed(1),
    validateMs: +validate.ms.toFixed(1),
    deserializeMs: +deserialize.ms.toFixed(1),
    validateProfile: validate.profile,
    deserializeProfile: deserialize.profile,
    firstChart: {
      matched: firstChartMs.matched,
      sinceLoadStartMs: +firstChartMs.sinceStartMs.toFixed(1),
      afterDeserializeMs: +firstChartMs.afterDeserializeMs.toFixed(1),
      lastWorkerReply: firstChartMs.lastReply == null ? null : +firstChartMs.lastReply.toFixed(1),
      chartCalls: firstChartMs.chartCalls,
    },
    switches: switches.map(s => ({
      id: s.id, syncMs: +s.syncMs.toFixed(1), dataReadyMs: +s.dataReadyMs.toFixed(1),
      frameReadyMs: +s.frameReadyMs.toFixed(1), chartCalls: s.chartCalls, posts: s.posts,
    })),
  };

  console.log(`fixture: ${VIEWS} views x ${TRACES} traces x ${POINTS} points (${out.fixture.textBytes} bytes JSON)`);
  console.log(`parse:       ${out.results.parseMs} ms`);
  console.log(`validate:    ${out.results.validateMs} ms`);
  console.log(`deserialize: ${out.results.deserializeMs} ms`);
  console.log(`first chart: +${out.results.firstChart.afterDeserializeMs} ms after deserialize (+${out.results.firstChart.sinceLoadStartMs} ms from validate start), matched=${out.results.firstChart.matched}`);
  if (validate.profile) {
    console.log('validate top self-time:');
    for (const r of validate.profile) console.log(`  ${r.ms.toFixed(1).padStart(7)} ms  ${r.fn}`);
  }
  if (deserialize.profile) {
    console.log('deserialize top self-time:');
    for (const r of deserialize.profile) console.log(`  ${r.ms.toFixed(1).padStart(7)} ms  ${r.fn}`);
  }
  console.log('switches (loadGraphIntoUI):');
  for (const s of out.results.switches) {
    console.log(`  ${s.id}: sync ${s.syncMs} ms · data ${s.dataReadyMs} ms · frame ${s.frameReadyMs} ms · posts ${s.posts.join(',')}`);
  }
  console.log('PERF_PROJECT_JSON ' + JSON.stringify(out));
} finally {
  await browser.close().catch(() => {});
  server.close();
}
