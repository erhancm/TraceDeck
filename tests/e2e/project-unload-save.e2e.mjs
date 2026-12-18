// Does the unload/tab-hide autosave serialise a project twice?
//
// flushPendingSaveSync() runs on `visibilitychange`/`beforeunload` to refresh the local slot
// of a dirty project. It used to deep-clone the whole project with
// JSON.parse(JSON.stringify(project)) and then JSON.stringify the envelope around the clone —
// three passes over every trace's sample arrays and a second full copy of them held at the
// same time, for a clone that never outlives the next statement. serializeProject() dropped
// the same clone in item 011; this path was left behind.
//
// The harness imports a synthetic multi-view project, saves it to a local slot, adds a
// marker (making it dirty), then dispatches `visibilitychange` with visibilityState hidden
// while counting the JSON.stringify calls over project-sized payloads. One call is the
// envelope; two means the project was cloned first. It also reads the blob back to prove the
// flush still wrote the edit.
//
//   node tests/e2e/project-unload-save.e2e.mjs
//   VIEWS=2 TRACES=4 POINTS=40000 node tests/e2e/project-unload-save.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8854);
const CDP_PORT = Number(process.env.CDP_PORT || 9454);
const VIEWS = Number(process.env.VIEWS || 2);
const TRACES = Number(process.env.TRACES || 4);
const POINTS = Number(process.env.POINTS || 40000);
const MIB = 1048576;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const mb = (n) => (n / MIB).toFixed(1) + ' MiB';

function makeTrace(view, trace) {
  const freqs = new Array(POINTS);
  const amps = new Array(POINTS);
  const lo = Math.log(30), hi = Math.log(1000);
  for (let i = 0; i < POINTS; i++) {
    freqs[i] = Math.exp(lo + (hi - lo) * (i / (POINTS - 1)));
    amps[i] = 20 + 15 * Math.sin((view + 1) * i * 0.001) + trace * 0.5;
  }
  return {
    id: `trace-${view}-${trace}`,
    label: `Trace ${view + 1}-${trace + 1}`,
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
      name: 'Unload flush fixture',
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-flush-save-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-flush-save-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
const payload = makeProject();
const jsonBytes = Buffer.from(JSON.stringify(payload));
await writeFile(fixture, gzipSync(jsonBytes));
console.log(`fixture ${VIEWS} views × ${TRACES} traces × ${POINTS} points — json ${mb(jsonBytes.length)}`);

const browser = await launch({ port: CDP_PORT, profileDir });
try {
  const page = await browser.newPage('about:blank');
  await page.eval('localStorage.clear()').catch(() => {});
  await page.cdp.send('Page.navigate', { url: URL_PAGE });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await sleep(500);

  await setFileInput(page, '#project-import-input', [fixture]);
  await page.waitFor(`(() => {
    const g = window.__labProject && window.__labProject.project.graphs['view-0'];
    return !!g && g.traces.length === ${TRACES}
      && document.querySelectorAll('#graph-tab-bar .graph-tab').length === ${VIEWS};
  })()`, { timeoutMs: 180000 });
  await sleep(600);

  // File it in a local slot so the unload path has somewhere to flush to.
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 30000 });
  await sleep(300);
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  check('project saved to a local slot', !!projectId, projectId);

  await page.eval(`(() => { const c = document.getElementById('chk-auto-save'); c.checked = true; c.dispatchEvent(new Event('change')); return true; })()`);

  // Make a visible edit and leave the project dirty, the state a hidden tab sees.
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 123.45, amp: 67.89 });
    markProjectDirty();
    return projectDirty === true;
  })()`);

  const measured = await page.eval(`(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const realStringify = JSON.stringify;
    const bigCalls = [];
    JSON.stringify = function (value) {
      const out = realStringify.apply(this, arguments);
      if (typeof out === 'string' && out.length > 100000) bigCalls.push(out.length);
      return out;
    };
    const t0 = performance.now();
    document.dispatchEvent(new Event('visibilitychange'));
    const ms = performance.now() - t0;
    JSON.stringify = realStringify;
    return { ms, bigCalls };
  })()`);

  // The blob write is async (IndexedDB); wait for it to land.
  const stored = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    for (let i = 0; i < 120; i++) {
      const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
      const s = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
      if (s) {
        try {
          const d = JSON.parse(s);
          const g = d.project.graphs['view-0'];
          if (g && (g.markers || []).some((m) => m.freq === 123.45)) {
            return { found: true, bytes: s.length, type: d.type, version: d.version,
              traces: Object.keys(d.project.graphs).reduce((n, k) => n + d.project.graphs[k].traces.length, 0) };
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return { found: false };
  })()`);

  const big = measured.bigCalls;
  console.log(`flush synchronous block ${measured.ms.toFixed(1)} ms; project-sized stringify calls: ${big.length} (${big.map((n) => mb(n)).join(', ')})`);
  check('the unload flush serialises a project-sized payload once, not twice',
    big.length === 1, JSON.stringify(big));
  check('the unload flush still wrote the dirty project to its slot',
    stored.found && stored.type === 'project' && stored.version === 1 && stored.traces === VIEWS * TRACES,
    JSON.stringify(stored));
  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('FLUSH_SAVE_JSON ' + JSON.stringify({
    views: VIEWS, traces: TRACES, points: POINTS, flushMs: +measured.ms.toFixed(1),
    bigStringifyCalls: big.length, bigSizes: big, stored,
  }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
