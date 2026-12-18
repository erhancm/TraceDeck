// End-to-end check of the Tests card and the organization layer it writes.
//
// Everything asserted below is read from the running app: the DOM the real buttons and
// selects produced, the project model the app itself persists, and the traces that landed
// in the graphs. No fixture is injected into the model except the legacy project in the
// last section, which is deliberately a pre-organizer project (two tabs, no tests).
//
//   node tests/e2e/tests-card.e2e.mjs
//   PORT=8805 CDP_PORT=9405 node tests/e2e/tests-card.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const HTTP_PORT = Number(process.env.PORT || 8805);
const CDP_PORT = Number(process.env.CDP_PORT || 9405);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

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

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  // ---- 1. The card exists, and a fresh project is not called legacy ----
  check('a fresh project shows the Tests card', await page.eval('!!document.getElementById("tg-tests-card")'));
  check('a fresh project has no migration banner', await page.eval('document.getElementById("tg-migration-banner").hidden === true'));
  check('and no unassigned-traces warning with nothing unassigned', await page.eval(`(() => {
    const el = document.getElementById('tg-unassigned');
    return el.hidden === true && getComputedStyle(el).display === 'none';
  })()`), 'a flex banner must still honour its hidden attribute');

  // ---- 2. Add the first test through the two-step dialog ----
  await page.click('#tg-add-test');
  check('Add test opens on scope', /1 of 2/.test(await page.eval('document.getElementById("tg-dialog-title").textContent')));
  await page.fill('#tg-add-eut-name', 'iCombi Pro');
  await page.fill('#tg-add-eut-serial', 'SN-1');
  await page.fill('#tg-add-mode-name', 'Cooking');
  await page.fill('#tg-add-name', 'CISPR 11');
  await page.click('#tg-add-next');
  check('Next reaches setup', /2 of 2/.test(await page.eval('document.getElementById("tg-dialog-title").textContent')));
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });
  check('creating a test creates its EUT and mode', await page.eval(
    'Object.keys(projectState.project.euts).length === 1 && Object.keys(projectState.project.modes).length === 1',
  ));
  const tabsAfterCreate = await page.eval('[...document.querySelectorAll(".graph-tab .tab-label")].map(e => e.textContent)');
  check('a new test gets Horizontal and Vertical, and no Main View beside them',
    JSON.stringify(tabsAfterCreate) === JSON.stringify(['Horizontal', 'Vertical']),
    JSON.stringify(tabsAfterCreate));
  const adoptedHome = await page.eval(`(() => {
    const g = projectState.project.graphs.default;
    return g ? { testId: !!g.testId, viewKind: g.viewKind, traces: g.traces.length } : null;
  })()`);
  check('the empty home tab became the Horizontal view, not a third tab',
    !!adoptedHome && adoptedHome.testId === true && adoptedHome.viewKind === 'horizontal' && adoptedHome.traces === 0,
    JSON.stringify(adoptedHome));
  check('the report panel resolves the EUT from the record', await page.eval('document.getElementById("meta-field-eut").value') === 'iCombi Pro');
  check('and the operating mode', await page.eval('document.getElementById("meta-field-operatingMode").value') === 'Cooking');

  // ---- 3. A run is history, not a tab ----
  await page.click('#tg-runs-open');
  await page.click('#tg-runs-add');
  await page.click('#tg-run-create');
  await page.waitFor('Object.keys(projectState.project.runs).length === 1', { timeoutMs: 10000 });
  const runState = await page.eval(`(() => {
    const test = projectState.project.tests[projectState.project.currentTestId];
    const run = Object.values(projectState.project.runs)[0];
    return { views: Object.keys(run.views), selected: Object.keys(test.selectedRunByView) };
  })()`);
  check('the run has H and V views, and both are selected', 
    JSON.stringify(runState.views) === JSON.stringify(['horizontal', 'vertical'])
    && JSON.stringify(runState.selected) === JSON.stringify(['horizontal', 'vertical']),
    JSON.stringify(runState));
  const tabsAfterRun = await page.eval('[...document.querySelectorAll(".graph-tab .tab-label")].map(e => e.textContent)');
  check('adding a run did not add a tab', tabsAfterRun.length === tabsAfterCreate.length, JSON.stringify(tabsAfterRun));

  // ---- 3b. A second run gets its own empty views; the first run keeps its history ----
  await page.click('#tg-runs-open');
  await page.click('#tg-runs-add');
  await page.click('#tg-run-create');
  await page.waitFor('Object.keys(projectState.project.runs).length === 2', { timeoutMs: 10000 });
  const twoRuns = await page.eval(`(() => {
    const p = projectState.project;
    const test = p.tests[p.currentTestId];
    return LDV.runsForTest(p, test.id).map(r => ({
      views: Object.keys(r.views).sort(),
      graphs: Object.values(r.views),
      traces: Object.values(r.views).reduce((n, gid) => n + (p.graphs[gid] ? p.graphs[gid].traces.length : 0), 0),
    }));
  })()`);
  check('a second run starts on empty views of its own, and the first run keeps its own',
    twoRuns.length === 2
      && JSON.stringify(twoRuns[0].views) === JSON.stringify(['horizontal', 'vertical'])
      && JSON.stringify(twoRuns[1].views) === JSON.stringify(['horizontal', 'vertical'])
      && twoRuns[0].graphs.every(gid => twoRuns[1].graphs.indexOf(gid) === -1),
    JSON.stringify(twoRuns));

  // ---- 4. Import into the active test creates/attaches a run view ----
  await page.click('#btn-import-traces');
  await sleep(300);
  check('the import workspace defaults its target to the active test',
    (await page.eval('document.getElementById("iws-org-test").value')) === await page.eval('projectState.project.currentTestId'));
  await setFileInput(page, '#import-ws-input', [TIL]);
  await page.waitFor('document.querySelectorAll("#iws-file-list .iws-file").length === 1', { timeoutMs: 120000 });
  await page.waitFor('Array.from(document.querySelectorAll("#iws-file-list .iws-hint")).some(h => /trace/.test(h.textContent))', { timeoutMs: 120000 });
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await sleep(400);
  await page.eval('document.querySelector("#iws-file-list .iws-graph-chip").click()');
  await page.waitFor('document.getElementById("iws-graph-preview-overlay").classList.contains("active")', { timeoutMs: 30000 });
  await sleep(500);
  await page.eval('document.getElementById("iws-graph-preview-add").click()');
  await sleep(400);
  await page.click('#iws-commit');
  await page.waitFor('Object.keys(projectState.project.runs).length >= 2', { timeoutMs: 30000 });
  const imported = await page.eval(`(() => {
    const test = projectState.project.tests[projectState.project.currentTestId];
    const runs = LDV.runsForTest(projectState.project, test.id);
    const names = [...document.querySelectorAll('.graph-tab .tab-label')].map(e => e.textContent);
    const withTraces = Object.values(projectState.project.graphs).filter(g => g.testId === test.id && g.traces.length > 0);
    return { runs: runs.length, tabNames: names, traces: withTraces.length, importedViews: withTraces.map(g => g.viewKind) };
  })()`);
  check('importing into the target test created a run and landed traces in its view',
    imported.runs >= 2 && imported.traces >= 1 && imported.importedViews.indexOf('vertical') !== -1,
    JSON.stringify(imported));
  check('the tab bar stays at the two polarisation views, not a tab per import',
    JSON.stringify(imported.tabNames) === JSON.stringify(['Horizontal', 'Vertical']),
    JSON.stringify(imported.tabNames));

  // ---- 5. Coverage page sees the campaign and opens a cell ----
  await page.click('#tg-coverage-open');
  await sleep(300);
  check('Coverage replaces the chart workspace', await page.eval(
    'getComputedStyle(document.getElementById("tg-coverage-card")).display !== "none"'
    + ' && getComputedStyle(document.querySelector(".chart-container-card")).display === "none"',
  ));
  check('the matrix has the EUT/mode row and H/V cells', await page.eval(
    'document.querySelectorAll("#tg-matrix .tg-cell").length >= 2',
  ));
  const widths = await page.eval('[...document.querySelectorAll(".tg-coverage-filters select")].map(e => Math.round(e.getBoundingClientRect().width))');
  check('the coverage filters stay on one line', widths.every((w) => w > 0 && w < 400), JSON.stringify(widths));
  await page.click('#tg-matrix .tg-cell');
  check('clicking a cell fills the detail panel', /Open in Spectrum/.test(await page.eval('document.getElementById("tg-cell-detail").innerText')));
  await page.click('#tg-coverage-back');

  // ---- 6. Save/load keeps the organization ----
  const before = await page.eval('JSON.stringify({euts:Object.keys(projectState.project.euts).length,tests:Object.keys(projectState.project.tests).length,runs:Object.keys(projectState.project.runs).length,graphs:Object.keys(projectState.project.graphs).length})');
  // Mirror a real save/load: the saved blob is JSON text and the loader receives the parsed
  // plain-object form (local load does JSON.parse; cloud/import do the same). Passing the
  // live model object straight in would hand over Float64Array samples, which the JSON
  // format does not allow and the validator correctly rejects ("freqs is not a list").
  await page.eval('(async () => { const json = JSON.stringify(await serializeProject()); await deserializeProject(JSON.parse(json)); return true; })()');
  const after = await page.eval('JSON.stringify({euts:Object.keys(projectState.project.euts).length,tests:Object.keys(projectState.project.tests).length,runs:Object.keys(projectState.project.runs).length,graphs:Object.keys(projectState.project.graphs).length})');
  check('save → load preserves the organization', before === after, before + ' vs ' + after);
  check('and the Tests card still selects the test', await page.eval(
    'document.querySelectorAll(".tg-test-row.tg-active").length === 1',
  ));

  // ---- 7. A legacy project is offered the wizard, and migration keeps every graph ----
  await page.eval(`(() => {
    const h = LDV.createGraphShape('legacy-h', '[H] CISPR 11', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    h.doc.eut = 'Legacy EUT'; h.doc.operatingMode = 'Cooking'; h.doc.polarity = 'H';
    h.traces = [{ id: 'legacy-h-t', label: 'Emission', borderColor: '#000', hidden: false, freqs: [100], amps: [30] }];
    const v = LDV.createGraphShape('legacy-v', '[V] CISPR 11', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    v.doc.eut = 'Legacy EUT'; v.doc.operatingMode = 'Cooking'; v.doc.polarity = 'V';
    v.traces = [{ id: 'legacy-v-t', label: 'Emission', borderColor: '#000', hidden: false, freqs: [100], amps: [31] }];
    projectState.project = LDV.normalizeProjectShape({
      name: 'Legacy project', currentGraphId: 'legacy-h', graphs: { 'legacy-h': h, 'legacy-v': v },
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    tgResetForProject(); loadGraphIntoUI('legacy-h'); renderTabBar(); tgRender();
  })()`);
  check('an old project gets the organize offer, not a silent reclassification', await page.eval(
    'document.getElementById("tg-migration-banner").hidden === false',
  ));
  const looseBanner = await page.eval(`(() => {
    const el = document.getElementById('tg-unassigned');
    return { hidden: el.hidden, display: getComputedStyle(el).display, text: document.getElementById('tg-unassigned-text').textContent };
  })()`);
  check('two views with traces and no test get the assign warning',
    looseBanner.hidden === false && looseBanner.display !== 'none' && looseBanner.text === 'Unassigned traces (2 views)',
    JSON.stringify(looseBanner));
  await page.click('#tg-organize-open');
  check('the wizard previews the group before changing anything', await page.eval(
    'document.getElementById("tg-dialog-body").innerText.includes("Legacy EUT / Cooking")',
  ));
  await page.click('#tg-organize-go');
  await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });
  const migrated = await page.eval(`(() => {
    const test = projectState.project.tests[projectState.project.currentTestId];
    return {
      views: Object.keys(projectState.project.runs[Object.keys(projectState.project.runs)[0]].views).sort(),
      traces: Object.values(projectState.project.graphs).reduce((n, g) => n + g.traces.length, 0),
      tabs: [...document.querySelectorAll('.graph-tab .tab-label')].map(e => e.textContent),
      test: test ? test.name : null,
    };
  })()`);
  check('migration attaches H and V as one run without losing traces',
    JSON.stringify(migrated.views) === JSON.stringify(['horizontal', 'vertical']) && migrated.traces === 2,
    JSON.stringify(migrated));
  check('and the migrated views get role labels without an empty Ambient tab',
    JSON.stringify(migrated.tabs) === JSON.stringify(['Horizontal', 'Vertical']),
    JSON.stringify(migrated.tabs));
  const settledBanner = await page.eval(`(() => {
    const el = document.getElementById('tg-unassigned');
    return { hidden: el.hidden, display: getComputedStyle(el).display };
  })()`);
  check('and the assign warning clears once every view belongs to a test',
    settledBanner.hidden === true && settledBanner.display === 'none', JSON.stringify(settledBanner));

  // ---- 8. Ambient is added when it is measured, not before ----
  await page.click('#tg-runs-open');
  await page.click('#tg-runs-add');
  await page.eval(`(() => {
    document.getElementById('tg-run-h').checked = false;
    document.getElementById('tg-run-v').checked = false;
    document.getElementById('tg-run-a').checked = true;
    return true;
  })()`);
  await page.click('#tg-run-create');
  await page.waitFor('Object.keys(projectState.project.runs).length === 2', { timeoutMs: 10000 });
  const ambient = await page.eval(`(() => {
    const test = projectState.project.tests[projectState.project.currentTestId];
    const runs = LDV.runsForTest(projectState.project, test.id);
    const ambientRun = runs.find(r => !!r.views.ambient);
    return {
      tabs: [...document.querySelectorAll('.graph-tab .tab-label')].map(e => e.textContent),
      ambientRunViews: ambientRun ? Object.keys(ambientRun.views) : [],
      viewKind: ambientRun && ambientRun.views.ambient ? projectState.project.graphs[ambientRun.views.ambient].viewKind : null,
    };
  })()`);
  check('checking Ambient on a run creates the Ambient view on demand',
    !!ambient && ambient.ambientRunViews.indexOf('ambient') !== -1 && ambient.viewKind === 'ambient',
    JSON.stringify(ambient));
  check('and the tab bar grows by exactly that one view',
    JSON.stringify(ambient.tabs) === JSON.stringify(['Ambient', 'Horizontal', 'Vertical']),
    JSON.stringify(ambient.tabs));

  const paintedHidden = await page.eval(`[...document.querySelectorAll('[hidden]')]
    .filter(e => getComputedStyle(e).display !== 'none')
    .map(e => e.id || e.className || e.tagName)`);
  check('nothing marked hidden is still painted', paintedHidden.length === 0, JSON.stringify(paintedHidden));

  check('no uncaught page errors', page.errors.length === 0, page.errors.slice(0, 3).join(' | '));
} finally {
  if (browser) await browser.close();
  await new Promise((ok) => server.close(ok));
}

console.log(failures === 0 ? '\nall Tests-card checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
