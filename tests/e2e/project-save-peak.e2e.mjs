// Does saving a project hold a second full copy of every trace in the page heap?
//
// serializeProject() builds the snapshot that Save / Save As / cloud save / Export all
// stringify right afterwards. It used to deep-clone the whole project with
// JSON.parse(JSON.stringify(project)) before returning, so the page briefly kept the live
// model and an identical clone alive at the same time — one extra copy of every sample array.
//
// This harness imports a synthetic multi-view project through the real importer, then calls
// serializeProject() and keeps the returned snapshot. After a forced GC, the retained page
// heap minus the pre-save baseline is the extra copy the snapshot adds. A clone shows up as
// roughly the model's raw sample bytes; returning the live project shows ~none.
//
//   node tests/e2e/project-save-peak.e2e.mjs
//   VIEWS=2 TRACES=4 POINTS=40000 node tests/e2e/project-save-peak.e2e.mjs
//
// Env: VIEWS, TRACES, POINTS, PAGE, PORT, CDP_PORT, CHROME_PATH
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = process.env.PAGE || 'graph_viewer.html';
const HTTP_PORT = Number(process.env.PORT || 8853);
const CDP_PORT = Number(process.env.CDP_PORT || 9453);
const VIEWS = Number(process.env.VIEWS || 4);
const TRACES = Number(process.env.TRACES || 10);
const POINTS = Number(process.env.POINTS || 60000);
const MIB = 1048576;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const mb = (n) => (n / MIB).toFixed(1) + ' MiB';
const bytes = (b) => (Math.abs(b) < MIB ? Math.round(b / 1024) + ' KiB' : mb(b));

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
      name: 'Save peak fixture',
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-save-peak-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-save-peak-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

async function heap(page) {
  await page.cdp.send('HeapProfiler.enable');
  await page.cdp.send('HeapProfiler.collectGarbage');
  return page.cdp.send('Runtime.getHeapUsage');
}

const fixture = join(scratch, 'big.lvproj');
const payload = makeProject();
const jsonBytes = Buffer.from(JSON.stringify(payload));
await writeFile(fixture, gzipSync(jsonBytes));
console.log(`fixture ${VIEWS} views × ${TRACES} traces × ${POINTS} points — json ${mb(jsonBytes.length)}`);

const browser = await launch({ port: CDP_PORT, profileDir });
const page = await browser.newPage('about:blank');
await page.eval('localStorage.clear()').catch(() => {});
await page.cdp.send('Page.navigate', { url: URL_PAGE });
await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
await sleep(500);

await setFileInput(page, '#project-import-input', [fixture]);
await page.waitFor(`(() => {
  const g = window.__labProject && window.__labProject.project.graphs['view-0'];
  return !!g && g.traces.length === ${TRACES} && document.querySelectorAll('#graph-tab-bar .graph-tab').length === ${VIEWS};
})()`, { timeoutMs: 180000 });
await sleep(800);

const modelPoints = await page.eval(`(() => {
  let points = 0;
  const graphs = window.__labProject.project.graphs;
  Object.keys(graphs).forEach((id) => (graphs[id].traces || []).forEach((t) => {
    if (Array.isArray(t.freqs)) points += t.freqs.length;
  }));
  LDV.graphDataCache.forEach((d) => { if (d && Array.isArray(d.freqs)) points += d.freqs.length; });
  return points;
})()`);
const modelBytes = modelPoints * 16; // one double per freq + amp

const before = await heap(page);

// Keep the snapshot alive so the heap measurement sees what a save holds at once.
const timing = await page.eval(`(async () => {
  const t0 = performance.now();
  const data = await serializeProject();
  const t1 = performance.now();
  window.__saveSnapshot = data;
  return { serializeMs: t1 - t0 };
})()`);
// Small settle + GC so temporary arrays from the export are not counted.
await sleep(200);
const after = await heap(page);
const retained = after.usedSize - before.usedSize;

const out = JSON.parse(await page.eval(`(() => {
  const data = window.__saveSnapshot;
  const t0 = performance.now();
  const s = JSON.stringify(data);
  const t1 = performance.now();
  return JSON.stringify({
    stringifyMs: t1 - t0,
    jsonBytes: s.length,
    sameProject: data.project === window.__labProject.project,
    tracesInSnapshot: Object.keys(data.project.graphs).reduce((n, id) => n + data.project.graphs[id].traces.length, 0),
  });
})()`));

const ratio = retained / modelBytes;
console.log(`model raw samples ${mb(modelBytes)} (${modelPoints} points)`);
console.log(`page heap ${mb(before.usedSize)} → ${mb(after.usedSize)}, retained ${bytes(retained)} (${(ratio * 100).toFixed(0)}% of model samples)`);
console.log(`serialize ${timing.serializeMs.toFixed(0)} ms, stringify ${out.stringifyMs.toFixed(0)} ms, json ${mb(out.jsonBytes)}`);

check('project imported with every view', out.tracesInSnapshot === VIEWS * TRACES, `${out.tracesInSnapshot} traces`);
check('snapshot keeps the live project, not a clone', out.sameProject === true);
check('saving adds no full second copy of the samples', ratio < 0.35, `${bytes(retained)} retained vs ${mb(modelBytes)} model`);
console.log(`SAVE_PEAK_JSON ${JSON.stringify({ views: VIEWS, traces: TRACES, points: POINTS, modelBytes, retained, ratio, serializeMs: timing.serializeMs, stringifyMs: out.stringifyMs, jsonBytes: out.jsonBytes, sameProject: out.sameProject })}`);

await browser.close();
await rm(scratch, { recursive: true, force: true });
await rm(profileDir, { recursive: true, force: true });
console.log(failures === 0 ? 'PASS' : `FAILURES ${failures}`);
process.exit(failures === 0 ? 0 : 1);
