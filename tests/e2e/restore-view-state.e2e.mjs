// End-to-end check that re-opening a project restores the viewed workspace: the active graph
// tab, the comparison (picks, frame, layers), Coverage mode/filters, and the graph viewport.
// The viewing state is browser-local and separate from the saved project blob.
//
//   node tests/e2e/restore-view-state.e2e.mjs
//   PORT=8825 CDP_PORT=9425 node tests/e2e/restore-view-state.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8825);
const CDP_PORT = Number(process.env.CDP_PORT || 9425);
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
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1500 });

  const ids = await page.eval(`(() => {
    function makeGraph(id, name, testId) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 400; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 400);
        freqs.push(f);
        amps.push(28 + 6 * Math.sin(i / 17));
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
      g.limits = { 'limit-cispr11-b-3m': {
        label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
        defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
      } };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Restore view', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Without Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'With Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, notes: 'C12 added' });
    makeGraph('g1', 'Graph 1', t1.id);
    makeGraph('g2', 'Graph 2', t2.id);
    LDV.addRun(p, t1.id, { views: { horizontal: 'g1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-28T09:00:00.000Z' });
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    return { t1: t1.id, t2: t2.id };
  })()`);
  await page.waitFor(`emcChart && emcChart.data && emcChart.data.datasets.length >= 2`, { timeoutMs: 8000 });

  // Save the project once; the view state is tracked separately from here on.
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor(`document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 10000 });
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  check('the project saved to this browser has a local slot', !!projectId, String(projectId));

  // Change the view WITHOUT saving the project: switch tab, pick two coverage cells, open
  // Compare, zoom its frame to 100–400 MHz / 10–60 dBµV, and turn off one overlay layer.
  await page.eval(`switchToGraph('g2'); true`);
  await sleep(200);
  await page.click('#tg-coverage-open');
  await sleep(200);
  await page.eval(`(() => {
    tgUi.compare = [
      { testId: ${JSON.stringify(ids.t1)}, view: 'horizontal' },
      { testId: ${JSON.stringify(ids.t2)}, view: 'horizontal' },
    ];
    tgUi.compareMode = true;
    tgRenderCoverage();
    return true;
  })()`);
  await page.click('#tg-compare-run');
  await page.waitFor(`!!tgUi.compareChart && !document.getElementById('tg-compare-card').hidden`, { timeoutMs: 8000 });
  await sleep(200);
  await page.eval(`(() => {
    const set = (id, v) => { document.getElementById(id).value = v; };
    set('xmin', '100'); set('xmax', '400'); set('ymin', '10'); set('ymax', '60');
  })()`);
  await page.click('#apply-limits');
  await sleep(250);
  // Turn off the windows overlay while leaving user points on.
  await page.eval(`(() => {
    tgUi.compareLayers.windows = false;
    tgUi.compareLayers.points = true;
    tgRenderCompare();
    return true;
  })()`);
  await sleep(350);

  const stored = await page.eval(`JSON.parse(localStorage.getItem('labviewer:viewState:local:' + ${JSON.stringify(projectId)}) || 'null')`);
  check('the viewing state is stored outside the project blob',
    !!stored && stored.mode === 'compare' && stored.currentGraphId === 'g2'
    && stored.comparePicks.length === 2 && stored.compareMode === true
    && stored.compareLayers.windows === false && stored.compareView
    && Math.abs(stored.compareView.xMin - 100) < 1e-6 && Math.abs(stored.compareView.xMax - 400) < 1e-6,
    JSON.stringify(stored));
  check('merely viewing did not mark the project unsaved', await page.eval(
    `document.getElementById('project-status').className.indexOf('saved') !== -1`,
  ), await page.eval(`document.getElementById('project-status').className`));

  // Reload: the last project reopens and the comparison view comes back with it.
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.waitFor(`typeof tgUi !== 'undefined' && document.getElementById('project-name-display').textContent.trim() === 'Restore view'`, { timeoutMs: 15000 });
  await page.waitFor(`!!tgUi.compareChart && !!document.getElementById('tg-compare-card') && !document.getElementById('tg-compare-card').hidden`, { timeoutMs: 12000 });
  await sleep(250);
  const restored = await page.eval(`(() => ({
    header: document.getElementById('project-name-display').textContent.trim(),
    graphId: projectState.project.currentGraphId,
    compareOpen: tgUi.compareOpen,
    coverageOpen: tgUi.coverageOpen,
    compareCard: !document.getElementById('tg-compare-card').hidden,
    coverageCard: !document.getElementById('tg-coverage-card').hidden,
    compareModeClass: document.querySelector('.main-panel').classList.contains('tg-compare-mode'),
    picks: tgUi.compare.map(p => p.testId + '|' + p.view),
    compareMode: tgUi.compareMode,
    layers: Object.assign({}, tgUi.compareLayers),
    chips: document.querySelectorAll('#tg-compare-chips .tg-compare-chip').length,
    xMin: tgUi.compareChart && tgUi.compareChart.options.scales.x.min,
    xMax: tgUi.compareChart && tgUi.compareChart.options.scales.x.max,
    yMin: tgUi.compareChart && tgUi.compareChart.options.scales.y.min,
    yMax: tgUi.compareChart && tgUi.compareChart.options.scales.y.max,
    inputs: ['xmin','xmax','ymin','ymax'].map(id => Number(document.getElementById(id).value)),
    axis2: (() => { const a = projectState.project.graphs.g2.axis; return a && [a.xMin,a.xMax,a.yMin,a.yMax]; })(),
  }))()`);
  check('reopening the project restores the active graph tab from the viewing state',
    restored.graphId === 'g2', restored.graphId);
  check('reopening the project restores the comparison page and its picks',
    restored.compareOpen && restored.coverageOpen && restored.compareCard && !restored.coverageCard
    && restored.compareModeClass && restored.picks.length === 2
    && restored.picks.slice().sort().join() === [ids.t1 + '|horizontal', ids.t2 + '|horizontal'].sort().join()
    && restored.chips === 2 && restored.compareMode === true,
    JSON.stringify(restored));
  check('reopening restores the comparison frame and overlay layers',
    Math.abs(restored.xMin - 100) < 1e-6 && Math.abs(restored.xMax - 400) < 1e-6
    && Math.abs(restored.yMin - 10) < 1e-6 && Math.abs(restored.yMax - 60) < 1e-6
    && Math.abs(restored.inputs[0] - 100) < 1e-6 && Math.abs(restored.inputs[1] - 400) < 1e-6
    && Math.abs(restored.inputs[2] - 10) < 1e-6 && Math.abs(restored.inputs[3] - 60) < 1e-6
    && restored.layers.windows === false && restored.layers.points === true,
    JSON.stringify(restored));

  // Coverage mode with a filter and a collapsed mode.
  await page.click('#tg-compare-back');
  await sleep(200);
  await page.eval(`(() => {
    document.getElementById('tg-compare-mode').click(); // compare mode off
    const search = document.getElementById('tg-cov-search');
    search.value = 'Variac';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  await page.eval(`(() => {
    const btn = document.querySelector('[data-tg-mode-toggle]');
    if (btn) btn.click();
    return true;
  })()`);
  await sleep(350);
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.waitFor(`typeof tgUi !== 'undefined' && document.getElementById('project-name-display').textContent.trim() === 'Restore view'`, { timeoutMs: 15000 });
  await page.waitFor(`tgUi.coverageOpen === true`, { timeoutMs: 12000 });
  await sleep(250);
  const coverage = await page.eval(`(() => ({
    compareOpen: tgUi.compareOpen,
    compareCard: !document.getElementById('tg-compare-card').hidden,
    coverageCard: !document.getElementById('tg-coverage-card').hidden,
    modeClass: document.querySelector('.main-panel').classList.contains('tg-coverage-mode'),
    filter: Object.assign({}, tgUi.coverageFilter),
    search: document.getElementById('tg-cov-search').value,
    collapsedModes: Object.keys(tgUi.collapsedModes),
    picks: tgUi.compare.length,
    graphId: projectState.project.currentGraphId,
  }))()`);
  check('reopening restores Coverage mode, its filters, collapsed mode and picks',
    coverage.compareOpen === false && !coverage.compareCard && coverage.coverageCard
    && coverage.modeClass && coverage.filter.q === 'Variac' && coverage.search === 'Variac'
    && coverage.collapsedModes.length === 1 && coverage.picks === 2 && coverage.graphId === 'g2',
    JSON.stringify(coverage));

  // Graph mode: switch to g1, zoom the main chart without saving, then reload.
  await page.click('#tg-coverage-back');
  await sleep(200);
  await page.eval(`(() => {
    switchToGraph('g1');
    emcChart.options.scales.x.min = 55;
    emcChart.options.scales.x.max = 300;
    emcChart.options.scales.y.min = 12;
    emcChart.options.scales.y.max = 68;
    markProjectDirty();
    return true;
  })()`);
  await sleep(350);
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.waitFor(`typeof tgUi !== 'undefined' && document.getElementById('project-name-display').textContent.trim() === 'Restore view'`, { timeoutMs: 15000 });
  await sleep(800);
  const graph = await page.eval(`(() => ({
    compareOpen: tgUi.compareOpen,
    coverageOpen: tgUi.coverageOpen,
    modeClass: document.querySelector('.main-panel').classList.contains('tg-coverage-mode')
      || document.querySelector('.main-panel').classList.contains('tg-compare-mode'),
    graphId: projectState.project.currentGraphId,
    activeTab: (document.querySelector('.graph-tab.active') || {}).dataset && document.querySelector('.graph-tab.active').dataset.graphId,
    xMin: emcChart.options.scales.x.min,
    xMax: emcChart.options.scales.x.max,
    yMin: emcChart.options.scales.y.min,
    yMax: emcChart.options.scales.y.max,
  }))()`);
  check('reopening restores the graph workspace, its active tab and zoom frame',
    !graph.compareOpen && !graph.coverageOpen && !graph.modeClass
    && graph.graphId === 'g1' && graph.activeTab === 'g1'
    && Math.abs(graph.xMin - 55) < 1e-6 && Math.abs(graph.xMax - 300) < 1e-6
    && Math.abs(graph.yMin - 12) < 1e-6 && Math.abs(graph.yMax - 68) < 1e-6,
    JSON.stringify(graph));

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
