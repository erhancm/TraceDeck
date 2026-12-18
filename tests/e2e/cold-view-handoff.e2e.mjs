// Cold-view handoff on the real DO160D project: when a view the worker has never seen (or
// has dropped under Memory Saver) is opened again, the page converts every trace's model
// arrays to Float64Array buffers, transfers them, and the worker indexes each trace into
// its min/max envelope. This harness measures that path on the owner's 19.8 MB TIL file,
// per trace, end to end, in a real browser.
//
// Measurement harness only: it changes no app source. It imports the real TIL through the
// normal Import Workspace, turns on Memory Saver, visits a second view (which makes the
// worker drop the first view's copies), then switches back and reads every timestamp from
// the page's own clock. A second pass re-sends each trace alone to price the worker's
// envelope build per trace. Item 076 used it before/after switching the model's sample
// arrays from number[] to Float64Array: cold handoff 50.9–57.6 ms -> 19.2–19.4 ms.
//
// Usage:
//   node tests/e2e/cold-view-handoff.e2e.mjs
//   CHIPS=3 node tests/e2e/cold-view-handoff.e2e.mjs     # quick smoke check
// Env: CHIPS (default 12) · ROUNDS (default 5 cold switches) · PORT · CDP_PORT · CHROME_PATH · HEADFUL=1
// Output: readable lines plus one COLD_VIEW_JSON line carrying the same numbers.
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
const ROUNDS = Number(process.env.ROUNDS || 5);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json',
  '.til': 'application/octet-stream', '.TIL': 'application/octet-stream', '.png': 'image/png',
};

const instrument = `(() => { try {
  const C = window.__cold = { posts: [], msgs: [], longTasks: [] };
  const realPost = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    const type = (message && message.type) || '';
    if (C.capture) {
      const t = performance.now();
      if (type === 'ADD_TRACE') {
        const p = message.payload || {};
        C.posts.push({ type, t, bytes: ((p.freqs && p.freqs.byteLength) || 0) + ((p.amps && p.amps.byteLength) || 0) });
      } else if (type === 'ADD_TRACES' || type === 'CLEAR_TRACES' || type === 'DROP_TRACES') {
        const p = message.payload || {};
        C.posts.push({ type, t, ids: (p.traces && p.traces.length) || (p.ids && p.ids.length) || 0 });
      }
    }
    return realPost.call(this, message, ...rest);
  };
  const RealWorker = window.Worker;
  window.Worker = class extends RealWorker {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', (ev) => {
        if (!C.capture) return;
        const d = ev.data || {};
        const type = d.type || '';
        if (type === 'TRACE_DATA_NEEDED' || type === 'RENDER_DATA' || type === 'FULL_RANGE_DATA') {
          const p = d.payload || {};
          C.msgs.push({ type, t: performance.now(), ids: (p.ids && p.ids.length) || 0,
            frames: p.frames ? p.frames.length : undefined });
        }
      });
    }
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) C.longTasks.push({ t: e.startTime, ms: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch (err) { C.longTaskError = String((err && err.message) || err); }
  C.installed = true;
} catch (err) { window.__coldError = String((err && err.message) || err); } })()`;

async function freePort() {
  return await new Promise((ok, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

function stats(ms) {
  if (!ms || !ms.length) return { count: 0 };
  const s = [...ms].sort((a, b) => a - b);
  const at = (p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length, sum: +sum.toFixed(1), mean: +(sum / s.length).toFixed(2),
    p50: +at(50).toFixed(2), p90: +at(90).toFixed(2), max: +s[s.length - 1].toFixed(2),
  };
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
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
const out = { page: PAGE, chips: CHIPS, rounds: ROUNDS, results: {} };

try {
  const page = await browser.newPage('about:blank');
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: instrument });
  const navAt = performance.now();
  await page.cdp.send('Page.navigate', { url });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await page.eval(`localStorage.clear()`);
  out.results.pageReadyMs = +(performance.now() - navAt).toFixed(0);
  console.log(`cold-view: PAGE=${PAGE} CHIPS=${CHIPS} app ${url}`);

  // ---- Import the real DO160D file through the Import Workspace ----
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await page.waitFor(`!!document.getElementById('import-ws-input')`, { timeoutMs: 10000 });
  const fileAt = performance.now();
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`(() => {
    const h = document.querySelector('#iws-file-list .iws-file .iws-hint');
    return !!h && !!h.textContent && !/parsing/.test(h.textContent);
  })()`, { timeoutMs: 300000 });
  out.results.parseMs = +(performance.now() - fileAt).toFixed(0);
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`, { timeoutMs: 60000 });
  const chipCount = await page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`);
  for (let i = 0; i < Math.min(CHIPS, chipCount); i++) {
    await page.eval(`(async () => {
      const chips = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      const box = document.getElementById('iws-graph-preview-chart');
      if (box) box.innerHTML = '';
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
      const before = document.querySelectorAll('#iws-rule-list .iws-rule').length;
      document.getElementById('iws-graph-preview-add').click();
      await new Promise((res) => {
        const tick = () => {
          if (document.querySelectorAll('#iws-rule-list .iws-rule').length > before) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    })()`);
  }
  await page.eval(`document.getElementById('iws-commit').click()`);
  await page.waitFor(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) > 0`, { timeoutMs: 120000 });
  await sleep(1500);

  const model = await page.eval(`(() => {
    const g = window.__labProject.project.graphs[window.__labProject.project.currentGraphId];
    const traces = g.traces || [];
    let points = 0, plainArrays = 0;
    traces.forEach((t) => {
      points += (t.freqs || []).length;
      if (Object.prototype.toString.call(t.freqs) === '[object Array]' ||
          Object.prototype.toString.call(t.amps) === '[object Array]') plainArrays++;
    });
    return { graphId: window.__labProject.project.currentGraphId, name: g.name,
      traces: traces.length, points, plainArrays,
      bytesAtFloat64: points * 16 };
  })()`);
  out.results.model = model;
  console.log(`  model: ${model.traces} traces, ${model.points} points each side ` +
    `(${(model.bytesAtFloat64 / 1048576).toFixed(1)} MiB as Float64Array), ` +
    `plain JS arrays for ${model.plainArrays}/${model.traces} traces`);

  // ---- Enable Memory Saver and create + visit a second view ----
  await page.eval(`(() => {
    const box = document.getElementById('memory-saver-toggle');
    if (!box.checked) box.click();
    return box.checked;
  })()`);
  await page.eval(`document.querySelector('button.graph-tab-add[title="New view"]').click()`);
  await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === 2`, { timeoutMs: 30000 });
  const firstId = model.graphId;
  await page.eval(`(() => {
    const tabs = document.querySelectorAll('#graph-tab-bar .graph-tab');
    tabs[1].click();
    window.__cold.capture = true;
    return true;
  })()`);
  await page.waitFor(`window.__labProject.project.currentGraphId !== ${JSON.stringify(firstId)}`, { timeoutMs: 30000 });
  await sleep(500);
  // Confirm the worker really let go of the first view's traces (Memory Saver path).
  const store = await page.eval(`window.__workerStoreStats()`);
  out.results.afterLeaveStore = store;

  // ---- Cold view: switch back to the first view and measure the handoff, ROUNDS times ----
  const coldRounds = [];
  for (let round = 0; round < ROUNDS; round++) {
    if (round > 0) {
      // Switch away again: Memory Saver drops the just-visited view's worker copies.
      await page.eval(`document.querySelectorAll('#graph-tab-bar .graph-tab')[1].click()`);
      await page.waitFor(`window.__labProject.project.currentGraphId !== ${JSON.stringify(firstId)}`,
        { timeoutMs: 30000 });
      await sleep(400);
    }
    await page.eval(`window.__cold.posts.length = 0; window.__cold.msgs.length = 0;
      window.__cold.longTasks.length = 0; window.__cold.clickAt = performance.now(); true`);
    await page.eval(`(async () => {
      document.querySelectorAll('#graph-tab-bar .graph-tab')[0].click();
      await new Promise((res) => {
        const tick = () => {
          const m = window.__cold.msgs;
          const need = m.find((x) => x.type === 'TRACE_DATA_NEEDED');
          if (need && m.some((x) => x.type === 'RENDER_DATA' && x.t > need.t)) return res();
          if (performance.now() - window.__cold.clickAt > 30000) return res();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);
    const cold = await page.eval(`(() => {
      const C = window.__cold;
      const need = C.msgs.find((x) => x.type === 'TRACE_DATA_NEEDED');
      if (!need) return { error: 'no TRACE_DATA_NEEDED' };
      const adds = C.posts.filter((p) => p.type === 'ADD_TRACE' && p.t >= need.t - 1)
        .sort((a, b) => a.t - b.t);
      const data = C.msgs.filter((x) => x.type === 'RENDER_DATA' && x.t > need.t)
        .sort((a, b) => a.t - b.t)[0];
      const addTraces = C.posts.filter((p) => p.type === 'ADD_TRACES').sort((a, b) => a.t - b.t)
        .filter((p) => p.t <= need.t).pop();
      const segs = [];
      let prev = need.t;
      adds.forEach((a) => { segs.push(a.t - prev); prev = a.t; });
      return {
        clickToNeededMs: need.t - C.clickAt,
        neededIds: need.ids,
        neededToFirstAddMs: segs.length ? segs[0] : null,
        addCount: adds.length,
        totalBytes: adds.reduce((n, a) => n + a.bytes, 0),
        mainConversionMs: segs.reduce((a, b) => a + b, 0),
        conversionSegments: segs,
        neededToDataReplyMs: data ? data.t - need.t : null,
        neededToPaintedMs: data ? performance.now() - need.t : null,
        clickToPaintedMs: performance.now() - C.clickAt,
        addTracesPost: addTraces || null,
        longTasks: C.longTasks.map((e) => +e.ms.toFixed(1)),
        dataFrames: data ? data.frames : null,
      };
    })()`);
    if (round === 0) {
      out.results.cold = { ...cold, conversionSegments: undefined };
      out.results.conversion = stats(cold.conversionSegments || []);
      out.results.coldLongTasks = stats(cold.longTasks || []);
    }
    coldRounds.push({ conversionMs: cold.mainConversionMs, toDataMs: cold.neededToDataReplyMs,
      toPaintedMs: cold.neededToPaintedMs, bytes: cold.totalBytes, adds: cold.addCount });
  }
  out.results.coldRounds = coldRounds;
  const med = (key) => stats(coldRounds.map((r) => r[key]).filter((v) => typeof v === 'number')).p50;

  // ---- Per-trace price: re-send each trace alone and time the worker's reply ----
  const perTrace = await page.eval(`(async () => {
    const g = window.__labProject.project.graphs[window.__labProject.project.currentGraphId];
    const traces = (g.traces || []).filter((t) => t.freqs && t.freqs.length > 0);
    const ping = async () => { const t0 = performance.now(); await window.__workerStoreStats(); return performance.now() - t0; };
    const baselines = [];
    for (let i = 0; i < 7; i++) baselines.push(await ping());
    baselines.sort((a, b) => a - b);
    const baseline = baselines[Math.floor(baselines.length / 2)];
    const rows = [];
    for (const t of traces) {
      const reps = [];
      for (let r = 0; r < 3; r++) {
        const fBuf = new Float64Array(t.freqs).buffer;
        const aBuf = new Float64Array(t.amps).buffer;
        const t0 = performance.now();
        getWorker().postMessage({ type: 'ADD_TRACE', payload: { id: t.id, freqs: fBuf, amps: aBuf } }, [fBuf, aBuf]);
        await window.__workerStoreStats();
        reps.push(performance.now() - t0);
      }
      reps.sort((a, b) => a - b);
      // Main-thread conversion cost of the same trace, measured in isolation.
      const conv = [];
      for (let r = 0; r < 3; r++) {
        const c0 = performance.now();
        const f = new Float64Array(t.freqs);
        const a = new Float64Array(t.amps);
        conv.push(performance.now() - c0);
        if (f.length < 0 || a.length < 0) break;
      }
      conv.sort((a, b) => a - b);
      rows.push({ id: t.id, points: t.freqs.length, workerMs: reps[1], conversionMs: conv[1] });
    }
    return { baselineMs: baseline, rows };
  })()`);
  out.results.baselineMs = +perTrace.baselineMs.toFixed(2);
  out.results.workerPerTrace = stats(perTrace.rows.map((r) => r.workerMs));
  out.results.conversionPerTrace = stats(perTrace.rows.map((r) => r.conversionMs));
  out.results.workerNetMs = +(perTrace.rows.reduce((n, r) => n + Math.max(0, r.workerMs - perTrace.baselineMs), 0)).toFixed(1);
  out.results.workerNetStats = stats(perTrace.rows.map((r) => Math.max(0, r.workerMs - perTrace.baselineMs)));
  out.results.slowest = perTrace.rows.slice().sort((a, b) => b.workerMs - a.workerMs).slice(0, 5)
    .map((r) => ({ id: r.id, points: r.points, workerMs: +r.workerMs.toFixed(2), conversionMs: +r.conversionMs.toFixed(2) }));

  console.log(`  handoff (${coldRounds.length} cold rounds, median): ` +
    `${out.results.model.traces} traces converted in ${med('conversionMs')} ms; ` +
    `needed → first rendered data ${med('toDataMs')} ms; ` +
    `painted ${med('toPaintedMs')} ms after needed`);
  console.log(`  main-thread conversion per trace: mean ${out.results.conversionPerTrace.mean} ms, ` +
    `p50 ${out.results.conversionPerTrace.p50}, p90 ${out.results.conversionPerTrace.p90}, max ${out.results.conversionPerTrace.max}`);
  console.log(`  worker per-trace ADD_TRACE (ping ${out.results.baselineMs} ms subtracted): ` +
    `net total ${out.results.workerNetMs} ms, mean ${out.results.workerNetStats.mean} ms, ` +
    `p50 ${out.results.workerNetStats.p50}, p90 ${out.results.workerNetStats.p90}, max ${out.results.workerNetStats.max}`);
  console.log(`  isolated conversion: mean ${out.results.conversionPerTrace.mean} ms, total ` +
    `${out.results.conversionPerTrace.sum} ms`);
  console.log(`COLD_VIEW_JSON ${JSON.stringify(out)}`);
} catch (err) {
  console.log(`cold-view failed: ${err && err.message}`);
  console.log(`COLD_VIEW_JSON ${JSON.stringify({ ...out, error: String(err && err.message) })}`);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
