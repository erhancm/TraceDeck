// How long a real project takes to get onto the screen: importing the owner's 19.8 MB DO160D
// test through the real Import Workspace, the per-graph previews, the commit to the model and
// first chart render, then switching between views afterwards.
//
// Measurement harness only: it changes no app source. It drives the viewer in system Chromium
// over CDP (tests/e2e/cdp.mjs) on a static file server, like perf-interaction.e2e.mjs, and reads
// every number from the page's own clock. Page-side instrumentation (installed before any app
// script) only observes: a long-task observer, a Chart.js wrapper, and a
// Worker.prototype.postMessage wrapper that timestamps the reply in the worker's message event.
// The first import also runs under the CDP sampling profiler so the parse's own hot functions
// are named instead of guessed.
//
// Usage:
//   node tests/e2e/perf-load.e2e.mjs
//   CHIPS=3: quick check (stop the previews after 3 chips); VIEWS=1: one view, no tab switch.
//
// Env: CHIPS (default 12, the file's own graph count) · VIEWS (default 2) · PORT · CDP_PORT
//      HEADFUL=1 · TOP=10 (profile rows)
// Output: readable lines plus one PERF_LOAD_JSON line carrying the same numbers.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = process.env.PAGE || 'graph_viewer.html';
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const CHIPS = Number(process.env.CHIPS || 12);
const VIEWS = Number(process.env.VIEWS || 2);
const TOP = Number(process.env.TOP || 10);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.til': 'application/octet-stream', '.TIL': 'application/octet-stream', '.png': 'image/png',
};

const instrument = `(() => { try {
  const P = window.__perf = { chart: [], longTasks: [], posts: [], roundTrips: [] };
  P.dataRequest = { REQUEST_VIEWPORT_DATA: 'RENDER_DATA', REQUEST_FULL_RANGE_DATA: 'FULL_RANGE_DATA' };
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
  const queues = new WeakMap();
  const qFor = (w) => { let q = queues.get(w); if (!q) { q = { REQUEST_VIEWPORT_DATA: [], REQUEST_FULL_RANGE_DATA: [] }; queues.set(w, q); } return q; };
  const reply = (ev) => {
    const type = (ev.data && ev.data.type) || '';
    const kind = Object.keys(P.dataRequest).find((k) => P.dataRequest[k] === type);
    if (!kind) return;
    const postT = qFor(ev.target)[kind].shift();
    if (postT === undefined) return;
    const t = performance.now();
    P.roundTrips.push({ kind, postT, replyT: t, ms: t - postT });
  };
  const realPost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    const type = (message && message.type) || '';
    P.posts.push({ type, t: performance.now() });
    if (P.dataRequest[type]) qFor(this)[type].push(performance.now());
    return realPost.call(this, message, ...rest);
  };
  const RealWorker = window.Worker;
  window.Worker = class extends RealWorker {
    constructor(...args) { super(...args); super.addEventListener('message', reply); }
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) P.longTasks.push({ t: e.startTime, ms: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (err) { P.longTaskError = String((err && err.message) || err); }
  P.installed = true;
} catch (err) { window.__perfError = String((err && err.message) || err); } })()`;

async function freePort() {
  return await new Promise((ok, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

/** One statistic block for a list of milliseconds. */
function stats(ms) {
  if (!ms || !ms.length) return { count: 0 };
  const s = [...ms].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length, sum: +sum.toFixed(0), mean: +(sum / s.length).toFixed(0),
    p50: +at(50).toFixed(0), p90: +at(90).toFixed(0), max: +s[s.length - 1].toFixed(0),
  };
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** Top functions by self time from a CDP CPU profile. */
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
    .map(([fn, ms]) => ({ fn, ms: +ms.toFixed(0) }));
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
  extraArgs: ['--window-size=1600,1000'],
});

const out = { page: PAGE, chips: CHIPS, views: VIEWS, rounds: [], results: {} };

/** One import round into the view on screen: open the workspace, hand over the file, stage
 *  every graph, commit. Returns the stage timings; the profiler only runs on request. */
async function importRound(page, { profile = false } = {}) {
  const r = {};
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await page.waitFor(`!!document.getElementById('import-ws-input')`, { timeoutMs: 10000 });
  await page.eval(`window.__perf.marks = { fileSetAt: performance.now() }; true`);
  if (profile) {
    await page.cdp.send('Profiler.enable');
    await page.cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await page.cdp.send('Profiler.start');
  }
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`(() => {
    const h = document.querySelector('#iws-file-list .iws-file .iws-hint');
    return !!h && !!h.textContent && !/parsing/.test(h.textContent);
  })()`, { timeoutMs: 300000 });
  r.parseDoneMs = await page.eval(`performance.now() - window.__perf.marks.fileSetAt`);
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    window.__perf.marks.chipsAt = performance.now();
    return true;
  })()`);
  const chipCount = await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`,
    { timeoutMs: 60000 }).then(() => page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`));
  r.chips = chipCount;
  r.parseToChipsMs = await page.eval(`performance.now() - window.__perf.marks.fileSetAt`);
  const parseLong = await page.eval(`(() => {
    const m = window.__perf.marks;
    const lt = window.__perf.longTasks.filter((e) => e.t >= m.fileSetAt && e.t <= m.chipsAt);
    return { count: lt.length, totalMs: lt.reduce((n, e) => n + e.ms, 0), maxMs: lt.reduce((n, e) => Math.max(n, e.ms), 0) };
  })()`);
  r.parseBlocking = { count: parseLong.count, totalMs: +parseLong.totalMs.toFixed(0), maxMs: +parseLong.maxMs.toFixed(0) };
  if (profile) {
    const { profile: prof } = await page.cdp.send('Profiler.stop');
    r.parseProfile = profileRows(prof, TOP);
  }

  const previews = [];
  const adds = [];
  const previewCount = Math.min(CHIPS, chipCount);
  for (let i = 0; i < previewCount; i++) {
    const p = await page.eval(`(async () => {
      const chips = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      const box = document.getElementById('iws-graph-preview-chart');
      if (box) box.innerHTML = '';
      const t0 = performance.now();
      chips[${i}].click();
      await new Promise((res) => {
        const tick = () => {
          const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure,\
 #iws-graph-preview-chart canvas.iws-gp-shot');
          if (c && c.width > 1 && c.height > 1) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const t1 = performance.now();
      const before = document.querySelectorAll('#iws-rule-list .iws-rule').length;
      document.getElementById('iws-graph-preview-add').click();
      await new Promise((res) => {
        const tick = () => {
          if (document.querySelectorAll('#iws-rule-list .iws-rule').length > before) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      const t2 = performance.now();
      return { previewMs: t1 - t0, addMs: t2 - t1 };
    })()`);
    previews.push(p.previewMs);
    adds.push(p.addMs);
  }
  r.preview = stats(previews);
  r.previewAdd = stats(adds);

  const commit = await page.eval(`(async () => {
    const before = Object.values(window.__labProject.project.graphs)
      .reduce((n, g) => n + (g.traces || []).length, 0);
    window.__perf.marks.commitAt = performance.now();
    document.getElementById('iws-commit').click();
    await new Promise((res) => {
      const tick = () => {
        const n = Object.values(window.__labProject.project.graphs)
          .reduce((a, g) => a + (g.traces || []).length, 0);
        if (n > before) return res();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const modelAt = performance.now();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { modelMs: modelAt - window.__perf.marks.commitAt, totalMs: performance.now() - window.__perf.marks.commitAt };
  })()`);
  r.commit = { modelMs: +commit.modelMs.toFixed(0), totalMs: +commit.totalMs.toFixed(0) };
  // The status pill's pass/fail scan over every sample of the view, timed on the real data:
  // it runs on every render of the Tests card and dominated the commit before item 045.
  r.statusMs = await page.eval(`(() => {
    const p = window.__labProject.project; const g = p.graphs[p.currentGraphId];
    const t0 = performance.now(); const s = LDV.evaluateGraphStatus(g);
    return +(performance.now() - t0).toFixed(0);
  })()`);
  r.commitChart = await page.eval(`(() => {
    const m = window.__perf.marks.commitAt;
    const calls = window.__perf.chart.filter((c) => c.t >= m);
    return { calls: calls.length, drawMs: calls.reduce((n, c) => n + c.ms, 0), maxMs: calls.reduce((n, c) => Math.max(n, c.ms), 0) };
  })()`);
  return r;
}

try {
  const page = await browser.newPage('about:blank');
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: instrument });
  const navAt = performance.now();
  await page.cdp.send('Page.navigate', { url });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await page.eval(`localStorage.clear()`);
  out.results.pageReadyMs = +(performance.now() - navAt).toFixed(0);
  await page.eval(`window.__perf.patchChart(window.Chart)`);
  console.log(`perf-load: PAGE=${PAGE} CHIPS=${CHIPS} VIEWS=${VIEWS} app ${url}`);
  console.log(`  page ready (app booted, empty workspace): ${out.results.pageReadyMs} ms`);

  for (let v = 0; v < VIEWS; v++) {
    if (v > 0) {
      await page.eval(`document.querySelector('button.graph-tab-add[title="New view"]').click()`);
      await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === ${v + 1}`,
        { timeoutMs: 30000 });
      await sleep(300);
    }
    const r = await importRound(page, { profile: v === 0 });
    out.rounds.push(r);
    console.log(`  view ${v + 1}: parse ${r.parseDoneMs.toFixed(0)} ms (${r.chips} chips at ` +
      `${r.parseToChipsMs.toFixed(0)} ms; main-thread long task ` +
      `${r.parseBlocking.totalMs} ms max ${r.parseBlocking.maxMs} ms), previews mean ${r.preview.mean} ms, ` +
      `commit model ${r.commit.modelMs} ms / painted ${r.commit.totalMs} ms, status scan ${r.statusMs} ms`);
    if (r.parseProfile) {
      console.log('    parse profile (self ms):');
      for (const row of r.parseProfile) console.log(`      ${String(row.ms).padStart(5)}  ${row.fn}`);
    }
  }

  // ---- View switch: click every tab and wait until its data has been drawn ----
  const tabs = await page.eval(`document.querySelectorAll('#graph-tab-bar .graph-tab').length`);
  const switches = [];
  for (let i = 0; i < tabs; i++) {
    const ms = await page.eval(`(async () => {
      const tabs = document.querySelectorAll('#graph-tab-bar .graph-tab');
      const t0 = performance.now();
      const replies = window.__perf.roundTrips.length;
      tabs[${i}].click();
      await new Promise((res) => {
        const tick = () => {
          if (window.__perf.roundTrips.length > replies) return res();
          // A tab already on screen needs no worker reply: settle on the frames instead.
          if (performance.now() - t0 > 400) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - t0;
    })()`);
    switches.push(ms);
  }
  out.results.tabs = tabs;
  out.results.viewSwitch = stats(switches);
  out.results.longTasks = await page.eval(`(() => {
    const lt = window.__perf.longTasks;
    return { count: lt.length, totalMs: lt.reduce((n, e) => n + e.ms, 0), maxMs: lt.reduce((n, e) => Math.max(n, e.ms), 0) };
  })()`);
  out.results.worker = await page.eval(`(() => {
    const g = {};
    for (const kind of Object.keys(window.__perf.dataRequest)) {
      const ms = window.__perf.roundTrips.filter((r) => r.kind === kind).map((r) => r.ms);
      g[kind] = { count: ms.length, mean: ms.length ? +(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(1) : null,
        max: ms.length ? +Math.max(...ms).toFixed(1) : null };
    }
    return g;
  })()`);
  console.log(`  view switch: ${tabs} tabs, mean ${out.results.viewSwitch.mean} ms (p50 ${out.results.viewSwitch.p50}, ` +
    `max ${out.results.viewSwitch.max}), total ${out.results.viewSwitch.sum} ms`);
  console.log(`  worker: ${JSON.stringify(out.results.worker)}`);
  console.log(`PERF_LOAD_JSON ${JSON.stringify(out)}`);
} catch (err) {
  console.log(`perf-load failed: ${err && err.message}`);
  console.log(`PERF_LOAD_JSON ${JSON.stringify({ ...out, error: String(err && err.message) })}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
