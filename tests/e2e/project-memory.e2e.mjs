// How much heap a big multi-view project costs, in the page and in the trace worker.
//
// A project keeps its raw sample arrays (freqs/amps) twice: once in the project model on
// the page and once in the trace worker, which is the only thing that actually draws them.
// This harness measures both heaps at each step of a session:
//
//   load      — import a synthetic big .lvproj through the real project importer
//   visit N   — click every view tab in turn (the worker store survives the switch)
//   saver     — same walk with 🧠 Memory Saver enabled
//
// Numbers come from the browser's own heap accounting: Runtime.getHeapUsage for the page
// isolate and, for the blob: worker target, the same call over Target.sendMessageToTarget.
// Nothing is inferred from source.
//
//   node tests/e2e/project-memory.e2e.mjs
//   VIEWS=4 TRACES=10 POINTS=60000 node tests/e2e/project-memory.e2e.mjs
//   MEMSAVE=1 node tests/e2e/project-memory.e2e.mjs     # memory saver on for the walk
//
// Env:
//   VIEWS, TRACES, POINTS   fixture shape (default 4 × 10 × 60000)
//   MEMSAVE=1               tick the Memory Saver checkbox before the walk
//   PAGE=graph_viewer.baseline.html   measure another copy of the page
//   PORT / CDP_PORT / CHROME_PATH
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = process.env.PAGE || 'graph_viewer.html';
const HTTP_PORT = Number(process.env.PORT || 8852);
const CDP_PORT = Number(process.env.CDP_PORT || 9452);
const VIEWS = Number(process.env.VIEWS || 4);
const TRACES = Number(process.env.TRACES || 10);
const POINTS = Number(process.env.POINTS || 60000);
const MEMSAVE = process.env.MEMSAVE === '1';
const MIB = 1048576;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const mb = (n) => (n / MIB).toFixed(1) + ' MiB';

/** A synthetic sweep: 30–1000 MHz, one point per step, a different profile per trace. */
function makeTrace(view, trace) {
  const freqs = new Array(POINTS);
  const amps = new Array(POINTS);
  const lo = Math.log(30), hi = Math.log(1000);
  for (let i = 0; i < POINTS; i++) {
    const f = Math.exp(lo + ((hi - lo) * i) / (POINTS - 1));
    freqs[i] = Math.round(f * 1e4) / 1e4;
    amps[i] = Math.round((38 + 14 * Math.sin(i / 97 + trace) + 4 * Math.sin(i / 11 + view)) * 100) / 100;
  }
  return {
    id: `tr-${view}-${trace}`,
    label: `Trace ${view + 1}.${trace + 1}`,
    borderColor: '#2563eb',
    hidden: false,
    freqs,
    amps,
  };
}

function makeProject() {
  const graphs = {};
  for (let v = 0; v < VIEWS; v++) {
    const id = `view-${v}`;
    graphs[id] = {
      id,
      name: `View ${v + 1}`,
      traces: Array.from({ length: TRACES }, (_, t) => makeTrace(v, t)),
      limits: {},
      markers: [],
      zoomWindows: [],
      doc: {},
      axis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    };
  }
  return {
    type: 'project',
    version: 4,
    createdAt: new Date().toISOString(),
    theme: 'dark',
    project: {
      name: 'Memory fixture',
      currentGraphId: 'view-0',
      graphs,
      euts: {},
      modes: {},
      tests: {},
      runs: {},
      sharedFieldKeys: [],
      sharedDoc: {},
      showManualMarkers: true,
      defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    },
  };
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
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});
const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/${PAGE}`;
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-memory-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/**
 * Trace-worker sessions, learnt by asking the page to auto-attach to the workers it creates
 * (flattened sessions on the same socket). A worker's isolate has its own Runtime domain, so
 * Runtime.getHeapUsage there is the worker's own heap — the arrays it holds for the views.
 */
const workerSessions = [];
async function trackWorkers(page) {
  page.cdp.on('Target.attachedToTarget', (ev) => {
    if (ev.targetInfo && ev.targetInfo.type === 'worker' && !workerSessions.includes(ev.sessionId)) {
      workerSessions.push(ev.sessionId);
    }
  });
  await page.cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
}

async function workerHeap(page) {
  if (workerSessions.length === 0) return null;
  let used = 0;
  let total = 0;
  for (const sessionId of workerSessions) {
    try {
      await page.cdp.sendSession(sessionId, 'HeapProfiler.enable').catch(() => {});
      await page.cdp.sendSession(sessionId, 'HeapProfiler.collectGarbage').catch(() => {});
      const heap = await page.cdp.sendSession(sessionId, 'Runtime.getHeapUsage');
      used += heap.usedSize;
      total += heap.totalSize;
    } catch { /* a worker that went away contributes nothing */ }
  }
  return { usedSize: used, totalSize: total };
}

/** Collect both heaps after a full GC, and the number of trace datasets drawn. */
async function measure(page, steps) {
  await page.eval('requestAnimationFrame(() => new Promise(r => requestAnimationFrame(r)))');
  await page.cdp.send('HeapProfiler.enable');
  await page.cdp.send('HeapProfiler.collectGarbage');
  const pageHeap = await page.cdp.send('Runtime.getHeapUsage');
  const worker = await workerHeap(page);
  const store = await page.eval('window.__workerStoreStats()');
  const shape = JSON.parse(await page.eval(`JSON.stringify({
    tabs: document.querySelectorAll('#graph-tab-bar .graph-tab').length,
    traces: (window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces || []).length,
    view: window.__labProject && window.__labProject.project.currentGraphId
  })`));
  const model = JSON.parse(await page.eval(`JSON.stringify((() => {
    let points = 0;
    let cached = 0;
    const graphs = window.__labProject.project.graphs;
    Object.keys(graphs).forEach((id) => (graphs[id].traces || []).forEach((t) => {
      if (Array.isArray(t.freqs)) points += t.freqs.length;
    }));
    // Memory saver parks inactive views' arrays here instead of on the trace.
    LDV.graphDataCache.forEach((d) => { if (d && Array.isArray(d.freqs)) cached += d.freqs.length; });
    return { points: points, cached: cached };
  })())`));
  const row = {
    step: steps,
    page: pageHeap.usedSize,
    worker: worker ? worker.usedSize : null,
    rss: await rssBytes(),
    modelPoints: model.points,
    cachePoints: model.cached,
    modelBytes: (model.points + model.cached) * 16,
    storeTraces: store ? store.storeTraces : null,
    workerArrayBytes: store ? store.arrayBytes : null,
    workerEnvelopeBytes: store ? store.envelopeBytes : null,
    traces: shape.traces,
    view: shape.view,
  };
  console.log(`MEASURE ${JSON.stringify(row)}`);
  return row;
}

const fixture = join(scratch, 'big.lvproj');
const payload = makeProject();
const jsonBytes = Buffer.from(JSON.stringify(payload));
await writeFile(fixture, gzipSync(jsonBytes));
console.log(`fixture ${VIEWS} views × ${TRACES} traces × ${POINTS} points — json ${mb(jsonBytes.length)}`);

// The worker's sample arrays live in external (ArrayBuffer) memory, so the isolate's own
// heap misses them. A dedicated worker shares its renderer process, so the process tree's
// resident set is the number that sees both copies; the browser is dedicated to this run and
// its profile dir is unique, which is how its processes are picked out of ps.
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-memory-profile-'));
function rssSample() {
  const out = execSync('ps -eo rss,args --no-headers', { maxBuffer: 8 * 1024 * 1024 }).toString();
  let bytes = 0;
  for (const line of out.split('\n')) {
    if (!line.includes(`--user-data-dir=${profileDir}`)) continue;
    bytes += Number(line.trim().split(/\s+/)[0]) * 1024;
  }
  return bytes;
}
/** Three samples, least-contaminated one: the browser's own collector moves the number. */
async function rssBytes() {
  let min = Infinity;
  for (let i = 0; i < 3; i++) {
    const v = rssSample();
    if (v < min) min = v;
    if (i < 2) await sleep(120);
  }
  return min;
}

const browser = await launch({ port: CDP_PORT, profileDir });
const page = await browser.newPage('about:blank');
await trackWorkers(page);
await page.eval('localStorage.clear()').catch(() => {});
await page.cdp.send('Page.navigate', { url: URL_PAGE });
await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
await sleep(500);

const rows = [];
rows.push(await measure(page, 'before-load'));

const t0 = Date.now();
await setFileInput(page, '#project-import-input', [fixture]);
await page.waitFor(`(() => {
  const g = window.__labProject && window.__labProject.project.graphs['view-0'];
  return !!g && g.traces.length === ${TRACES} && document.querySelectorAll('#graph-tab-bar .graph-tab').length === ${VIEWS};
})()`, { timeoutMs: 180000 });
await sleep(800);
rows.push(await measure(page, 'load'));

if (MEMSAVE) {
  await page.eval(`(() => {
    const box = document.getElementById('memory-saver-toggle');
    if (!box) return false;
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(300);
}

for (let v = 0; v < VIEWS; v++) {
  await page.eval(`(() => {
    const tab = document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-${v}"]');
    if (tab) tab.click();
    return true;
  })()`);
  const want = `view-${v}`;
  await page.waitFor(`window.__labProject.project.currentGraphId === '${want}'`, { timeoutMs: 30000 });
  await sleep(600);
  rows.push(await measure(page, `visit-${v + 1}`));
}

// Returning to a view the saver let go must hand its data back. When the saver dropped the
// worker copy, this is the TRACE_DATA_NEEDED round trip from the model into the worker.
await page.eval(`(() => {
  const tab = document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-0"]');
  if (tab) tab.click();
  return true;
})()`);
await page.waitFor(`window.__labProject.project.currentGraphId === 'view-0'`, { timeoutMs: 30000 });
await sleep(600);
rows.push(await measure(page, 'return-0'));
const returned = rows[rows.length - 1];

const last = rows[rows.length - 1];
const beforeLoad = rows[0];
check('project imported with every view', rows[1].step === 'load' && (await page.eval(`document.querySelectorAll('#graph-tab-bar .graph-tab').length`)) === VIEWS);
check('all views visited', rows.some((r) => r.step === `visit-${VIEWS}`));
check('active view holds its traces', last.traces === TRACES && last.view === 'view-0', `${last.traces} traces in ${last.view}`);
const expectedStore = MEMSAVE ? TRACES : VIEWS * TRACES;
check('returning view has its worker data back', returned.storeTraces === expectedStore && returned.workerArrayBytes >= TRACES * POINTS * 16,
  `${returned.storeTraces} stored traces, ${mb(returned.workerArrayBytes || 0)} of arrays`);
if (MEMSAVE) {
  check('saver kept only the active view in the worker', rows[rows.length - 2].storeTraces === TRACES,
    `${rows[rows.length - 2].storeTraces} stored after visiting ${VIEWS} views`);
}
const growth = last.rss - beforeLoad.rss;
console.log(`MEMORY_JSON ${JSON.stringify({ views: VIEWS, traces: TRACES, points: POINTS, memsave: MEMSAVE, baseline: beforeLoad, load: rows[1], last, growth })}`);
console.log(`page heap ${mb(beforeLoad.page)} → ${mb(last.page)}, worker JS heap ${mb(beforeLoad.worker || 0)} → ${mb(last.worker || 0)}, process RSS ${mb(beforeLoad.rss)} → ${mb(last.rss)} (${mb(growth)})`);
console.log(`main-thread raw samples ${mb(last.modelBytes)} (model file ${last.modelPoints}, saver cache ${last.cachePoints}), worker arrays ${mb(last.workerArrayBytes || 0)} + envelopes ${mb(last.workerEnvelopeBytes || 0)} over ${last.storeTraces} stored traces`);
console.log(`raw sample copies in total: main ${mb(last.modelBytes)} + worker ${mb((last.workerArrayBytes || 0) + (last.workerEnvelopeBytes || 0))} = ${mb(last.modelBytes + (last.workerArrayBytes || 0) + (last.workerEnvelopeBytes || 0))}`);

await browser.close();
await rm(scratch, { recursive: true, force: true });
await rm(profileDir, { recursive: true, force: true });
console.log(failures === 0 ? 'PASS' : `FAILURES ${failures}`);
process.exit(failures === 0 ? 0 : 1);
