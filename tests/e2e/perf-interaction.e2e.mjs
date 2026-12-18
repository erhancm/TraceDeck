// How slow pan/zoom interaction is in graph_viewer.html, and where the time goes.
//
// This is a measurement harness only: it changes no app source. It drives the real viewer in
// the system Chromium over the Chrome DevTools Protocol (tests/e2e/cdp.mjs), imports the
// owner's DO160D test through the real Import Workspace FILES times (the proven automation from
// tests/e2e/project-payload-size.e2e.mjs), then measures two input bursts:
//
//   burst A "zoom" — 40 CDP mouseWheel events at the canvas centre, alternating deltaY sign
//   burst B "pan"  — mousePressed, 60 mouseMoved steps (left button held), mouseReleased
//
// and reports, per burst: frames, elapsed, fps, p50/p90/p99 frame interval, % of intervals over
// 33 ms and 50 ms, and the worst frame. Alongside that it records:
//   * every requestAnimationFrame timestamp (sampler installed from the page, start/stop + stats)
//   * worker round trips for REQUEST_VIEWPORT_DATA → RENDER_DATA and
//     REQUEST_FULL_RANGE_DATA → FULL_RANGE_DATA, measured by wrapping Worker.prototype.postMessage
//     and getting the reply at the worker's message delivery — installed with
//     Page.addScriptToEvaluateOnNewDocument, so nothing in the app is touched.
//   * a CDP CPU profile of the page target during burst B (top functions by self time), plus a
//     best-effort CPU profile of the trace worker target, which is a *separate* target.
//   * the "settle" step: after the import commit, how long until the app stops asking the worker
//     for data.
//   * shape facts: graphs, traces per current graph, chart dataset count and points per dataset.
//
// Usage (a static file server for the repo root is all the app needs — import and rendering are
// client-side; no Worker/wrangler involved):
//
//   FILES=1 node tests/e2e/perf-interaction.e2e.mjs
//   FILES=3 node tests/e2e/perf-interaction.e2e.mjs
//
// Env:
//   FILES=3        how many times to import the DO160D test, one per view (default 1)
//   PORT=…         run the static server on this port instead of an ephemeral one
//   CDP_PORT=…     run Chromium's DevTools endpoint on this port instead of a free one
//   TOP=15         how many functions to list per CPU profile
//   HEADFUL=1      run with a visible window (headless by default)
//
// Every number printed comes from the page's own clock or the DevTools profiler; nothing is
// inferred. A JSON line prefixed PERF_JSON at the end carries the same numbers for a report.
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
/** Which build to measure. The same harness drives either one, so a baseline copy and the
 *  working tree are compared with the same numbers: PAGE=graph_viewer.baseline.html */
const PAGE = process.env.PAGE || 'graph_viewer.html';
const FILES = Number(process.env.FILES || 1);
const TOP = Number(process.env.TOP || 15);
const HTTP_PORT = Number(process.env.PORT || 0); // 0 = ephemeral
const CDP_PORT = Number(process.env.CDP_PORT || 0);
const SHOT_DIR = process.env.SHOT || null; // where to write before/during/after screenshots
const DRAIN_MS = 150; // frames after the last input event still belong to the burst
const ROWS = 40; // wheel events: one per ~16 ms
const MOVE_STEPS = 60; // pan steps: one per ~16 ms
const STEP_MS = 16;
// A burst that cannot finish inside this budget is truncated and reported as such: a viewer
// that will not answer an input event is a result, not a reason for the harness to hang.
const BURST_BUDGET_MS = Number(process.env.BURST_BUDGET_MS || 60000);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const num = (v, d = 1) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : 'n/a');

// ---------------------------------------------------------------------------------------------
// Page-side instrumentation, installed before any app script runs.

/** rAF sampler + worker round-trip meter, page side. Nothing here replaces app behaviour: the
 *  rAF loop is an extra loop, and the worker reply is read by an extra listener registered
 *  before the app assigns its own onmessage (so it runs in the same dispatch task, just first). */
const instrument = `(() => { try {
  const P = window.__perf = {
    frames: [], running: false, inputs: [], posts: [], roundTrips: [], workerCreated: 0, replyShape: {},
    dataRequest: { REQUEST_VIEWPORT_DATA: 'RENDER_DATA', REQUEST_FULL_RANGE_DATA: 'FULL_RANGE_DATA' },
  };
  P.startFrames = () => { P.frames = []; P.running = true; P.framesStartedAt = performance.now();
    const tick = (ts) => { if (!P.running) return; P.frames.push(ts); requestAnimationFrame(tick); };
    requestAnimationFrame(tick); };
  P.stopFrames = () => { P.running = false; P.framesStoppedAt = performance.now();
    return { frames: P.frames.length, t0: P.framesStartedAt, t1: P.framesStoppedAt }; };
  // Aggregate the task asks for, readable from Runtime.evaluate.
  P.workerLatency = {};
  P.aggregate = () => {
    const out = {};
    for (const kind of Object.keys(P.dataRequest)) {
      const ms = P.roundTrips.filter((r) => r.kind === kind).map((r) => r.ms).sort((a, b) => a - b);
      if (!ms.length) { out[kind] = { count: 0, mean: null, p90: null, max: null }; continue; }
      const at = (p) => ms[Math.min(ms.length - 1, Math.ceil((p / 100) * ms.length) - 1)];
      out[kind] = {
        count: ms.length,
        mean: +(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(2),
        p90: +at(90).toFixed(2), max: +ms[ms.length - 1].toFixed(2),
      };
    }
    return out;
  };
  // Input timestamps, so a burst's window is bounded by the page's own clock, not by Node's.
  for (const t of ['wheel', 'mousedown', 'mousemove', 'mouseup']) {
    window.addEventListener(t, () => P.inputs.push([t, performance.now()]), true);
  }
  // The commit click that starts the settle step, captured exactly where it happens.
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest && e.target.closest('#iws-commit');
    if (el) P.settleMark = performance.now();
  }, true);

  // One queue of outstanding request timestamps per request kind, keyed by worker instance.
  const queues = new WeakMap();
  const queueFor = (w) => { let q = queues.get(w); if (!q) { q = { REQUEST_VIEWPORT_DATA: [], REQUEST_FULL_RANGE_DATA: [] }; queues.set(w, q); } return q; };
  const noteReply = (ev) => {
    const reply = (ev.data && ev.data.type) || '?';
    const kind = Object.keys(P.dataRequest).find((k) => P.dataRequest[k] === reply);
    if (!kind) return;
    // The reply's own shape, so the harness says which build it measured: the older payload
    // carries a "datasets" array, the newer one a transferred Float32Array as { frames, floats }.
    // Kept for the largest reply of each kind (the first one arrives mid-import, with one trace),
    // and only recomputed when that grows — this meter runs on every reply and must stay cheap.
    const payload = (ev.data && ev.data.payload) || {};
    const ds = Array.isArray(payload.datasets) ? payload.datasets : null;
    const prev = P.replyShape[reply];
    if (!prev || (ds && ds.length >= (prev.datasets || 0))) {
      P.replyShape[reply] = {
        keys: Object.keys(payload).slice(0, 8),
        datasets: ds ? ds.length : undefined,
        datasetPoints: ds ? ds.reduce((n, d) => n + ((d.data || []).length), 0) : undefined,
        frames: typeof payload.frames === 'number' ? payload.frames : undefined,
        floats: payload.floats ? (payload.floats.length || payload.floats.byteLength) : undefined,
      };
    }
    const q = queueFor(ev.target || ev.currentTarget);
    const postT = q[kind].shift();
    if (postT === undefined) return; // a reply nothing asked for; not counted
    const replyT = performance.now();
    P.roundTrips.push({ kind, postT, replyT, ms: replyT - postT });
    P.workerLatency = P.aggregate();
  };

  // Worker.prototype.postMessage, wrapped rather than replaced: the app's own call still runs.
  const realPost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    const type = (message && message.type) || '?';
    const t = performance.now();
    P.posts.push({ type, t });
    if (P.dataRequest[type]) queueFor(this)[type].push(t);
    return realPost.call(this, message, ...rest);
  };
  const RealWorker = window.Worker;
  window.Worker = class extends RealWorker {
    constructor(...args) {
      super(...args);
      P.workerCreated++;
      // Alongside the app's handler: the app assigns worker.onmessage, and adding a second
      // listener leaves that slot untouched (shadowing onmessage is what breaks every reply).
      super.addEventListener('message', noteReply);
    }
  };
  // What the page itself spends per frame: every Chart.js update()/render() call (each one
  // includes the canvas draw), and long tasks, which separate "main thread busy" from "waiting
  // for something". Patched by the driver once the page is up (window.Chart is a global binding
  // by then), so nothing here depends on how the UMD bundle assigns it.
  P.stages = { chart: [], longTasks: [] };
  P.patchChart = (Chart) => {
    if (!Chart || !Chart.prototype || Chart.prototype.__ldvTimed) return P.chartTimed === true;
    Chart.prototype.__ldvTimed = true;
    P.chartTimed = true;
    for (const name of ['update', 'render']) {
      const real = Chart.prototype[name];
      if (typeof real !== 'function') continue;
      Chart.prototype[name] = function (...args) {
        const t = performance.now();
        try { return real.apply(this, args); }
        finally { P.stages.chart.push({ kind: name, t, ms: performance.now() - t }); }
      };
    }
    return true;
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) P.stages.longTasks.push({ t: e.startTime, ms: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (err) { P.longTaskError = String((err && err.message) || err); }
  P.installed = true;
} catch (err) { window.__perfError = String((err && err.message) || err); } })()`;

// ---------------------------------------------------------------------------------------------
// Small CDP client, for the browser-level session (to reach the trace worker target). The page
// session comes from cdp.mjs; this one only needs Target.* and child-session messages.

class BrowserCdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      } else {
        for (const h of this.handlers.get(msg.method) || []) h(msg.params, msg.sessionId);
      }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('browser CDP connection closed'));
      this.pending.clear();
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((ok, fail) => {
      ws.addEventListener('open', ok, { once: true });
      ws.addEventListener('error', () => fail(new Error(`browser ws connect failed: ${url}`)), { once: true });
    });
    return new BrowserCdp(ws);
  }
  /** A second client over a socket cdp.mjs already owns, so child sessions on that connection
   *  (which need a sessionId on every message) can be driven too. Each client only resolves the
   *  ids it sent, so they coexist on one WebSocket. */
  static fromSocket(ws) { return new BrowserCdp(ws); }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    return new Promise((ok, fail) => this.pending.set(id, { ok, fail, resolve: ok, reject: fail }));
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  close() { try { this.ws.close(); } catch { /* already gone */ } }
}

/** A browser-session send that gives up instead of hanging: a worker target that a debugger
 *  attaches to is paused until it is told to run, and an unanswered command must never stall the
 *  whole run. */
async function sent(cdp, method, params = {}, sessionId, ms = 8000) {
  let timer = null;
  try {
    return await Promise.race([
      cdp.send(method, params, sessionId),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${method} timed out after ${ms} ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The trace worker is a dedicated worker of the page: it is *not* in Target.getTargets and it is
 *  not part of the page's CPU profile. The only way to reach it is worker auto-attach armed on the
 *  browser session *before* the app creates it (see armWorkerAutoAttach below) — an already
 *  running dedicated worker cannot be attached afterwards. `typeof workerTraces` then says
 *  whether the session really is the app's trace worker.
 *
 *  Attaching can pause a worker until Runtime.runIfWaitingForDebugger, which is why every attach
 *  path resumes it: without that the app's worker goes silent and the viewer waits forever, which
 *  would be a finding about this harness, not about the viewer. */
async function pickTraceWorker(bc, sessions) {
  // A blob: URL is this page's own worker; anything else (extension workers) is not ours.
  const blobbed = sessions.filter((s) => /^blob:/.test(s.url));
  for (const s of (blobbed.length ? blobbed : sessions)) {
    try {
      const r = await sent(bc, 'Runtime.evaluate', { expression: 'typeof workerTraces', returnByValue: true }, s.sessionId, 5000);
      if (r.result && r.result.value === 'object') return { sessionId: s.sessionId, url: s.url };
    } catch { /* paused, detached, or not the trace worker */ }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// CPU profile aggregation: self time = the profiler's time delta attributed to each sample's node.

const shortUrl = (u) => {
  if (!u) return '';
  if (/graph_viewer\.html/.test(u)) return 'graph_viewer.html';
  if (u.startsWith('blob:')) return 'worker(blob)';
  try { return basename(new URL(u).pathname); } catch { return u.slice(0, 60); }
};

const callFrameOf = (node) => (node && node.callFrame) || {};
const describeFrame = (cf) => ({
  fn: cf.functionName || '(anonymous)',
  where: shortUrl(cf.url) + (cf.lineNumber >= 0 ? ':' + (cf.lineNumber + 1) : ''),
});

/**
 * Where a sample's time *came from*, for the native samples that name no JS function.
 *
 * `(program)` is the profiler's bucket for work with no JS frame on top of it — canvas
 * rasterisation, image decode, structured-clone deserialisation, style/layout — so a table of
 * self times says "73% native" and stops there, which is exactly the question that matters.
 * Walking up to the nearest JS ancestor names the call that provoked it: a `(program)` leaf
 * under `Chart.render` is Chart.js's own ink, and one under `Array.map` in the reply handler is
 * deserialisation. Same self-time accounting, attributed once to the frame above it.
 */
function programAttribution(profile, byId, samples, deltas, topN) {
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const acc = new Map();
  let totalUs = 0;
  for (let i = 0; i < samples.length; i++) {
    const node = byId.get(samples[i]);
    const cf = callFrameOf(node);
    if (cf.url || cf.functionName) continue; // a real JS frame; this table is about the native time
    totalUs += deltas[i] || 0;
    let p = parent.get(samples[i]);
    let guard = 0;
    while (p !== undefined && guard++ < 200) {
      const pcf = callFrameOf(byId.get(p));
      if (pcf.url || (pcf.functionName && pcf.functionName !== '(program)')) {
        const d = describeFrame(pcf);
        const key = d.fn + ' @ ' + d.where;
        acc.set(key, (acc.get(key) || 0) + (deltas[i] || 0));
        break;
      }
      p = parent.get(p);
    }
    if (p === undefined) acc.set('(no JS caller)', (acc.get('(no JS caller)') || 0) + (deltas[i] || 0));
  }
  const rows = [...acc.entries()].map(([k, us]) => ({ caller: k, ms: us / 1000 }))
    .sort((a, b) => b.ms - a.ms).slice(0, topN);
  return { rows, totalMs: totalUs / 1000 };
}

function aggregateProfile(profile, topN) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  const samples = profile.samples || [];
  const deltas = profile.timeDeltas || [];
  let sampledUs = 0;
  for (let i = 0; i < samples.length; i++) {
    const d = deltas[i] || 0;
    sampledUs += d;
    self.set(samples[i], (self.get(samples[i]) || 0) + d);
  }
  const rows = [...self.entries()]
    .map(([id, us]) => ({ ...describeFrame(callFrameOf(byId.get(id))), ms: us / 1000 }))
    .filter((r) => r.ms > 0)
    .sort((a, b) => b.ms - a.ms);
  return {
    rows: rows.slice(0, topN), rowCount: rows.length,
    program: programAttribution(profile, byId, samples, deltas, topN),
    sampledMs: sampledUs / 1000,
    wallMs: (profile.endTime - profile.startTime) / 1000,
    samples: samples.length,
  };
}

function printProfile(title, agg) {
  console.log(`  ${title}`);
  if (!agg) { console.log('    no profile'); return; }
  console.log(`    ${agg.samples} samples, ${num(agg.sampledMs, 0)} ms of ${num(agg.wallMs, 0)} ms wall` +
    `, ${agg.rowCount} distinct functions`);
  for (const r of agg.rows) {
    const pct = agg.sampledMs ? (100 * r.ms) / agg.sampledMs : 0;
    console.log(`    ${num(pct, 1).padStart(5)}%  ${num(r.ms, 0).padStart(6)} ms  ${r.fn}  ${r.where}`);
  }
  // The native bucket names no function, so say which JS call each native sample sits under.
  if (agg.program && agg.program.totalMs > 0) {
    console.log(`    native/native-adjacent (${num(agg.program.totalMs, 0)} ms) attributed to the JS call above it:`);
    for (const r of agg.program.rows) {
      const pct = agg.sampledMs ? (100 * r.ms) / agg.sampledMs : 0;
      console.log(`      ${num(pct, 1).padStart(5)}%  ${num(r.ms, 0).padStart(6)} ms  ${r.caller}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Frame statistics, computed in Node from the page's own rAF timestamps.

function frameStats(frames, t0, t1) {
  const f = frames.filter((t) => t >= t0 && t <= t1);
  const intervals = [];
  for (let i = 1; i < f.length; i++) intervals.push(f[i] - f[i - 1]);
  const sorted = [...intervals].sort((a, b) => a - b);
  const at = (p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : NaN);
  const mean = intervals.length ? intervals.reduce((a, b) => a + b, 0) / intervals.length : NaN;
  return {
    frames: f.length,
    windowMs: +(t1 - t0).toFixed(1),
    elapsedMs: f.length > 1 ? +(f[f.length - 1] - f[0]).toFixed(1) : +(t1 - t0).toFixed(1),
    fps: intervals.length ? +(1000 / mean).toFixed(1) : 0,
    p50: +at(50).toFixed(1), p90: +at(90).toFixed(1), p99: +at(99).toFixed(1),
    over33: intervals.length ? +(100 * intervals.filter((d) => d > 33).length / intervals.length).toFixed(1) : 0,
    over50: intervals.length ? +(100 * intervals.filter((d) => d > 50).length / intervals.length).toFixed(1) : 0,
    worst: intervals.length ? +Math.max(...intervals).toFixed(1) : 0,
  };
}

function rtStats(roundTrips, kind, t0, t1) {
  const ms = roundTrips.filter((r) => r.kind === kind && r.postT >= t0 && r.postT <= t1).map((r) => r.ms).sort((a, b) => a - b);
  if (!ms.length) return { count: 0, mean: null, p50: null, p90: null, max: null };
  const at = (p) => ms[Math.min(ms.length - 1, Math.ceil((p / 100) * ms.length) - 1)];
  return {
    count: ms.length,
    mean: +(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(2),
    p50: +at(50).toFixed(2), p90: +at(90).toFixed(2), max: +ms[ms.length - 1].toFixed(2),
  };
}

/** Chart.js work and long tasks inside a burst window, from the page's own clock. */
function stageStats(stages, t0, t1) {
  const inWindow = (t) => t >= t0 && t <= t1;
  const out = { chart: {}, longTasks: null };
  for (const kind of ['update', 'render']) {
    const ms = (stages.chart || []).filter((c) => c.kind === kind && inWindow(c.t)).map((c) => c.ms).sort((a, b) => a - b);
    if (!ms.length) { out.chart[kind] = { count: 0 }; continue; }
    const at = (p) => ms[Math.min(ms.length - 1, Math.ceil((p / 100) * ms.length) - 1)];
    out.chart[kind] = {
      count: ms.length,
      mean: +(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(1),
      p50: +at(50).toFixed(1), p90: +at(90).toFixed(1), max: +ms[ms.length - 1].toFixed(1),
      total: +ms.reduce((a, b) => a + b, 0).toFixed(1),
    };
  }
  const lt = (stages.longTasks || []).filter((l) => inWindow(l.t)).map((l) => l.ms).sort((a, b) => a - b);
  if (lt.length) {
    out.longTasks = {
      count: lt.length,
      total: +lt.reduce((a, b) => a + b, 0).toFixed(1),
      p50: +lt[Math.floor(lt.length / 2)].toFixed(1),
      max: +lt[lt.length - 1].toFixed(1),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Fixtures and drivers.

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
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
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

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The import, exactly as tests/e2e/project-payload-size.e2e.mjs drives it: the real Import
 *  Workspace, the file's twelve graph chips, each preview added, then one commit. */
async function importRound(page, round, FILES) {
  if (round > 0) {
    await page.eval(`document.querySelector('button.graph-tab-add[title="New view"]').click()`);
    await sleep(600);
  }
  const before = await page.eval(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0)`);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  // The row's own hint is the file's state: "parsing…" until the parser has objects, or the
  // error it stopped with. Waiting for text at all (not just "not parsing") is what makes this
  // wait mean something.
  await page.waitFor(`(() => {
    const h = document.querySelector('#iws-file-list .iws-file .iws-hint');
    return !!h && !!h.textContent && !/parsing/.test(h.textContent);
  })()`, { timeoutMs: 300000 });
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  const gotChips = await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`,
    { timeoutMs: 60000 }).then(() => true).catch(() => false);
  if (!gotChips) {
    // Say why, from the workspace's own DOM and the console: a stalled import is otherwise
    // indistinguishable from a harness that drives the UI wrong.
    const diag = await page.eval(`({
      files: [...document.querySelectorAll('#iws-file-list .iws-file')].map((f) => ({ cls: f.className, text: (f.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) })),
      staged: (document.getElementById('iws-stage-count') || {}).textContent,
      posts: (window.__perf.posts || []).slice(-8).map((p) => p.type),
    })`);
    console.log(`  import stalled — workspace: ${JSON.stringify(diag)}`);
    console.log(`  page errors: ${JSON.stringify((page.errors || []).slice(0, 4))}`);
    console.log(`  console: ${JSON.stringify((page.logs || []).slice(-8))}`);
    throw new Error('the import workspace never produced graph chips');
  }
  const chips = await page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`);
  if (round === 0) check('the DO160D test queues its twelve graph windows', chips === 12, `${chips} chips`);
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
    .reduce((n, g) => n + (g.traces || []).length, 0) > ${before}`, { timeoutMs: 120000 });
}

/** How long after the commit click the app stops asking the worker for data: the last data
 *  request (and its reply) are read only once the request stream has been quiet for a while. */
async function settleAfterCommit(page, { quietMs = 1500, timeoutMs = 90000 } = {}) {
  const count = () => page.eval(`(() => { const P = window.__perf; const m = P.settleMark || 0;
    return P.posts.reduce((n, p) => n + (p.t >= m && P.dataRequest[p.type] ? 1 : 0), 0); })()`);
  let last = -1, quietSince = Date.now();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const n = await count();
    if (n !== last) { last = n; quietSince = Date.now(); }
    else if (Date.now() - quietSince >= quietMs) break;
    if (Date.now() > deadline) break;
    await sleep(250);
  }
  return await page.eval(`(() => {
    const P = window.__perf, m = P.settleMark || 0;
    const reqs = P.posts.filter((p) => p.t >= m && P.dataRequest[p.type]);
    const replies = P.roundTrips.filter((r) => r.replyT >= m);
    const lastReq = reqs.length ? reqs[reqs.length - 1] : null;
    const lastReply = replies.length ? replies[replies.length - 1] : null;
    return {
      requests: reqs.length,
      viewportRequests: reqs.filter((p) => p.type === 'REQUEST_VIEWPORT_DATA').length,
      fullRangeRequests: reqs.filter((p) => p.type === 'REQUEST_FULL_RANGE_DATA').length,
      lastRequestMs: lastReq ? Math.round(lastReq.t - m) : null,
      lastReplyMs: lastReply ? Math.round(lastReply.replyT - m) : null,
      quietAfterLastRequestMs: lastReq ? Math.round(performance.now() - lastReq.t) : null,
    };
  })()`);
}

async function canvasCentre(page) {
  const r = await page.eval(`(() => {
    const el = document.getElementById('emcChart');
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width, h: b.height, top: b.y, bottom: b.bottom };
  })()`);
  if (!r || !r.w) throw new Error('the chart canvas has no size');
  return r;
}

/** How many points the chart is actually carrying right now. */
const drawnPoints = (page) => page.eval(`(() => {
  const c = (typeof emcChart !== 'undefined' && emcChart) || (window.Chart && Chart.getChart(document.getElementById('emcChart')));
  if (!c) return { datasets: 0, points: 0, gesturePoints: 0 };
  let points = 0, datasets = 0;
  c.data.datasets.forEach((d, i) => {
    if (!c.isDatasetVisible(i) || !Array.isArray(d.data) || !d.data.length) return;
    datasets++; points += d.data.length;
  });
  // During a gesture the trace datasets hold a fixed-length stand-in, so their own count says
  // nothing about the detail being drawn; the layer reports what it is actually drawing.
  return { datasets: datasets, points: points, gesturePoints: c.$gesturePoints || 0 };
})()`);

async function shot(page, file, clip) {
  const res = await page.cdp.send('Page.captureScreenshot', {
    format: 'png',
    clip: { x: clip.x - clip.w / 2, y: clip.top, width: clip.w, height: clip.h, scale: 1 },
  });
  await writeFile(file, Buffer.from(res.data, 'base64'));
  return file;
}

const xRange = (page) => page.eval(`(() => {
  const c = (typeof emcChart !== 'undefined' && emcChart) || (window.Chart && Chart.getChart(document.getElementById('emcChart')));
  if (!c) return null;
  return { min: c.options.scales.x.min, max: c.options.scales.x.max };
})()`);

/** A CDP send that gives up instead of hanging: an input event the renderer will not answer
 *  within `ms` is itself a measurement (the main thread is blocked), so it is recorded and the
 *  burst carries on rather than the whole run stalling. */
async function sendInput(page, params, stalls, label, ms = 10000) {
  const t0 = performance.now();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('input dispatch timed out')), ms);
  });
  try {
    await Promise.race([page.cdp.send('Input.dispatchMouseEvent', params), timeout]);
    return performance.now() - t0;
  } catch (err) {
    stalls.push({ what: label, ms: +(performance.now() - t0).toFixed(0), error: String(err.message) });
    return performance.now() - t0;
  } finally {
    clearTimeout(timer);
  }
}

const dispatchStats = (durations) => {
  if (!durations.length) return { count: 0, p50: null, p90: null, max: null };
  const s = [...durations].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  return {
    count: s.length, p50: +at(50).toFixed(1), p90: +at(90).toFixed(1),
    max: +s[s.length - 1].toFixed(1),
    mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(1),
  };
};

/** Burst A: wheel events at the canvas centre, alternating zoom direction, one per ~16 ms. */
async function burstZoom(page, centre, onMid = null) {
  const stalls = [];
  const durations = [];
  let sent = 0;
  await page.eval(`(() => { const P = window.__perf; P.inputs.length = 0; P.burstStart = performance.now(); return true; })()`);
  const t0 = performance.now();
  for (let i = 0; i < ROWS; i++) {
    const due = t0 + i * STEP_MS;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    durations.push(await sendInput(page, {
      type: 'mouseWheel', x: Math.round(centre.x), y: Math.round(centre.y),
      deltaX: 0, deltaY: i % 2 ? -120 : 120, modifiers: 0, pointerType: 'mouse',
    }, stalls, `wheel #${i}`));
    sent++;
    if (onMid && i === Math.floor(ROWS / 2)) await onMid();
    if (i % 10 === 9) console.log(`    zoom ${i + 1}/${ROWS} wheels, ${(performance.now() - t0).toFixed(0)} ms so far`);
    if (performance.now() - t0 > BURST_BUDGET_MS) break;
  }
  await sleep(DRAIN_MS);
  return { ...(await endBurst(page)), dispatch: dispatchStats(durations), stalls, sent, wanted: ROWS };
}

/** Burst B: press at the canvas centre, 60 moves with the left button held (a switchback across
 *  the canvas so the pan keeps running instead of pinning at an axis limit), then release. */
async function burstPan(page, centre) {
  const stalls = [];
  const durations = [];
  let sent = 0;
  const cx = Math.round(centre.x), cy = Math.round(centre.y);
  const halfW = Math.max(60, Math.round(centre.w * 0.3));
  const halfH = Math.max(30, Math.round(centre.h * 0.2));
  await page.eval(`(() => { const P = window.__perf; P.inputs.length = 0; P.burstStart = performance.now(); return true; })()`);
  durations.push(await sendInput(page, { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 }, stalls, 'press'));
  const t0 = performance.now();
  for (let i = 0; i < MOVE_STEPS; i++) {
    const due = t0 + i * STEP_MS;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    const phase = (i / MOVE_STEPS) * Math.PI * 2;
    durations.push(await sendInput(page, {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: cx + Math.round(halfW * Math.sin(phase)), y: cy + Math.round(halfH * Math.sin(phase * 2)),
    }, stalls, `move #${i}`));
    sent++;
    if (i % 10 === 9) console.log(`    pan ${i + 1}/${MOVE_STEPS} moves, ${(performance.now() - t0).toFixed(0)} ms so far`);
    if (performance.now() - t0 > BURST_BUDGET_MS) break;
  }
  // Always release, so the page is never left mid-drag even if the burst ran out of budget.
  durations.push(await sendInput(page, { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 }, stalls, 'release'));
  await sleep(DRAIN_MS);
  return { ...(await endBurst(page)), dispatch: dispatchStats(durations), stalls, sent, wanted: MOVE_STEPS };
}

async function endBurst(page) {
  return await page.eval(`(() => {
    const P = window.__perf;
    const t0 = P.burstStart, t1 = performance.now();
    return { t0, t1, frameT1: t1,
      inputs: P.inputs.length,
      firstInput: P.inputs.length ? P.inputs[0][1] : null,
      lastInput: P.inputs.length ? P.inputs[P.inputs.length - 1][1] : null,
      mouseInputs: P.inputs.filter((e) => e[0] !== 'mousemove').length,
      posts: P.posts.filter((p) => p.t >= t0 && p.t <= t1 && P.dataRequest[p.type]).length };
  })()`);
}

// ---------------------------------------------------------------------------------------------
// Run.


/** The gesture-frame repaints the page performed, and what each one cost. The app exposes the
 *  durations because a repaint that fits inside a frame is the whole point of the gesture path:
 *  `lastGesturePaintMs` is the same number it gates its own repaint rate on. */
async function gestureRepaintStats(page) {
  const ms = await page.eval(`(window.__gestureRepaintMs || []).slice()`).catch(() => []);
  if (!ms.length) return null;
  const sorted = [...ms].sort((a, b) => a - b);
  const at = (q) => +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(1);
  return {
    count: ms.length,
    p50: at(0.5), p90: at(0.9), max: +sorted[sorted.length - 1].toFixed(1),
    mean: +(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(1),
    total: +ms.reduce((a, b) => a + b, 0).toFixed(1),
  };
}

const results = { files: FILES, page: PAGE, shape: null, idleFrames: null, zoom: null, pan: null, settle: null, worker: null, profiles: {} };
let server = null, browser = null, bc = null, pageCdp = null, workerSession = null;
const workerSessions = []; // dedicated workers the browser session auto-attached, in creation order

try {
  const httpPort = HTTP_PORT || await freePort();
  const cdpPort = CDP_PORT || await freePort();
  server = await startServer();
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/${PAGE}`;
  console.log(`perf-interaction: PAGE=${PAGE} FILES=${FILES}, app ${url} (static server: import and rendering are client-side)`);

  browser = await launch({
    port: cdpPort,
    headless: !process.env.HEADFUL,
    // Software rasterisation (the default) is the honest worst case; GPU=1 measures the
    // browser the owner actually uses, where the page's own paint is not on the CPU.
    disableGpu: process.env.GPU !== '1',
    // CHROME_FLAGS=… reaches Chromium itself, for the paths a flag is the only way to force:
    // --disable-webgl is how the app's no-WebGL fallback is measured on a machine that has one.
    extraArgs: ['--window-size=1600,1000', ...(process.env.CHROME_FLAGS ? process.env.CHROME_FLAGS.split(/\s+/).filter(Boolean) : [])],
  });
  // The trace worker is its own target, so the browser-level session is needed to reach it.
  try {
    const version = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json();
    bc = await BrowserCdp.connect(version.webSocketDebuggerUrl);
  } catch (err) {
    console.log(`  note: no browser-level CDP session (${err.message}); worker CPU profile will be missing`);
  }
  if (bc) {
    // Armed before the page exists: a dedicated worker can only be caught as it is created.
    try {
      await sent(bc, 'Target.setDiscoverTargets', { discover: true });
    } catch { /* not needed for the worker path below */ }
    // Say up front whether this browser has a GPU, because every rasterisation number below
    // depends on it: a container without /dev/dri runs Chromium on the CPU, where a stroked
    // point costs orders of magnitude more than on a canvas the GPU rasterises.
    try {
      const info = await bc.send('SystemInfo.getInfo');
      const feature = (info && info.gpu && info.gpu.featureStatus) || {};
      const aux = (info && info.gpu && info.gpu.auxAttributes) || {};
      const wanted = ['gpu_compositing', 'rasterization', 'webgl', 'webgl2', 'canvas_oop_rasterization'];
      const shown = wanted.filter((k) => feature[k]).map((k) => `${k}=${feature[k]}`).join(' ');
      results.gpu = { feature: feature, glRenderer: aux.glRenderer || aux.glVendor || null };
      console.log(`  gpu feature status: ${shown || JSON.stringify(feature)}`);
      if (aux.glRenderer) console.log(`  gpu renderer: ${aux.glRenderer}`);
      else console.log('  gpu renderer: none reported — Chromium is rasterising on the CPU here');
    } catch (err) {
      console.log(`  gpu: SystemInfo unavailable (${err.message})`);
    }
  }

  const page = await browser.newPage();
  await page.cdp.send('Page.enable');
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: instrument });
  // The app's trace worker is a dedicated worker of *this page*: it never shows up in
  // Target.getTargets, so the only way to reach it is auto-attach on the page's own session,
  // armed before the app creates it. (A browser-level auto-attach does not see it.)
  if (bc) {
    // A second client on the page's own socket, for its worker child sessions.
    pageCdp = BrowserCdp.fromSocket(page.cdp.ws);
    pageCdp.on('Target.attachedToTarget', async (p) => {
      if (!p.targetInfo || p.targetInfo.type !== 'worker') return;
      workerSessions.push({ sessionId: p.sessionId, url: p.targetInfo.url || '' });
      // Attaching can park a worker until it is told to run; a parked worker would make the app
      // wait forever, which would be a finding about this harness rather than about the viewer.
      if (p.waitingForDebugger) await sent(pageCdp, 'Runtime.runIfWaitingForDebugger', {}, p.sessionId).catch(() => {});
    });
    try {
      await sent(pageCdp, 'Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
        filter: [{ type: 'worker' }, { exclude: true }],
      });
    } catch (err) {
      console.log(`  note: page-level worker auto-attach failed (${err.message}); worker CPU profile will be missing`);
    }
  }
  await page.goto(url, { waitMs: 1500 });
  const probe = await page.eval(`({ installed: !!window.__perf.installed, error: window.__perfError || null })`);
  check('the frame sampler and worker meter are installed before the app runs', probe.installed, JSON.stringify(probe));
  await page.waitFor(`!!window.__labProject && !!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
  await page.eval(`localStorage.clear()`);

  // ---- Import FILES times, then take the settle measurement on the last commit ----
  const importedAt = Date.now();
  for (let round = 0; round < FILES; round++) {
    await importRound(page, round, FILES);
    const settle = await settleAfterCommit(page);
    if (round === FILES - 1) results.settle = settle;
    console.log(`  round ${round + 1}/${FILES}: imported, worker data requests settled` +
      ` (last request +${settle.lastRequestMs} ms after commit, ${((Date.now() - importedAt) / 1000).toFixed(0)} s so far)`);
  }
  if (results.settle) {
    const s = results.settle;
    console.log(`  settle after the last commit: ${s.requests} data requests ` +
      `(${s.viewportRequests} viewport + ${s.fullRangeRequests} full-range); ` +
      `last request at +${s.lastRequestMs} ms, its reply at +${s.lastReplyMs} ms`);
  }

  // ---- Shape facts ----
  results.shape = await page.eval(`(() => {
    const out = { route: null, unreachable: [], ldvKeys: [] };
    const ps = window.__labProject;
    if (ps && ps.project) {
      const graphs = Object.values(ps.project.graphs);
      out.graphs = graphs.length;
      out.totalTraces = graphs.reduce((n, g) => n + (g.traces || []).length, 0);
      const cur = ps.project.graphs[ps.project.currentGraphId];
      out.currentGraph = cur ? (cur.name || '(unnamed)') : null;
      out.tracesPerCurrentGraph = cur ? (cur.traces || []).length : null;
    }
    let chart = null;
    try {
      if (typeof emcChart !== 'undefined' && emcChart) { chart = emcChart; out.route = 'script-scope binding emcChart'; }
      else if (window.Chart && Chart.getChart(document.getElementById('emcChart'))) { chart = Chart.getChart(document.getElementById('emcChart')); out.route = 'Chart.getChart(canvas)'; }
      else { out.unreachable.push('the Chart instance is not reachable (no emcChart binding, no Chart.getChart)'); }
    } catch (err) { out.unreachable.push('chart lookup threw: ' + String(err && err.message)); }
    if (chart) {
      out.datasets = chart.data.datasets.length;
      out.pointsPerDataset = chart.data.datasets.map((d) => ({ label: String(d.label), points: Array.isArray(d.data) ? d.data.length : 0 }));
      out.totalPoints = out.pointsPerDataset.reduce((n, d) => n + d.points, 0);
      out.xMin = chart.options.scales.x.min; out.xMax = chart.options.scales.x.max;
    }
    try { out.ldvKeys = Object.keys(window.LDV || {}).slice(0, 24); } catch { out.ldvKeys = ['(window.LDV unreadable)']; }
    return out;
  })()`);
  const sh = results.shape;
  console.log(`  shape: ${sh.graphs} graph(s), ${sh.totalTraces} traces in all, current graph "${sh.currentGraph}" ` +
    `with ${sh.tracesPerCurrentGraph} traces; x ${sh.xMin}–${sh.xMax} MHz; chart read via ${sh.route || 'nothing'}`);
  if (sh.datasets !== undefined) {
    console.log(`  chart: ${sh.datasets} datasets, ${sh.totalPoints} points in all — ` +
      sh.pointsPerDataset.map((d) => `${d.label}:${d.points}`).join(', '));
  }
  if (sh.unreachable.length) console.log(`  not reachable: ${sh.unreachable.join('; ')}`);
  check('the chart instance was reachable and has datasets', !!sh.datasets, JSON.stringify({ route: sh.route, unreachable: sh.unreachable }));

  // ---- Idle baseline, then the two bursts, on one continuous frame timeline ----
  await page.eval(`window.__perf.startFrames()`);
  const idleT0 = await page.eval(`performance.now()`);
  await sleep(1000);
  const idleT1 = await page.eval(`performance.now()`);

  // Time Chart.js work per burst. Patched here, after the page is up, because window.Chart is
  // only a global binding once the UMD bundle has run.
  const chartTimed = await page.eval(`window.__perf.patchChart(window.Chart)`);
  console.log(`  chart stage timing: ${chartTimed ? 'installed' : 'NOT installed (window.Chart not found)'}`);

  const centre = await canvasCentre(page);
  const inView = centre.top >= 0 && centre.bottom <= 1000;
  console.log(`  canvas centre (${Math.round(centre.x)}, ${Math.round(centre.y)}), ${Math.round(centre.w)}x${Math.round(centre.h)}` +
    `${inView ? '' : ' — NOTE: partly outside the 1000 px viewport'}`);

  if (SHOT_DIR) {
    mkdirSync(SHOT_DIR, { recursive: true });
    console.log(`  screenshots: ${await shot(page, join(SHOT_DIR, 'before-gesture.png'), centre)}`);
  }
  const zoomBefore = await xRange(page);
  // CPU profile of the page target, and of the app's worker target when it can be reached.
  // The worker is picked (and its profiler started) before the page's profile begins, so the
  // page profile's window is the burst itself rather than the lookup. Both bursts are profiled:
  // a wheel zoom and a drag touch different code — the zoom re-asks the worker for a window on
  // every notch, the drag reuses one — so a profile of one is not evidence about the other.
  const runProfiled = async (run) => {
    if (pageCdp) {
      const picked = await pickTraceWorker(pageCdp, workerSessions).catch(() => null);
      if (picked) {
        workerSession = picked.sessionId;
        try {
          await sent(pageCdp, 'Profiler.enable', {}, workerSession);
          await sent(pageCdp, 'Profiler.start', {}, workerSession);
        } catch (err) {
          console.log(`  note: the worker target would not start profiling (${err.message})`);
          workerSession = null;
        }
      } else {
        console.log(`  note: no attachable trace worker (auto-attach saw ${workerSessions.length} worker target(s): ` +
          `${JSON.stringify(workerSessions.map((s) => s.url.slice(0, 32)))}); worker CPU profile will be missing`);
      }
    }
    await page.cdp.send('Profiler.enable');
    await page.cdp.send('Profiler.setSamplingInterval', { interval: 1000 }); // 1 kHz, the DevTools default
    await page.cdp.send('Profiler.start');
    const burst = await run();
    const profile = pageCdp ? (await page.cdp.send('Profiler.stop')).profile : null;
    await page.cdp.send('Profiler.disable');
    let worker = null;
    if (workerSession) {
      try { worker = (await sent(pageCdp, 'Profiler.stop', {}, workerSession, 20000)).profile; } catch { /* worker gone */ }
    }
    return { burst, profile, worker };
  };

  const zoomRun = await runProfiled(() => burstZoom(
    page,
    centre,
    async () => {
      const drawn = await drawnPoints(page);
      results.midGesturePoints = drawn.gesturePoints || drawn.points;
      console.log(`  mid-gesture: ${drawn.datasets} datasets carrying ${drawn.points} points` +
        (drawn.gesturePoints ? ` — ${drawn.gesturePoints} drawn by the gesture layer` : ' (the gesture budget)'));
      if (SHOT_DIR) console.log(`  screenshots: ${await shot(page, join(SHOT_DIR, 'during-gesture.png'), centre)}`);
    },
  ));
  results.zoom = zoomRun.burst;
  results.zoom.repaints = await gestureRepaintStats(page);
  const zoomAfter = await xRange(page);

  const panBefore = await xRange(page);
  // Between-bursts hook: PATTERN is evaluated in the page after the zoom burst, so one page can
  // be A/B'd in a single run instead of comparing two runs whose machine state may differ.
  if (process.env.BETWEEN) {
    const v = await page.eval(process.env.BETWEEN).catch((err) => `error: ${err.message}`);
    console.log(`  between bursts: ${process.env.BETWEEN} -> ${JSON.stringify(v)}`);
  }
  const panRun = await runProfiled(() => burstPan(page, centre));
  results.pan = panRun.burst;
  results.pan.repaints = await gestureRepaintStats(page);
  const panAfter = await xRange(page);
  await page.eval(`window.__perf.stopFrames()`);
  const timeline = await page.eval(`({ frames: window.__perf.frames, roundTrips: window.__perf.roundTrips,
    posts: window.__perf.posts, workerCreated: window.__perf.workerCreated,
    latency: window.__perf.aggregate(), replyShape: window.__perf.replyShape,
    stages: window.__perf.stages, chartTimed: window.__perf.chartTimed === true })`);
  results.worker = {
    workersCreated: timeline.workerCreated,
    aggregate: timeline.latency,
    replyShape: timeline.replyShape,
    zoom: { viewport: rtStats(timeline.roundTrips, 'REQUEST_VIEWPORT_DATA', results.zoom.t0, results.zoom.t1),
            fullRange: rtStats(timeline.roundTrips, 'REQUEST_FULL_RANGE_DATA', results.zoom.t0, results.zoom.t1) },
    pan: { viewport: rtStats(timeline.roundTrips, 'REQUEST_VIEWPORT_DATA', results.pan.t0, results.pan.t1),
           fullRange: rtStats(timeline.roundTrips, 'REQUEST_FULL_RANGE_DATA', results.pan.t0, results.pan.t1) },
  };

  results.idleFrames = frameStats(timeline.frames, idleT0, idleT1);
  for (const [name, burst] of [['zoom', results.zoom], ['pan', results.pan]]) {
    burst.framesStats = frameStats(timeline.frames, burst.t0, burst.t1);
    burst.stages = stageStats(timeline.stages, burst.t0, burst.t1);
    burst.inputMs = burst.lastInput !== null && burst.firstInput !== null ? +(burst.lastInput - burst.firstInput).toFixed(1) : null;
    burst.inputCount = burst.inputs;
    burst.workerRequests = burst.posts;
  }
  {
    const drawn = await drawnPoints(page);
    results.settledPoints = drawn.points;
    console.log(`  settled: ${drawn.datasets} datasets carrying ${drawn.points} points (full detail restored)`);
  }
  if (SHOT_DIR) {
    console.log(`  screenshots: ${await shot(page, join(SHOT_DIR, 'after-gesture-settled.png'), centre)}`);
  }

  // ---- Draw bench: what one chart frame costs, split into JS recording and rasterisation ----
  //
  // update()/render() only *record* canvas commands; reading one pixel back forces the raster to
  // complete, so the difference between the two is the raster. Then the same measurement with the
  // trace datasets hidden (does it scale with points?) and with a short canvas (does it scale with
  // area?). This is what tells a per-point cost from a fixed per-frame one.
  results.drawBench = await page.eval(`(() => {
    const out = { error: null };
    const canvas = document.getElementById('emcChart');
    const chart = (window.Chart && window.Chart.getChart) ? window.Chart.getChart(canvas) : null;
    if (!chart) { out.error = 'chart not reachable'; return out; }
    const ctx = canvas.getContext('2d');
    const flush = () => ctx.getImageData(0, 0, 1, 1);
    const bench = (fn) => { fn(); const t0 = performance.now(); for (let i = 0; i < 8; i++) fn(); return (performance.now() - t0) / 8; };
    const round = (v) => +v.toFixed(2);
    out.dpr = window.devicePixelRatio;
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
      out.glRenderer = gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'no webgl';
    } catch (err) { out.glRenderer = 'error: ' + err.message; }
    out.backingStore = [canvas.width, canvas.height];
    out.cssSize = [canvas.clientWidth, canvas.clientHeight];
    out.datasets = chart.data.datasets.length;
    out.visibleDatasets = chart.data.datasets.filter((d, i) => chart.isDatasetVisible(i)).length;
    out.flushOnly = round(bench(flush));
    // Raw-canvas control: the same visible points stroked as plain polylines, no Chart.js.
    // The same points are also collected as flat coordinate arrays for the WebGL arm below, so
    // the two draw the identical geometry out of the identical loop. (A non-finite point breaks
    // the Path2D into a second subpath but is simply skipped for WebGL, which would join the
    // two; the fixtures here have none, and the difference could only flatter Canvas2D.)
    const xs = chart.scales.x, ys = chart.scales.y;
    const paths = [];
    const glPoints = [];
    let rawPoints = 0;
    chart.data.datasets.forEach((d, i) => {
      if (!chart.isDatasetVisible(i) || !Array.isArray(d.data) || d.data.length === 0) return;
      const p = new Path2D();
      const coords = [];
      let started = false;
      for (const point of d.data) {
        const px = xs.getPixelForValue(point.x), py = ys.getPixelForValue(point.y);
        if (!isFinite(px) || !isFinite(py)) { started = false; continue; }
        if (started) p.lineTo(px, py); else { p.moveTo(px, py); started = true; }
        coords.push(px, py);
        rawPoints++;
      }
      paths.push(p);
      if (coords.length >= 4) glPoints.push(new Float32Array(coords));
    });
    const onePath = new Path2D();
    for (const p of paths) onePath.addPath(p);
    out.rawControl = {
      paths: paths.length, points: rawPoints,
      strokePerPath: round(bench(() => { ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 1.2; for (const p of paths) ctx.stroke(p); flush(); })),
      strokeOnePath: round(bench(() => { ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 1.2; ctx.stroke(onePath); flush(); })),
      clearOnly: round(bench(() => { ctx.clearRect(0, 0, canvas.width, canvas.height); flush(); })),
    };
    // WebGL control: the same points, the same scales, uploaded once and drawn as line strips.
    // This is the arm that decides whether a WebGL trace layer is worth building, and it has to
    // run HERE — against this chart, at this state — because a standalone benchmark does not
    // reproduce this cost (measured: 11-17 ms standalone against 92-135 ms in-app for the same
    // operation). Reported with and without the readback, since a forced flush is a real cost on
    // a paravirtualised GPU and inflates the GPU arm specifically.
    out.webglControl = null;
    if (glPoints.length > 0) {
      try {
        const glc = document.createElement('canvas');
        glc.width = canvas.width; glc.height = canvas.height;
        const gl = glc.getContext('webgl2', { antialias: true, alpha: false })
                || glc.getContext('webgl', { antialias: true, alpha: false });
        if (gl) {
          const vs = 'attribute vec2 a; void main(){ vec2 p = a / vec2(' + canvas.width + '.0,' +
                     canvas.height + '.0) * 2.0 - 1.0; gl_Position = vec4(p.x, -p.y, 0.0, 1.0); }';
          const fsSrc = 'precision mediump float; void main(){ gl_FragColor = vec4(0.145,0.388,0.921,1.0); }';
          const mk = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
          const pr = gl.createProgram();
          gl.attachShader(pr, mk(gl.VERTEX_SHADER, vs));
          gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, fsSrc));
          gl.linkProgram(pr); gl.useProgram(pr);
          const loc = gl.getAttribLocation(pr, 'a');
          gl.enableVertexAttribArray(loc);
          gl.viewport(0, 0, canvas.width, canvas.height);
          gl.clearColor(1, 1, 1, 1);
          const bufs = glPoints.map((p) => {
            const b = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, b);
            gl.bufferData(gl.ARRAY_BUFFER, p, gl.STATIC_DRAW);
            return { b: b, n: p.length / 2 };
          });
          const px = new Uint8Array(4);
          const flushGl = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          const drawAll = () => {
            gl.clear(gl.COLOR_BUFFER_BIT);
            for (const e of bufs) {
              gl.bindBuffer(gl.ARRAY_BUFFER, e.b);
              gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
              gl.drawArrays(gl.LINE_STRIP, 0, e.n);
            }
          };
          const drawAndFlush = () => { drawAll(); flushGl(); };
          out.webglControl = {
            paths: bufs.length, points: rawPoints,
            glRenderer: out.glRenderer,
            drawAndFlush: round(bench(drawAndFlush)),
            drawOnly: round(bench(drawAll)),
            flushOnly: round(bench(flushGl)),
          };
        }
      } catch (err) { out.webglControl = { error: err.message }; }
    }
    // Does Chart.js's per-segment bezier (tension) cost anything on top of plain segments?
    const tensions = chart.data.datasets.map((d) => d.tension);
    chart.data.datasets.forEach((d) => { d.tension = 0; });
    chart.update('none');
    out.tensionZero = round(bench(() => { chart.update('none'); flush(); }));
    chart.data.datasets.forEach((d, i) => { d.tension = tensions[i]; });
    chart.update('none');
    out.recordOnly = round(bench(() => chart.update('none')));
    out.recordAndRaster = round(bench(() => { chart.update('none'); flush(); }));
    out.rasterOnly = round(bench(() => { chart.render(); flush(); }));
    // How the cost scales with how many traces are drawn: one point of the curve per step.
    const visible = chart.data.datasets.map((d, i) => chart.isDatasetVisible(i));
    const traceIndexes = [];
    for (let i = 0; i < chart.data.datasets.length - 2; i++) traceIndexes.push(i); // -2: marker datasets
    out.byTraces = [];
    for (const shownLabel of ['0', '5', '20', 'all']) {
      const shown = shownLabel === 'all' ? traceIndexes.length : Number(shownLabel);
      chart.data.datasets.forEach((d, i) => { chart.setDatasetVisibility(i, i < 6 || traceIndexes.indexOf(i) < shown); });
      chart.update('none');
      const points = chart.data.datasets.reduce((n, d, i) => n + (chart.isDatasetVisible(i) ? d.data.length : 0), 0);
      out.byTraces.push({ shown: shownLabel, points: points, ms: round(bench(() => { chart.update('none'); flush(); })) });
    }
    chart.data.datasets.forEach((d, i) => chart.setDatasetVisibility(i, visible[i]));
    chart.update('none');
    const vis = chart.data.datasets.map((d, i) => chart.isDatasetVisible(i));
    chart.data.datasets.forEach((d, i) => { if (i >= 6) chart.setDatasetVisibility(i, false); });
    chart.update('none');
    out.hiddenTracesRecordAndRaster = round(bench(() => { chart.update('none'); flush(); }));
    chart.data.datasets.forEach((d, i) => chart.setDatasetVisibility(i, vis[i]));
    chart.update('none');
    const parent = canvas.parentElement;
    const previousHeight = parent.style.height;
    parent.style.height = '200px';
    chart.resize();
    out.smallCanvasBackingStore = [canvas.width, canvas.height];
    out.smallCanvasRecordAndRaster = round(bench(() => { chart.update('none'); flush(); }));
    parent.style.height = previousHeight;
    chart.resize();
    chart.update('none');
    out.restored = true;
    return out;
  })()`);

  results.profiles.pageZoom = zoomRun.profile ? aggregateProfile(zoomRun.profile, TOP) : null;
  results.profiles.pagePan = panRun.profile ? aggregateProfile(panRun.profile, TOP) : null;
  // The worker is idle in both bursts (measured: 98.5% of the pan), so one table serves both.
  results.profiles.worker = panRun.worker ? aggregateProfile(panRun.worker, TOP) : null;
  results.ranges = { zoomBefore, zoomAfter, panBefore, panAfter };

  // ---- Report ----
  const row = (label, s) => `  ${label.padEnd(12)} frames ${String(s.frames).padStart(3)}  ` +
    `elapsed ${String(s.elapsedMs).padStart(6)} ms  fps ${String(s.fps).padStart(5)}  ` +
    `p50 ${String(s.p50).padStart(5)}  p90 ${String(s.p90).padStart(6)}  p99 ${String(s.p99).padStart(6)}  ` +
    `>33 ms ${String(s.over33).padStart(4)}%  >50 ms ${String(s.over50).padStart(4)}%  worst ${String(s.worst).padStart(6)} ms`;

  console.log(`\n  frame intervals (rAF timestamps from the page; window includes a ${DRAIN_MS} ms drain after the last input)`);
  console.log(row('idle (1 s)', results.idleFrames));
  console.log(row('burst A zoom', results.zoom.framesStats));
  console.log(row('burst B pan', results.pan.framesStats));
  for (const [name, b] of [['zoom', results.zoom], ['pan', results.pan]]) {
    console.log(`  burst ${name}: ${b.inputCount} input events (${b.mouseInputs} button/wheel) over ${num(b.inputMs, 0)} ms, ` +
      `${b.workerRequests} worker data requests posted` +
      (b.sent < b.wanted ? ` — TRUNCATED at ${b.sent}/${b.wanted} after ${BURST_BUDGET_MS} ms` : ''));
    // How long the browser took to accept each synthetic input event: the CDP send only returns
    // once the renderer has handled it, so this is the input path's own latency.
    console.log(`  burst ${name} input dispatch: p50 ${num(b.dispatch.p50, 1)} ms, p90 ${num(b.dispatch.p90, 1)} ms, ` +
      `max ${num(b.dispatch.max, 1)} ms, mean ${num(b.dispatch.mean, 1)} ms` +
      (b.stalls.length ? `, ${b.stalls.length} event(s) never answered within 10 s` : ''));
  }

  console.log(`\n  worker round trips (postMessage → reply delivery in the page)`);
  for (const [label, perBurst] of [['burst A zoom', results.worker.zoom], ['burst B pan', results.worker.pan]]) {
    for (const [kind, s] of [['viewport', perBurst.viewport], ['full-range', perBurst.fullRange]]) {
      console.log(`    ${(label + ' ' + kind).padEnd(24)} ${String(s.count).padStart(3)} ×  ` +
        `mean ${num(s.mean, 1).padStart(8)} ms  p50 ${num(s.p50, 1).padStart(7)} ms  ` +
        `p90 ${num(s.p90, 1).padStart(8)} ms  max ${num(s.max, 1).padStart(8)} ms`);
    }
  }
  console.log(`\n  page stage timing (wall clock around each Chart.js call — includes the canvas draw)`);
  for (const [name, b] of [['burst A zoom', results.zoom], ['burst B pan', results.pan]]) {
    if (b.repaints) console.log(`  burst ${name} gesture repaints: ${b.repaints.count} × ` +
      `mean ${num(b.repaints.mean, 1)} ms, p50 ${num(b.repaints.p50, 1)} ms, p90 ${num(b.repaints.p90, 1)} ms, ` +
      `max ${num(b.repaints.max, 1)} ms, total ${num(b.repaints.total, 0)} ms`);
    const upd = b.stages.chart.update || { count: 0 };
    const ren = b.stages.chart.render || { count: 0 };
    console.log(`    ${name}: update ${String(upd.count).padStart(3)} ×  mean ${num(upd.mean, 1).padStart(7)} ms  ` +
      `p50 ${num(upd.p50, 1).padStart(7)} ms  p90 ${num(upd.p90, 1).padStart(7)} ms  max ${num(upd.max, 1).padStart(7)} ms  ` +
      `total ${num(upd.total, 0).padStart(6)} ms` +
      (ren.count ? `  |  render ${ren.count} ×  mean ${num(ren.mean, 1)} ms` : ''));
    const lt = b.stages.longTasks;
    console.log(`    ${name}: long tasks (page >50 ms) ${lt ? `${lt.count} ×  total ${num(lt.total, 0)} ms  p50 ${num(lt.p50, 1)} ms  max ${num(lt.max, 1)} ms` : 'none observed'}`);
  }
  console.log('    (long tasks are the page blocking itself; a frame longer than them is the page waiting,');
  console.log('     e.g. on a worker reply — compare with the round-trip numbers above)');

  const db = results.drawBench || {};
  if (db.error) console.log(`\n  draw bench: ${db.error}`);
  else {
    console.log(`\n  draw bench (per call, mean of 8; raster forced with a 1-pixel readback)`);
    console.log(`    webgl renderer: ${db.glRenderer}`);
    console.log(`    canvas ${db.backingStore[0]}x${db.backingStore[1]} backing store for ${db.cssSize[0]}x${db.cssSize[1]} CSS px, dpr ${db.dpr}; ` +
      `${db.visibleDatasets}/${db.datasets} datasets visible`);
    console.log(`    update() record only            ${num(db.recordOnly, 2).padStart(8)} ms`);
    console.log(`    update() + raster               ${num(db.recordAndRaster, 2).padStart(8)} ms   (raster ≈ ${num(db.recordAndRaster - db.recordOnly, 2)} ms)`);
    console.log(`    render() + raster               ${num(db.rasterOnly, 2).padStart(8)} ms   (readback alone ${num(db.flushOnly, 2)} ms)`);
    if (db.rawControl) {
      console.log(`    raw canvas control: ${db.rawControl.paths} paths / ${db.rawControl.points} points — ` +
        `stroke per path ${num(db.rawControl.strokePerPath, 2)} ms, as one path ${num(db.rawControl.strokeOnePath, 2)} ms, ` +
        `clear+readback only ${num(db.rawControl.clearOnly, 2)} ms`);
      console.log(`    same chart with tension 0:      ${num(db.tensionZero, 2).padStart(8)} ms`);
    }
    if (db.webglControl) {
      const w = db.webglControl;
      if (w.error) console.log(`    webgl control: unavailable (${w.error})`);
      else {
        const speed = w.drawAndFlush > 0 && db.rawControl
          ? (db.rawControl.strokePerPath / w.drawAndFlush) : null;
        console.log(`    webgl control: ${w.paths} paths / ${w.points} points — ` +
          `draw+readback ${num(w.drawAndFlush, 2)} ms, draw only ${num(w.drawOnly, 2)} ms, ` +
          `readback only ${num(w.flushOnly, 2)} ms`);
        if (speed) {
          console.log(`    webgl vs raw canvas, same points: ${speed.toFixed(2)}× ` +
            `(${num(db.rawControl.strokePerPath, 2)} ms vs ${num(w.drawAndFlush, 2)} ms)` +
            (speed < 2 ? '  — under 2×, not worth a renderer rewrite' : ''));
        }
      }
    }
    if (db.byTraces) {
      for (const step of db.byTraces) {
        console.log(`    with ${String(step.shown).padStart(4)} traces drawn:   ${num(step.ms, 2).padStart(8)} ms for ${step.points} points` +
          `  (${step.points ? num(1000 * step.ms / step.points, 1) : 'n/a'} µs/point)`);
      }
    }
    console.log(`    update() + raster, traces hidden ${num(db.hiddenTracesRecordAndRaster, 2).padStart(7)} ms   (limits only)`);
    console.log(`    update() + raster, 200px canvas  ${num(db.smallCanvasRecordAndRaster, 2).padStart(7)} ms   (${db.smallCanvasBackingStore[0]}x${db.smallCanvasBackingStore[1]} backing store)`);
  }

  console.log('    all round trips measured, over the whole run (window.__perf.aggregate()):');
  for (const [req, s] of Object.entries(results.worker.aggregate)) {
    console.log(`      ${req.padEnd(26)} count ${String(s.count).padStart(4)}  mean ${num(s.mean, 1).padStart(8)} ms  ` +
      `p90 ${num(s.p90, 1).padStart(8)} ms  max ${num(s.max, 1).padStart(8)} ms`);
  }
  console.log(`    reply payload shape: ${JSON.stringify(results.worker.replyShape)}`);

  console.log(`\n  CPU profile per burst (page target only; the trace worker is a separate target)` +
    `, sampled at 1 kHz`);
  console.log('    (idle) and (program) are not JS: (program) is native work — canvas rasterisation and' +
    '\n    message deserialisation — and (idle) is the main thread waiting, mostly on the worker reply.');
  printProfile(`burst A zoom — page target`, results.profiles.pageZoom);
  printProfile(`burst B pan — page target`, results.profiles.pagePan);
  if (results.profiles.worker) printProfile('trace worker target (burst B window)', results.profiles.worker);
  else console.log('  trace worker: NOT profiled — no debugger session could be attached to its target; ' +
    'its samples are missing from the numbers above.');

  // ---- Validity: the bursts have to have actually moved the view ----
  const moved = (a, b) => !!a && !!b && (Math.abs(a.min - b.min) > 1e-9 || Math.abs(a.max - b.max) > 1e-9);
  check('the zoom burst changed the view', moved(zoomBefore, zoomAfter),
    `x ${JSON.stringify(zoomBefore)} → ${JSON.stringify(zoomAfter)}`);
  check('the pan burst changed the view', moved(panBefore, panAfter),
    `x ${JSON.stringify(panBefore)} → ${JSON.stringify(panAfter)}`);
  check('the frame sampler captured frames in both bursts',
    results.zoom.framesStats.frames > 5 && results.pan.framesStats.frames > 5,
    JSON.stringify({ zoom: results.zoom.framesStats.frames, pan: results.pan.framesStats.frames }));
  // On a machine that really rasterises, a gesture must never shed points — the whole point of
  // the layer is that it does not have to. Skipped where the browser rasterises on the CPU,
  // because there shedding is the correct behaviour.
  if (results.gpu && results.gpu.feature && results.gpu.feature.rasterization === 'enabled') {
    // Against the SETTLED window, not the import-time total: a gesture draws the window it is
    // looking at, which holds fewer points than the whole range. What must not happen is the
    // gesture drawing a decimated fraction of the window it is showing.
    const settledPoints = results.settledPoints || results.shape.totalPoints || 0;
    check('a gesture draws its window at full detail, not a reduced one',
      (results.midGesturePoints || 0) >= settledPoints,
      JSON.stringify({ gesture: results.midGesturePoints, settledWindow: settledPoints }));
  }
  check('the app did request worker data during the interaction',
    results.zoom.workerRequests + results.pan.workerRequests > 0,
    JSON.stringify({ zoom: results.zoom.workerRequests, pan: results.pan.workerRequests }));
  check('both bursts produced a page CPU profile', !!results.profiles.pageZoom && !!results.profiles.pagePan &&
    results.profiles.pageZoom.samples > 0 && results.profiles.pagePan.samples > 0,
    JSON.stringify({ zoom: results.profiles.pageZoom && results.profiles.pageZoom.samples,
      pan: results.profiles.pagePan && results.profiles.pagePan.samples }));
  check('the settle step was measured', !!results.settle && results.settle.lastRequestMs !== null,
    JSON.stringify(results.settle));
  check('one trace worker was created by the app (the meter wrapped it)', timeline.workerCreated === 1,
    `${timeline.workerCreated} worker(s)`);
} catch (err) {
  console.error('run failed:', (err && err.stack) || (err && err.message) || err);
  failures++;
} finally {
  if (workerSession && pageCdp) { try { await sent(pageCdp, 'Target.detachFromTarget', { sessionId: workerSession }, undefined, 3000); } catch { /* gone */ } }
  if (bc) bc.close();
  if (browser) await browser.close();
  if (server) server.close();
}

// One compact line per run, so several configurations can be compared without reading the rest.
console.log(`SUMMARY ${JSON.stringify({
  page: PAGE, files: FILES,
  shape: results.shape && { graphs: results.shape.graphs, traces: results.shape.totalTraces, current: results.shape.currentGraph, tracesInCurrent: results.shape.tracesPerCurrentGraph, datasets: results.shape.datasets, points: results.shape.totalPoints, x: [results.shape.xMin, results.shape.xMax] },
  idleFps: results.idleFrames && results.idleFrames.fps,
  zoom: results.zoom && results.worker && { frames: results.zoom.framesStats.frames, fps: results.zoom.framesStats.fps, p50: results.zoom.framesStats.p50, p90: results.zoom.framesStats.p90, p99: results.zoom.framesStats.p99, over33: results.zoom.framesStats.over33, over50: results.zoom.framesStats.over50, worst: results.zoom.framesStats.worst, inputMs: results.zoom.inputMs, dispatchP50: results.zoom.dispatch.p50, rtViewport: results.worker.zoom.viewport },
  pan: results.pan && results.worker && { frames: results.pan.framesStats.frames, fps: results.pan.framesStats.fps, p50: results.pan.framesStats.p50, p90: results.pan.framesStats.p90, p99: results.pan.framesStats.p99, over33: results.pan.framesStats.over33, over50: results.pan.framesStats.over50, worst: results.pan.framesStats.worst, inputMs: results.pan.inputMs, dispatchP50: results.pan.dispatch.p50, rtViewport: results.worker.pan.viewport },
  workerAll: results.worker && results.worker.aggregate,
  settle: results.settle && { requests: results.settle.requests, lastRequestMs: results.settle.lastRequestMs, lastReplyMs: results.settle.lastReplyMs },
  payloadShape: results.worker && results.worker.replyShape,
  pageProfileZoom: results.profiles.pageZoom && results.profiles.pageZoom.rows.slice(0, 6).map((r) => `${(100 * r.ms / results.profiles.pageZoom.sampledMs).toFixed(1)}% ${r.fn}${r.where ? ' ' + r.where : ''}`),
  pageProfilePan: results.profiles.pagePan && results.profiles.pagePan.rows.slice(0, 6).map((r) => `${(100 * r.ms / results.profiles.pagePan.sampledMs).toFixed(1)}% ${r.fn}${r.where ? ' ' + r.where : ''}`),
  nativeCallersZoom: results.profiles.pageZoom && results.profiles.pageZoom.program.rows.slice(0, 6).map((r) => `${(100 * r.ms / results.profiles.pageZoom.sampledMs).toFixed(1)}% ${r.caller}`),
  workerProfiled: !!results.profiles.worker,
  workerProfile: results.profiles.worker && results.profiles.worker.rows.slice(0, 6).map((r) => `${(100 * r.ms / results.profiles.worker.sampledMs).toFixed(1)}% ${r.fn}${r.where ? ' ' + r.where : ''}`),
})}`);

console.log(`\nPERF_JSON ${JSON.stringify(results)}`);
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
