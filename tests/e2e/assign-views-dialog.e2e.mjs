// End-to-end check of the "Assign existing views" dialog: the unattached views listed
// with their trace counts, the target test picker refilling the run and view-role
// pickers from the chosen test, and Assign filing the checked view into a new run.
//
//   node tests/e2e/assign-views-dialog.e2e.mjs
//   PORT=8822 CDP_PORT=9422 node tests/e2e/assign-views-dialog.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8822);
const CDP_PORT = Number(process.env.CDP_PORT || 9422);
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

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://x').pathname;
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

  // A project holding two unattached views and two tests (one radiated, one conducted).
  const ids = await page.eval(`(() => {
    const mk = (id, name, amp) => {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: id + '-t', label: 'Emission', borderColor: '#000', hidden: false, freqs: [100], amps: [amp] }];
      return g;
    };
    const u1 = mk('loose-h', 'Loose <H>', 30);
    const u2 = mk('loose-v', 'Loose V', 31);
    projectState.project = LDV.normalizeProjectShape({
      name: 'Assign dialog project', currentGraphId: 'loose-h',
      graphs: { 'loose-h': u1, 'loose-v': u2 },
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'EUT A' });
    const mode = LDV.addMode(p, eut.id, { name: 'Mode A' });
    const t1 = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated A', standard: 'CISPR 11',
      category: 'radiated', rangeMin: 30, rangeMax: 1000, expectedPols: ['H', 'V'],
    });
    const t2 = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'Conducted B', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30, expectedPols: ['QP', 'AVG'],
    });
    tgResetForProject(); loadGraphIntoUI('loose-h'); renderTabBar(); tgRender();
    return { t1: t1.id, t2: t2.id };
  })()`);

  check('two loose views bring up the assign banner', await page.eval(`(() => {
    const el = document.getElementById('tg-unassigned');
    return el.hidden === false && /Unassigned traces \\(2 views\\)/.test(document.getElementById('tg-unassigned-text').textContent);
  })()`));

  await page.click('#tg-unassigned-assign');
  check('Assign opens the dialog', await page.eval(`(() => {
    const overlay = document.getElementById('tg-modal-overlay');
    return overlay.hidden === false
      && document.getElementById('tg-dialog-title').textContent === 'Assign existing views'
      && !!document.getElementById('tg-assign-go');
  })()`));

  const opened = await page.eval(`(() => ({
    rows: [...document.querySelectorAll('[data-tg-assign-graph]')].map((cb) => cb.dataset.tgAssignGraph),
    names: [...document.querySelectorAll('.tg-assign-name strong')].map((el) => el.textContent),
    traces: [...document.querySelectorAll('.tg-assign-name .tg-run-meta')].map((el) => el.textContent.trim()),
    tests: [...document.querySelectorAll('#tg-assign-test option')].map((o) => o.value),
    testLabels: [...document.querySelectorAll('#tg-assign-test option')].map((o) => o.textContent),
    runs: [...document.querySelectorAll('#tg-assign-run option')].map((o) => o.value),
    views: [...document.querySelectorAll('#tg-assign-view option')].map((o) => o.value),
    disabled: document.getElementById('tg-assign-go').disabled,
  }))()`);
  check('the dialog lists both unattached views with trace counts',
    JSON.stringify(opened.rows) === JSON.stringify(['loose-h', 'loose-v'])
      && JSON.stringify(opened.traces) === JSON.stringify(['1 trace', '1 trace'])
      && opened.names.includes('Loose <H>'),
    JSON.stringify(opened.rows) + ' ' + JSON.stringify(opened.traces));
  check('the test picker lists both tests with category and path',
    JSON.stringify(opened.tests) === JSON.stringify([ids.t1, ids.t2])
      && opened.testLabels[0].startsWith('Radiated · ') && opened.testLabels[1].startsWith('Conducted · '),
    JSON.stringify(opened.testLabels));
  check('the first test\'s run is preselected from its (empty) runs',
    JSON.stringify(opened.runs) === JSON.stringify(['new']), JSON.stringify(opened.runs));
  check('the first test\'s view roles are H/V + Ambient',
    JSON.stringify(opened.views) === JSON.stringify(['auto', 'horizontal', 'vertical', 'ambient']),
    JSON.stringify(opened.views));
  check('Assign is enabled with views and tests present', opened.disabled === false);

  // Switch to the conducted test: run and role options must refill from it.
  const refilled = await page.eval(`(() => {
    const sel = document.getElementById('tg-assign-test');
    sel.value = ${JSON.stringify(ids.t2)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      runs: [...document.querySelectorAll('#tg-assign-run option')].map((o) => o.value),
      views: [...document.querySelectorAll('#tg-assign-view option')].map((o) => o.value),
    };
  })()`);
  check('choosing the conducted test refills the run picker',
    JSON.stringify(refilled.runs) === JSON.stringify(['new']), JSON.stringify(refilled.runs));
  check('and its view roles become the conducted lanes + Ambient',
    JSON.stringify(refilled.views) === JSON.stringify(['auto', 'qp', 'avg', 'pk', 'ambient']),
    JSON.stringify(refilled.views));

  // Check the first view, choose Average and a new run, then Assign.
  const assigned = await page.eval(`(() => {
    const cb = document.querySelector('[data-tg-assign-graph="loose-h"]');
    cb.checked = true;
    const view = document.getElementById('tg-assign-view');
    view.value = 'avg';
    view.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('tg-assign-go').click();
    return true;
  })()`);
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === true', { timeoutMs: 5000 });
  const after = await page.eval(`(() => {
    const p = projectState.project;
    const g = p.graphs['loose-h'];
    const run = g.runId ? p.runs[g.runId] : null;
    return {
      testId: g.testId || null, runId: g.runId || null, viewKind: g.viewKind || null,
      runTest: run ? run.testId : null,
      runViews: run ? run.views : null,
      stillLoose: !p.graphs['loose-v'].testId,
      bannerHidden: document.getElementById('tg-unassigned').hidden,
      bannerText: document.getElementById('tg-unassigned-text').textContent,
    };
  })()`);
  check('Assign files the checked view under the chosen test, in a new run',
    after.testId === ids.t2 && !!after.runId && after.viewKind === 'avg' && after.runTest === ids.t2,
    JSON.stringify(after));
  check('and the run holds the view at the chosen role',
    !!after.runViews && after.runViews.avg === 'loose-h', JSON.stringify(after.runViews));
  check('the other view stays loose and the banner now counts one',
    after.stillLoose === true && after.bannerHidden === false && /Unassigned traces \(1 view\)/.test(after.bannerText),
    JSON.stringify({ stillLoose: after.stillLoose, hidden: after.bannerHidden, text: after.bannerText }));

  await page.click('#tg-unassigned-assign');
  const reopened = await page.eval(`(() => {
    const sel = document.getElementById('tg-assign-test');
    sel.value = ${JSON.stringify(ids.t2)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      rows: [...document.querySelectorAll('[data-tg-assign-graph]')].map((cb) => cb.dataset.tgAssignGraph),
      runs: [...document.querySelectorAll('#tg-assign-run option')].map((o) => o.value),
      selectedRun: document.getElementById('tg-assign-run').value,
    };
  })()`);
  check('reopening lists only the still-loose view',
    JSON.stringify(reopened.rows) === JSON.stringify(['loose-v']), JSON.stringify(reopened.rows));
  check('and the conducted test\'s new run is listed and preselected',
    reopened.runs.length === 2 && reopened.runs[0] === 'new' && reopened.selectedRun === after.runId,
    JSON.stringify(reopened));

  check('no uncaught page errors', page.errors.length === 0, page.errors.slice(0, 3).join(' | '));
} finally {
  try { await browser?.close(); } catch {}
  try { server.close(); } catch {}
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAssign-views dialog checks passed');
