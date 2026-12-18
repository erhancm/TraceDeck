// End-to-end checks for two export edge cases.
//
// 1. The interactive HTML export's limit-line picker can be confirmed with nothing selected.
//    The file must still be valid: it opens read-only with no limit lines in the model or the
//    editor, and the printed report still opens. The picker has to say so before the click,
//    so an empty selection is not mistaken for "all lines" or silently exported by accident.
// 2. A large .lvproj export must download intact and stay intact through a re-import. The
//    object URL is released after the browser has had time to read a large blob, and the
//    status reports the exported size instead of resetting to "saved" immediately.
//
//   node tests/e2e/export-edge-cases.e2e.mjs
//
// Env: PORT, CDP_PORT, CHROME_PATH
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8861);
const CDP_PORT = Number(process.env.CDP_PORT || 9461);
const APP = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;
const BIG = { views: 4, traces: 6, points: 30000 };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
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
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

function makeSmallProject() {
  const graphs = {};
  for (let v = 0; v < 2; v++) {
    const id = 'view-' + v;
    graphs[id] = {
      id, name: 'View ' + (v + 1),
      traces: [{ id: 't' + v, label: 'Trace', borderColor: '#2563eb', hidden: false,
        freqs: [30, 100, 1000], amps: [40, 50, 45] }],
      limits: {
        'limit-a': { label: 'Line A', color: '#ef4444', thickness: 2, dashType: 'dashed', defaultChecked: true,
          data: [{ x: 30, y: 55 }, { x: 1000, y: 60 }] },
        'limit-b': { label: 'Line B', color: '#22c55e', thickness: 2, dashType: 'dashed', defaultChecked: false,
          data: [{ x: 30, y: 70 }, { x: 1000, y: 75 }] },
      },
      limitCheckedStates: { 'limit-a': true, 'limit-b': false },
      markers: [], zoomWindows: [], doc: {}, axis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 90 },
    };
  }
  return {
    type: 'project', version: 4, createdAt: new Date().toISOString(), theme: 'dark',
    project: { name: 'Empty Limit Project', currentGraphId: 'view-0', graphs,
      euts: {}, modes: {}, tests: {}, runs: {}, sharedFieldKeys: [], sharedDoc: {},
      showManualMarkers: true, defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 90 } },
  };
}

function makeBigProject() {
  const graphs = {};
  const freqs = new Array(BIG.points);
  const lo = Math.log(30), hi = Math.log(1000);
  for (let i = 0; i < BIG.points; i++) freqs[i] = Math.round(Math.exp(lo + ((hi - lo) * i) / (BIG.points - 1)) * 1e4) / 1e4;
  for (let v = 0; v < BIG.views; v++) {
    const id = 'view-' + v;
    const traces = [];
    for (let t = 0; t < BIG.traces; t++) {
      const amps = new Array(BIG.points);
      for (let i = 0; i < BIG.points; i++) amps[i] = Math.round((38 + 14 * Math.sin(i / 97 + t) + 4 * Math.sin(i / 11 + v)) * 100) / 100;
      traces.push({ id: `tr-${v}-${t}`, label: `Trace ${v + 1}.${t + 1}`, borderColor: '#2563eb', hidden: false,
        freqs: freqs.slice(), amps });
    }
    graphs[id] = { id, name: 'View ' + (v + 1), traces, limits: {}, markers: [], zoomWindows: [], doc: {},
      axis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 } };
  }
  return {
    type: 'project', version: 4, createdAt: new Date().toISOString(), theme: 'dark',
    project: { name: 'Big Export', currentGraphId: 'view-0', graphs,
      euts: {}, modes: {}, tests: {}, runs: {}, sharedFieldKeys: [], sharedDoc: {},
      showManualMarkers: true, defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 } },
  };
}

function waitForDownload(dir, { timeoutMs = 120000 } = {}) {
  return new Promise(async (resolve) => {
    const start = Date.now();
    for (;;) {
      const names = readdirSync(dir).filter((n) => !n.endsWith('.crdownload'));
      if (names.length) return resolve(join(dir, names[0]));
      if (Date.now() - start > timeoutMs) return resolve(null);
      await sleep(200);
    }
  });
}

const server = await startServer();
const scratch = mkdtempSync(join(tmpdir(), 'tracedeck-export-edge-'));
const htmlDownloads = mkdtempSync(join(tmpdir(), 'tracedeck-export-edge-html-'));
const projectDownloads = mkdtempSync(join(tmpdir(), 'tracedeck-export-edge-lvproj-'));
const browser = await launch({ port: CDP_PORT });

try {
  // ---------- 1. HTML export with no limit lines selected ----------
  const small = join(scratch, 'empty.lvproj');
  const smallProject = makeSmallProject();
  writeFileSync(small, gzipSync(Buffer.from(JSON.stringify(smallProject))));

  const page = await browser.newPage('about:blank');
  await page.goto(APP, { waitMs: 1200 });
  await page.eval('localStorage.clear()');
  await page.goto(APP, { waitMs: 1200 });
  await page.waitFor("!!document.getElementById('project-import-input')", { timeoutMs: 20000 });
  await setFileInput(page, '#project-import-input', [small]);
  await page.waitFor("window.__labProject && window.__labProject.project.name === 'Empty Limit Project'", { timeoutMs: 30000 });
  await sleep(400);

  await page.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: htmlDownloads });
  await page.eval("document.getElementById('btn-project-export-html').click()");
  await page.waitFor("document.getElementById('export-modal-overlay').classList.contains('active')", { timeoutMs: 10000 });
  const initial = await page.eval(`(() => {
    const w = document.getElementById('export-limit-warning');
    return {
      count: document.getElementById('export-limit-count').textContent,
      warningHidden: !w || w.hidden,
      confirm: document.getElementById('btn-export-confirm').textContent,
    };
  })()`);
  check('with every line selected the picker stays quiet and says Export',
    initial.count === '2 of 2 lines · 4 of 4 view lines' && initial.warningHidden && initial.confirm === 'Export',
    JSON.stringify(initial));

  const cleared = await page.eval(`(() => {
    document.querySelector('[data-export-limits="none"]').click();
    const w = document.getElementById('export-limit-warning');
    return {
      count: document.getElementById('export-limit-count').textContent,
      warningHidden: !w || w.hidden,
      warning: w ? w.textContent : '',
      confirm: document.getElementById('btn-export-confirm').textContent,
    };
  })()`);
  check('clearing every line warns that the export will carry no limits',
    cleared.count === '0 of 2 lines · 0 of 4 view lines'
      && !cleared.warningHidden && /empty limit list and no exceedance checks/.test(cleared.warning)
      && cleared.confirm === 'Export without limits',
    JSON.stringify(cleared));

  await page.eval("document.getElementById('btn-export-confirm').click()");
  const htmlFile = await waitForDownload(htmlDownloads);
  check('the empty-selection export still downloads one named HTML file',
    !!htmlFile && htmlFile.endsWith('Empty Limit Project.html'),
    htmlFile ? `${htmlFile.split('/').pop()} (${(statSync(htmlFile).size / 1024).toFixed(0)} KiB)` : 'no file');
  if (!htmlFile) throw new Error('the empty-selection export never downloaded');

  await page.waitFor("!document.getElementById('btn-project-export-html').disabled", { timeoutMs: 15000 });
  const html = await readFile(htmlFile, 'utf8');
  const embedded = html.match(/window\.__TD_HTML_EXPORT__ = \{ snapshot: "([^"]+)"/);
  const snapshot = embedded ? JSON.parse(gunzipSync(Buffer.from(embedded[1], 'base64')).toString()) : null;
  const toLimitCounts = (snap) => Object.entries(snap.project.graphs).map(([, g]) => Object.keys(g.limits || {}).length);
  check('the exported snapshot carries no limit lines anywhere',
    !!snapshot && toLimitCounts(snapshot).every((n) => n === 0) && Array.isArray(snapshot.limits) && snapshot.limits.length === 0,
    JSON.stringify({ graphLimits: snapshot ? toLimitCounts(snapshot) : null, flat: snapshot && snapshot.limits.length }));
  const stillHas = await page.eval(`(() => {
    const p = window.__labProject.project;
    return Object.keys(p.graphs).every(id => Object.keys(p.graphs[id].limits || {}).length === 2);
  })()`);
  check('deselecting every line did not touch the open project', stillHas, JSON.stringify({ stillHas }));

  const exported = await browser.newPage('about:blank');
  await exported.goto(pathToFileURL(htmlFile).href, { waitMs: 1800 });
  await exported.waitFor("!!window.Chart && !!Chart.getChart(document.getElementById('emcChart'))", { timeoutMs: 20000 });
  await sleep(400);
  const opened = await exported.eval(`(() => ({
    viewOnly: document.body.classList.contains('view-only'),
    limitRows: document.querySelectorAll('.limit-edit-row').length,
    graphLimits: Object.keys(window.__labProject.currentGraph.limits || {}).length,
    datasets: Chart.getChart(document.getElementById('emcChart')).data.datasets.map(d => d.label),
  }))()`);
  check('the empty-limit export opens read-only with an empty limit editor',
    opened.viewOnly && opened.limitRows === 0 && opened.graphLimits === 0, JSON.stringify(opened));
  const report = await exported.eval(`(async () => {
    window.__reportWin = null;
    const orig = window.open;
    window.open = function () { const w = orig.apply(this, arguments); window.__reportWin = w; return w; };
    document.getElementById('btn-print-current').click();
    await new Promise(r => setTimeout(r, 2500));
    const w = window.__reportWin;
    if (!w) return { opened: false };
    const d = w.document;
    const canvases = Array.from(d.querySelectorAll('canvas'));
    return { opened: true, ready: d.readyState, chartJs: typeof w.Chart, pages: d.querySelectorAll('.a4-page').length,
      drawn: canvases.filter(c => !!w.Chart.getChart(c)).length, error: (d.querySelector('.report-error') || {}).textContent || '' };
  })()`);
  check('Print Current still builds a report for the empty-limit export',
    report.opened && report.ready === 'complete' && report.pages >= 1 && report.drawn >= 1 && !report.error,
    JSON.stringify(report));

  // ---------- 2. A large .lvproj export stays intact ----------
  const big = join(scratch, 'big.lvproj');
  const bigProject = makeBigProject();
  const bigJson = Buffer.from(JSON.stringify(bigProject));
  const bigGz = gzipSync(bigJson);
  writeFileSync(big, bigGz);
  console.log(`big fixture: ${BIG.views} views × ${BIG.traces} traces × ${BIG.points} points — ` +
    `${(bigJson.length / 1048576).toFixed(1)} MiB JSON, ${(bigGz.length / 1048576).toFixed(1)} MiB gzipped`);

  const bigPage = await browser.newPage('about:blank');
  await bigPage.goto(APP, { waitMs: 1200 });
  await bigPage.eval('localStorage.clear()');
  await bigPage.goto(APP, { waitMs: 1200 });
  await bigPage.waitFor("!!document.getElementById('project-import-input')", { timeoutMs: 20000 });
  await setFileInput(bigPage, '#project-import-input', [big]);
  await bigPage.waitFor("window.__labProject && window.__labProject.project.name === 'Big Export'", { timeoutMs: 120000 });
  await sleep(600);

  await bigPage.eval(`(() => {
    window.__revoked = 0;
    const original = URL.revokeObjectURL;
    URL.revokeObjectURL = function (url) { window.__revoked++; return original.call(URL, url); };
  })()`);
  await bigPage.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: projectDownloads });
  const exportStart = Date.now();
  await bigPage.eval("document.getElementById('btn-project-export').click()");
  const projectFile = await waitForDownload(projectDownloads, { timeoutMs: 180000 });
  const exportMs = Date.now() - exportStart;
  check('the large .lvproj export downloads a file named after the project',
    !!projectFile && projectFile.endsWith('Big Export.lvproj'),
    projectFile ? `${projectFile.split('/').pop()} (${(statSync(projectFile).size / 1048576).toFixed(1)} MiB, ${exportMs} ms)` : 'no file');
  if (!projectFile) throw new Error('the large .lvproj export never downloaded');

  const exportedStatus = await bigPage.eval(`(() => ({
    text: document.getElementById('project-status').querySelector('span:last-child').textContent,
    buttonDisabled: document.getElementById('btn-project-export').disabled,
    revoked: window.__revoked,
  }))()`);
  check('the export reports its size and frees the blob URL only after the download',
    /^exported \d+\.\d MB$/.test(exportedStatus.text) && !exportedStatus.buttonDisabled && exportedStatus.revoked === 0,
    JSON.stringify(exportedStatus));

  const archive = await readFile(projectFile);
  const restored = JSON.parse(gunzipSync(archive).toString());
  const firstView = restored.project.graphs['view-0'];
  check('the downloaded archive gunzips back to the whole project',
    restored.project.name === 'Big Export'
      && Object.keys(restored.project.graphs).length === BIG.views
      && firstView.traces.length === BIG.traces
      && firstView.traces[0].freqs.length === BIG.points
      && firstView.traces[0].amps.length === BIG.points
      && firstView.traces[BIG.traces - 1].amps[0] === bigProject.project.graphs['view-0'].traces[BIG.traces - 1].amps[0]
      && firstView.traces[0].freqs[BIG.points - 1] === bigProject.project.graphs['view-0'].traces[0].freqs[BIG.points - 1],
    JSON.stringify({
      graphs: Object.keys(restored.project.graphs).length,
      traces: firstView.traces.length,
      points: firstView.traces[0].amps.length,
    }));

  // Re-import the exported archive through the app's own importer.
  const reimport = await browser.newPage('about:blank');
  await reimport.goto(APP, { waitMs: 1200 });
  await reimport.eval('localStorage.clear()');
  await reimport.goto(APP, { waitMs: 1200 });
  await reimport.waitFor("!!document.getElementById('project-import-input')", { timeoutMs: 20000 });
  await setFileInput(reimport, '#project-import-input', [projectFile]);
  await reimport.waitFor("window.__labProject && window.__labProject.project.name === 'Big Export'", { timeoutMs: 120000 });
  await sleep(400);
  const reimported = await reimport.eval(`(() => {
    const p = window.__labProject.project;
    const g = p.graphs['view-0'];
    return { name: p.name, graphs: Object.keys(p.graphs).length, traces: g.traces.length,
      freqs: g.traces[0].freqs.length, amps: g.traces[0].amps.length,
      drawn: Chart.getChart(document.getElementById('emcChart')).data.datasets.length };
  })()`);
  check('the exported file imports again with every view, trace and sample',
    reimported.graphs === BIG.views && reimported.traces === BIG.traces
      && reimported.freqs === BIG.points && reimported.amps === BIG.points && reimported.drawn > 0,
    JSON.stringify(reimported));

  check('no page raised an error', [...page.errors, ...exported.errors, ...bigPage.errors, ...reimport.errors].length === 0,
    JSON.stringify([...page.errors, ...exported.errors, ...bigPage.errors, ...reimport.errors].slice(0, 3)));
} catch (err) {
  console.error('TEST ERROR:', (err && err.stack) || err);
  failures++;
} finally {
  await browser.close();
  await new Promise((ok) => server.close(ok));
  for (const dir of [scratch, htmlDownloads, projectDownloads]) rmSync(dir, { recursive: true, force: true });
  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
