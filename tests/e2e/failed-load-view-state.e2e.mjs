// End-to-end check that a failed local or cloud project load leaves the open project
// (and its browser-local view-state identity) intact, and that a corrupt saved copy is
// reported as damaged rather than as missing.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/failed-load-view-state.e2e.mjs
//   PORT=8840 CDP_PORT=9440 node tests/e2e/failed-load-view-state.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8840);
const CDP_PORT = Number(process.env.CDP_PORT || 9440);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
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
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1400, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1500 });

  // Build a two-view project and save it locally.
  await page.eval(`(() => {
    function makeGraph(id, name) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.viewKind = 'horizontal';
      const freqs = [], amps = [];
      for (let i = 0; i <= 200; i++) {
        freqs.push(30 * Math.pow(1000 / 30, i / 200));
        amps.push(28 + 6 * Math.sin(i / 13));
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Load guard', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    makeGraph('g1', 'Graph 1');
    makeGraph('g2', 'Graph 2');
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    return true;
  })()`);
  await page.waitFor(`emcChart && emcChart.data && emcChart.data.datasets.length >= 1`, { timeoutMs: 8000 });
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 10000 });
  await page.waitFor(`!!localStorage.getItem('labviewer:viewState:local:' + localStorage.getItem('labviewer:currentProjectId'))`, { timeoutMs: 5000 });
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  check('project saved to a local slot', !!projectId, String(projectId));

  const storedGraph = () => page.eval(
    `(() => { const s = JSON.parse(localStorage.getItem('labviewer:viewState:local:' + ${JSON.stringify(projectId)}) || 'null'); return s && s.currentGraphId; })()`,
  );
  async function expectViewStatePersists(graphId, label) {
    await page.eval(`switchToGraph(${JSON.stringify(graphId)}); true`);
    let stored = null;
    for (let i = 0; i < 25; i++) {
      await sleep(40);
      stored = await storedGraph();
      if (stored === graphId) break;
    }
    check(label, stored === graphId, `wanted ${graphId}, stored ${stored}`);
  }

  // Baseline: view changes persist for the open project.
  await expectViewStatePersists('g2', 'baseline: switching views persists view state');
  await expectViewStatePersists('g1', 'baseline: switching back persists view state');

  // A corrupt legacy chunked copy: meta points at a compressed chunk containing bad gzip.
  await page.eval(`(() => {
    localStorage.setItem('labviewer:proj:bad-corrupt:meta', JSON.stringify({ count: 1, size: 4, version: 1, compressed: true }));
    localStorage.setItem('labviewer:proj:bad-corrupt:v1:0', 'AAAA');
    // A raw JSON payload that parses as text but is not a project.
    localStorage.setItem('labviewer:proj:bad-shape:meta', JSON.stringify({ count: 1, size: 7, version: 1, compressed: false }));
    localStorage.setItem('labviewer:proj:bad-shape:v1:0', '{broken');
    return true;
  })()`);

  const corruptMsg = await page.eval(`loadProjectFromLocal('bad-corrupt').then(() => 'LOADED', e => e.message)`);
  check('corrupt local blob reports damaged, not missing',
    /damaged/.test(corruptMsg) && !/not found/i.test(corruptMsg), corruptMsg);
  await expectViewStatePersists('g2', 'view state still persists after a corrupt local load is rejected');

  const missingMsg = await page.eval(`loadProjectFromLocal('bad-missing').then(() => 'LOADED', e => e.message)`);
  check('missing local blob still reports not found', /not found/i.test(missingMsg), missingMsg);

  const badJsonMsg = await page.eval(`loadProjectFromLocal('bad-shape').then(() => 'LOADED', e => e.message)`);
  check('unparseable local blob reports damaged, not missing',
    /damaged/.test(badJsonMsg) && !/not found/i.test(badJsonMsg), badJsonMsg);
  await expectViewStatePersists('g1', 'view state still persists after a malformed local load is rejected');

  // Cloud: corrupt gzip body -> damaged; valid gzip but invalid project -> validation error.
  const cloudCorruptMsg = await page.eval(`(() => {
    window.__origFetch = window.__origFetch || window.fetch;
    window.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    return cloudOpenProject('cloud-bad', 'Cloud bad', null).then(() => 'LOADED', e => e.message);
  })()`);
  check('corrupt cloud blob reports damaged/incomplete', /damaged or incomplete/.test(cloudCorruptMsg), cloudCorruptMsg);
  await page.eval(`window.fetch = window.__origFetch; true`);
  await expectViewStatePersists('g2', 'view state still persists after a corrupt cloud load is rejected');

  const cloudInvalidMsg = await page.eval(`(() => {
    window.fetch = async () => {
      const gz = await LDV.gzipCompressToBytes(JSON.stringify({ type: 'project', version: 1, project: { graphs: {} } }));
      return new Response(gz, { status: 200 });
    };
    return cloudOpenProject('cloud-invalid', 'Cloud invalid', null).then(() => 'LOADED', e => e.message);
  })()`);
  check('cloud payload with no views is rejected with the validation message',
    /no views/i.test(cloudInvalidMsg), cloudInvalidMsg);
  await page.eval(`window.fetch = window.__origFetch; true`);
  await expectViewStatePersists('g1', 'view state still persists after an invalid cloud load is rejected');

  const stillOpen = await page.eval(`({
    name: projectState.project.name,
    graph: projectState.project.currentGraphId,
    graphs: Object.keys(projectState.project.graphs).length,
    dirty: typeof projectDirty === 'boolean' ? projectDirty : null,
  })`);
  check('the open project stayed intact through every failed load',
    stillOpen.name === 'Load guard' && stillOpen.graph === 'g1' && stillOpen.graphs === 2,
    JSON.stringify(stillOpen));

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
} catch (err) {
  console.error('ERR', err && err.stack || err);
  failures++;
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
