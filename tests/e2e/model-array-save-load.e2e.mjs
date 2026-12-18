// Browser save/load round trip for the typed-array model (item 080).
//
// The model keeps trace samples in Float64Array so a cold view can transfer buffers
// without per-element conversion. Saved projects, snapshots and exports must still be
// JSON with plain number arrays ({"0":…} would break every older reader), and loading
// must turn them back into Float64Array. The Float64Array.prototype.toJSON hook in
// app/src/core/model-array.ts is what bridges the two, and it runs at module load.
//
// This test drives the real UI against the built graph_viewer.html in Chromium:
//   1. build a two-view project whose traces are Float64Array (the model shape),
//   2. click Save, read back the stored blob from IndexedDB and inspect the JSON,
//   3. reload the page so the app cold-loads the project from storage,
//   4. assert the model arrays are Float64Array again and the chart draws them.
//
//   CHROME_PATH=<chromium> node tests/e2e/model-array-save-load.e2e.mjs
// Env: PORT (8830) · CDP_PORT (9430) · CHROME_PATH · HEADFUL=1
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createTcpServer } from 'node:net';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CDP_PORT = Number(process.env.CDP_PORT || 9430);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const POINTS = 401;
const NAME = 'Typed round trip';
const freqsExpected = [];
const ampsExpected = [];
const ampsExpectedMirror = [];
for (let i = 0; i < POINTS; i++) {
  freqsExpected.push(30 * Math.pow(1000 / 30, i / (POINTS - 1)));
  ampsExpected.push(28 + 6 * Math.sin(i / 17));
  ampsExpectedMirror.push(28 - 6 * Math.sin(i / 17));
}

function near(a, b) {
  return Math.abs(a - b) < 1e-9;
}

function sameArray(got, want) {
  return Array.isArray(got) || ArrayBuffer.isView(got)
    ? got.length === want.length && want.every((v, i) => near(got[i], v))
    : false;
}

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

async function freePort() {
  return await new Promise((ok, fail) => {
    const s = createTcpServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); });
  });
}

const HTTP_PORT = Number(process.env.PORT || await freePort());
const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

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

let browser;
try {
  browser = await launch({ port: CDP_PORT, headless: !process.env.HEADFUL });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1400, height: 900, deviceScaleFactor: 1, mobile: false,
  });

  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1500 });

  // Build a realistic saved project with two views, both holding Float64Array samples.
  await page.eval(`(() => {
    const POINTS = ${POINTS};
    function samples(scale) {
      const freqs = new Float64Array(POINTS), amps = new Float64Array(POINTS);
      for (let i = 0; i < POINTS; i++) {
        freqs[i] = 30 * Math.pow(1000 / 30, i / (POINTS - 1));
        amps[i] = 28 + scale * 6 * Math.sin(i / 17);
      }
      return { freqs, amps };
    }
    function makeGraph(id, name, testId, scale) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false, ...samples(scale) }];
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: ${JSON.stringify(NAME)}, currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Without Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'With Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    makeGraph('g1', 'Graph 1', t1.id, 1);
    makeGraph('g2', 'Graph 2', t2.id, -1);
    LDV.addRun(p, t1.id, { views: { horizontal: 'g1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-28T09:00:00.000Z' });
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    return true;
  })()`);
  await page.waitFor(`emcChart && emcChart.data && emcChart.data.datasets.length >= 1`, { timeoutMs: 8000 });

  const before = await page.eval(`(() => {
    const g = projectState.project.graphs.g1;
    const t = g.traces[0];
    return {
      freqsTyped: t.freqs instanceof Float64Array,
      ampsTyped: t.amps instanceof Float64Array,
      g2FreqsTyped: projectState.project.graphs.g2.traces[0].freqs instanceof Float64Array,
      len: t.freqs.length,
    };
  })()`);
  check('model samples are Float64Array before saving',
    before.freqsTyped && before.ampsTyped && before.g2FreqsTyped && before.len === POINTS, JSON.stringify(before));

  // Save through the real button. The project already has a name, so no prompt.
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor(`document.getElementById('project-status').classList.contains('saved')`, { timeoutMs: 10000 });
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 5000 });
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  check('the project saved to a local slot', !!projectId, String(projectId));

  const blob = await page.eval(`(async () => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(projectId)}) || { id: ${JSON.stringify(projectId)} };
    return await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
  })()`);
  check('stored blob is valid JSON text', typeof blob === 'string' && blob.length > 0, blob ? `${blob.length} chars` : String(blob));

  let data = null;
  try { data = JSON.parse(blob); } catch { /* recorded below */ }
  check('stored blob parses as a project snapshot',
    !!data && data.type === 'project' && !!data.project && !!data.project.graphs,
    data ? data.type : 'parse failed');

  if (data) {
    for (const id of ['g1', 'g2']) {
      const t = data.project.graphs[id].traces[0];
      const text = JSON.stringify(t);
      check(`${id} freq/amp samples are plain JSON arrays, not {"0":…} objects`,
        Array.isArray(t.freqs) && Array.isArray(t.amps)
          && text.includes('"freqs":[') && !text.includes('"freqs":{"')
          && text.includes('"amps":[') && !text.includes('"amps":{"'),
        `freqs=${Array.isArray(t.freqs) ? 'array' : typeof t.freqs}, amps=${Array.isArray(t.amps) ? 'array' : typeof t.amps}`);
      check(`${id} saved sample values round-trip exactly`,
        sameArray(t.freqs, freqsExpected)
          && sameArray(t.amps, id === 'g2' ? ampsExpectedMirror : ampsExpected),
        `len=${t.freqs && t.freqs.length}`);
    }
  }

  // Reload: the app reopens the last local project from IndexedDB through the JSON path.
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.waitFor(`typeof projectState !== 'undefined' && projectState.project && projectState.project.name === ${JSON.stringify(NAME)}`, { timeoutMs: 15000 });
  await page.waitFor(`typeof emcChart !== 'undefined' && emcChart && emcChart.data && emcChart.data.datasets.length >= 1`, { timeoutMs: 12000 });
  await sleep(250);

  const after = await page.eval(`(() => {
    function view(id) {
      const t = projectState.project.graphs[id].traces[0];
      return {
        freqsTyped: t.freqs instanceof Float64Array,
        ampsTyped: t.amps instanceof Float64Array,
        freqs: Array.from(t.freqs),
        amps: Array.from(t.amps),
        reserialized: JSON.stringify(t.freqs).slice(0, 32),
        reserializedIsArray: JSON.stringify(t.freqs).startsWith('['),
      };
    }
    const chart = emcChart.data.datasets.map(d => ({
      label: d.label,
      type: d.type,
      points: Array.isArray(d.data) ? d.data.length : 0,
    }));
    return { name: projectState.project.name, g1: view('g1'), g2: view('g2'), chart };
  })()`);

  check('reloading restores the project from the saved snapshot', after.name === NAME, after.name);
  check('reloaded samples are Float64Array again',
    after.g1.freqsTyped && after.g1.ampsTyped && after.g2.freqsTyped && after.g2.ampsTyped,
    JSON.stringify({ g1: [after.g1.freqsTyped, after.g1.ampsTyped], g2: [after.g2.freqsTyped, after.g2.ampsTyped] }));
  check('reloaded sample values survive the save/load round trip',
    sameArray(after.g1.freqs, freqsExpected)
      && sameArray(after.g1.amps, ampsExpected)
      && sameArray(after.g2.freqs, freqsExpected)
      && sameArray(after.g2.amps, ampsExpectedMirror),
    `g1=${after.g1.freqs.length}, g2=${after.g2.freqs.length}`);
  check('the reloaded model still serializes as a plain JSON array',
    after.g1.reserializedIsArray && after.g2.reserializedIsArray,
    after.g1.reserialized);
  check('the chart draws the reloaded trace data',
    after.chart.some(d => d.points > 0),
    JSON.stringify(after.chart));

  // Saving again after reload must still write plain arrays (the hook is re-installed at
  // module load in the fresh page context).
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor(`document.getElementById('project-status').classList.contains('saved')`, { timeoutMs: 10000 });
  await sleep(250);
  const blob2 = await page.eval(`(async () => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(projectId)}) || { id: ${JSON.stringify(projectId)} };
    return await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
  })()`);
  let data2 = null;
  try { data2 = JSON.parse(blob2); } catch { /* recorded below */ }
  check('saving again after reload keeps plain JSON arrays',
    !!data2 && Array.isArray(data2.project.graphs.g1.traces[0].freqs)
      && sameArray(data2.project.graphs.g1.traces[0].freqs, freqsExpected),
    data2 ? `freqs is ${Array.isArray(data2.project.graphs.g1.traces[0].freqs) ? 'array' : typeof data2.project.graphs.g1.traces[0].freqs}` : 'parse failed');

  if (page.errors.length) {
    console.log(`page errors: ${page.errors.slice(0, 3).join(' | ')}`);
  }
  console.log(failures ? `FAILED (${failures})` : 'ALL CHECKS PASSED');
  process.exitCode = failures ? 1 : 0;
} finally {
  if (browser) await browser.close();
  await new Promise((res) => server.close(res));
}
