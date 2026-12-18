// End-to-end check that a staged import lands in the view its row names, without dragging that
// view out of the test it already belongs to.
//
// The report: one EUT with three operating modes and a test in each. Horizontal and Vertical
// traces were imported into every mode by pointing each staged row's Landing at that mode's
// view. Only one mode came out filled in; the other two read as not run.
//
// The cause was the batch's optional "File under a test" step: it re-scoped every landing view
// to the test selected there. The select starts on the test on screen, so importing while mode
// 1's test was current pulled mode 2's and mode 3's Horizontal/Vertical views into mode 1. The
// row's own Landing is the authority: a view that already belongs to a test keeps it, and the
// filing step only files views that have no test yet. One commit may therefore add a run to
// each test its rows name.
//
// Everything is created and driven through the real UI — the two-step Add test dialog, the real
// file input, the landing select, the commit button — and read back from the app's own model and
// the Tests card's own DOM.
//
//   node tests/e2e/import-landing-keeps-test.e2e.mjs
//   PORT=8823 CDP_PORT=9423 node tests/e2e/import-landing-keeps-test.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL_H = join(repo, 'data/examples/03 - Sample A, Horizontal, 30-1000 MHz.TIL');
const TIL_V = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const HTTP_PORT = Number(process.env.PORT || 8823);
const CDP_PORT = Number(process.env.CDP_PORT || 9423);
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

// A <select> choice the way a user makes it: the value changes and change fires, so the app's
// own listener is what runs. `index` picks the nth match (one Landing select per staged row).
async function choose(page, selector, value, index = 0) {
  const ok = await page.eval(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`choose: no element ${index} for ${selector}`);
  await sleep(250);
}

async function addModeWithTest(page, modeName, testName) {
  await page.click('#tg-add-test');
  await choose(page, '#tg-add-mode', '__new__');
  await page.fill('#tg-add-mode-name', modeName);
  await page.fill('#tg-add-name', testName);
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor(
    `Object.values(projectState.project.modes).some((m) => m.name === ${JSON.stringify(modeName)})`,
    { timeoutMs: 10000 },
  );
}

// Stages the first graph of the queued file whose name starts with `prefix`. Cards fold on
// selection and the queue is alphabetical, so the card is found by name rather than by index.
async function stageFile(page, prefix) {
  const idx = await page.eval(`[...document.querySelectorAll('#iws-file-list .iws-file')]
    .findIndex((card) => (card.querySelector('.iws-file-name') || {}).textContent.indexOf(${JSON.stringify(prefix)}) === 0)`);
  if (idx < 0) throw new Error(`no queued file starting with ${prefix}`);
  await page.eval(`(() => {
    const card = document.querySelectorAll('#iws-file-list .iws-file')[${idx}];
    if (!card.classList.contains('iws-file-expanded')) card.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await sleep(350);
  const clicked = await page.eval(`(() => {
    const card = document.querySelectorAll('#iws-file-list .iws-file')[${idx}];
    const chip = card && card.querySelector('.iws-graph-chip');
    if (!chip) return false;
    chip.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`no graph chip in the ${prefix} card`);
  await page.waitFor('document.getElementById("iws-graph-preview-overlay").classList.contains("active")', { timeoutMs: 30000 });
  await sleep(400);
  await page.eval('document.getElementById("iws-graph-preview-add").click()');
  await sleep(400);
}

// Points the staged row that came from `filePrefix` at `graphId`. The rows are alphabetical by
// source file, not staging order, so a row is found by the file it names.
async function pointRowAt(page, filePrefix, graphId) {
  const ok = await page.eval(`(() => {
    const row = [...document.querySelectorAll('#iws-rule-list .iws-rule')]
      .find((r) => r.textContent.indexOf(${JSON.stringify(filePrefix)}) !== -1);
    if (!row) return false;
    const sel = row.querySelector('select.iws-dest-select');
    if (!sel) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${JSON.stringify(graphId)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`no staged row for ${filePrefix}`);
  await sleep(300);
}

// The Tests card's rows for one mode, read after choosing it in the MODE select.
async function cardFor(page, modeId) {
  return page.eval(`(async () => {
    const sel = document.getElementById('tg-mode-select');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(sel, ${JSON.stringify(modeId)});
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    return [...document.querySelectorAll('#tg-test-list .tg-test-row')].map((row) => ({
      name: row.querySelector('.tg-test-name').textContent,
      hv: [...row.querySelectorAll('.tg-hv-btn')].map((b) => ({ title: b.title, cls: b.className }))
    }));
  })()`);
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

  // ---- 1. One EUT, three operating modes, one test in each ----
  await page.click('#tg-add-test');
  await page.fill('#tg-add-eut-name', 'iCombi Pro');
  await page.fill('#tg-add-eut-serial', 'SN-1');
  await page.fill('#tg-add-mode-name', 'Cooking');
  await page.fill('#tg-add-name', 'CISPR 11');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });
  await addModeWithTest(page, 'Standby', 'Radiated');
  await addModeWithTest(page, 'Pre-heat', 'Transient');

  const ids = await page.eval(`(() => {
    const p = projectState.project;
    const mode = (n) => Object.values(p.modes).find((m) => m.name === n);
    const test = (n) => Object.values(p.tests).find((t) => t.name === n);
    const view = (testName, kind) => Object.keys(p.graphs).find((gid) => {
      const g = p.graphs[gid];
      return g.testId === test(testName).id && g.viewKind === kind;
    });
    return {
      cooking: mode('Cooking').id, standby: mode('Standby').id, preheat: mode('Pre-heat').id,
      cispr: test('CISPR 11').id, radiated: test('Radiated').id, transient: test('Transient').id,
      standbyH: view('Radiated', 'horizontal'), standbyV: view('Radiated', 'vertical'),
      preheatH: view('Transient', 'horizontal'), preheatV: view('Transient', 'vertical')
    };
  })()`);
  check('setup: three operating modes, each with a test',
    [ids.cooking, ids.standby, ids.preheat].every(Boolean) && [ids.cispr, ids.radiated, ids.transient].every(Boolean),
    JSON.stringify(ids));

  // ---- 2. One batch, from mode 1's test, landing on mode 2's and mode 3's views ----
  // The card is on Cooking, so the workspace's "File under a test" starts on CISPR 11 — the
  // accidental batch target from the report. Each row's Landing is what the user set.
  await choose(page, '#tg-mode-select', ids.cooking);
  await sleep(250);
  await page.click('#btn-import-traces');
  await sleep(400);
  const defaultTarget = await page.eval('document.getElementById("iws-org-test").value');
  check('setup: the filing step starts on the test on screen', defaultTarget === ids.cispr, defaultTarget);

  await setFileInput(page, '#import-ws-input', [TIL_H, TIL_V]);
  await page.waitFor('document.querySelectorAll("#iws-file-list .iws-file").length === 2', { timeoutMs: 60000 });
  await page.waitFor('Array.from(document.querySelectorAll("#iws-file-list .iws-file .iws-hint")).filter((h) => /trace/.test(h.textContent)).length === 2', { timeoutMs: 60000 });

  await stageFile(page, '03 ');          // the horizontal sweep → first staged row
  await stageFile(page, '01 ');          // the vertical sweep   → second staged row
  await page.waitFor('document.querySelectorAll("#iws-rule-list .iws-rule").length === 2', { timeoutMs: 30000 });

  await pointRowAt(page, '03 ', ids.standbyH);   // the horizontal sweep → mode 2's Horizontal view
  await pointRowAt(page, '01 ', ids.preheatV);   // the vertical sweep   → mode 3's Vertical view

  const landingBefore = await page.eval(`(() => {
    const rowFor = (prefix) => [...document.querySelectorAll('#iws-rule-list .iws-rule')]
      .find((r) => r.textContent.indexOf(prefix) !== -1);
    const scopeOf = (prefix) => {
      const row = rowFor(prefix);
      return row ? (row.querySelector('.iws-landing-scope') || {}).textContent || '' : null;
    };
    return {
      horizontal: scopeOf('03 '), vertical: scopeOf('01 '),
      hint: (document.getElementById('iws-org-hint') || {}).textContent || ''
    };
  })()`);
  check('each row says the view stays in its own test instead of promising a move',
    !!landingBefore.horizontal && !!landingBefore.vertical
      && landingBefore.horizontal.indexOf('iCombi Pro / Standby / Radiated') !== -1
      && landingBefore.horizontal.indexOf('stays in this test') !== -1
      && landingBefore.vertical.indexOf('iCombi Pro / Pre-heat / Transient') !== -1
      && landingBefore.vertical.indexOf('stays in this test') !== -1
      && [landingBefore.horizontal, landingBefore.vertical].every((s) => s.indexOf('will move') === -1),
    JSON.stringify([landingBefore.horizontal, landingBefore.vertical]));
  check('and the filing hint says both staged views stay where they belong',
    /2 staged views already belong to another test and stay there/.test(landingBefore.hint),
    JSON.stringify(landingBefore.hint));

  // ---- 3. Commit: each view stays with its own test, and each test gets its run ----
  const runsBefore = await page.eval('Object.keys(projectState.project.runs).length');
  await page.click('#iws-commit');
  await page.waitFor(`Object.keys(projectState.project.runs).length > ${runsBefore}`, { timeoutMs: 30000 });
  await sleep(300);

  const after = await page.eval(`(() => {
    const p = projectState.project;
    const view = (gid) => {
      const graph = p.graphs[gid];
      const test = graph && graph.testId ? p.tests[graph.testId] : null;
      const run = graph && graph.runId ? p.runs[graph.runId] : null;
      return {
        testName: test ? test.name : null,
        runTestName: run && p.tests[run.testId] ? p.tests[run.testId].name : null,
        runViews: run ? Object.keys(run.views) : [],
        traces: graph ? graph.traces.length : 0
      };
    };
    return {
      standbyH: view(${JSON.stringify(ids.standbyH)}),
      preheatV: view(${JSON.stringify(ids.preheatV)}),
      cisprRuns: p.tests[${JSON.stringify(ids.cispr)}].runIds.length,
      radiatedRuns: p.tests[${JSON.stringify(ids.radiated)}].runIds.length,
      transientRuns: p.tests[${JSON.stringify(ids.transient)}].runIds.length
    };
  })()`);
  check('the first row\'s view kept the test it named, with its own run and trace',
    after.standbyH.testName === 'Radiated' && after.standbyH.runTestName === 'Radiated'
      && after.standbyH.runViews.indexOf('horizontal') !== -1 && after.standbyH.traces > 0,
    JSON.stringify(after.standbyH));
  check('the second row\'s view kept its test too, in the same commit',
    after.preheatV.testName === 'Transient' && after.preheatV.runTestName === 'Transient'
      && after.preheatV.runViews.indexOf('vertical') !== -1 && after.preheatV.traces > 0,
    JSON.stringify(after.preheatV));
  check('the mode the import was opened from took neither view',
    after.cisprRuns === 0 && after.radiatedRuns === 1 && after.transientRuns === 1,
    JSON.stringify(after));

  // ---- 4. The Tests card shows both filled-in modes and leaves the third alone ----
  const standbyCard = await cardFor(page, ids.standby);
  const radiated = standbyCard.find((row) => row.name === 'Radiated');
  check('Standby\'s test row lists a measured Horizontal, not "Not run"',
    !!radiated && /Horizontal: (Pass|Fail|Measured)/.test(radiated.hv[0].title),
    JSON.stringify(radiated && radiated.hv));

  const preheatCard = await cardFor(page, ids.preheat);
  const transient = preheatCard.find((row) => row.name === 'Transient');
  check('Pre-heat\'s test row lists a measured Vertical, not "Not run"',
    !!transient && /Vertical: (Pass|Fail|Measured)/.test(transient.hv[1].title),
    JSON.stringify(transient && transient.hv));

  const cookingCard = await cardFor(page, ids.cooking);
  const cispr = cookingCard.find((row) => row.name === 'CISPR 11');
  check('Cooking was not given a run it never had',
    !!cispr && cispr.hv.every((b) => /Not run/.test(b.title)), JSON.stringify(cispr && cispr.hv));

  // ---- 5. A view with no test is still filed under the chosen test ----
  // The filing step keeps its original job: it attaches the views that have none.
  await page.eval('document.querySelector(".graph-tab-add").click()');
  await sleep(400);
  const loose = await page.eval(`(() => {
    const g = projectState.currentGraph;
    return { id: projectState.project.currentGraphId, testId: g.testId || null, viewKind: g.viewKind || null };
  })()`);
  check('setup: the tab bar made an unassigned view', !loose.testId, JSON.stringify(loose));

  await page.click('#btn-import-traces');
  await sleep(400);
  await choose(page, '#iws-org-test', ids.transient);
  await setFileInput(page, '#import-ws-input', [TIL_H]);
  await page.waitFor('document.querySelectorAll("#iws-file-list .iws-file").length === 1', { timeoutMs: 60000 });
  await page.waitFor('Array.from(document.querySelectorAll("#iws-file-list .iws-hint")).some((h) => /trace/.test(h.textContent))', { timeoutMs: 60000 });
  await stageFile(page, '03 ');
  await choose(page, '#iws-rule-list .iws-rule select.iws-dest-select', loose.id);
  const looseScope = await page.eval('(document.querySelector("#iws-rule-list .iws-rule .iws-landing-scope") || {}).textContent || ""');
  check('a row landing on a view with no test says it will be filed',
    /will be filed under iCombi Pro \/ Pre-heat \/ Transient/.test(looseScope), JSON.stringify(looseScope));

  await page.click('#iws-commit');
  await sleep(1200);
  const filed = await page.eval(`(() => {
    const p = projectState.project;
    const graph = p.graphs[${JSON.stringify(loose.id)}];
    const run = graph && graph.runId ? p.runs[graph.runId] : null;
    return {
      testId: graph ? graph.testId : null,
      viewKind: graph ? graph.viewKind : null,
      traces: graph ? graph.traces.length : 0,
      runTestId: run ? run.testId : null
    };
  })()`);
  check('the unassigned view was filed under the test the row was pointed at',
    filed.testId === ids.transient && filed.runTestId === ids.transient && filed.traces > 0,
    JSON.stringify(filed));

  check('no uncaught page errors', page.errors.length === 0, page.errors.slice(0, 3).join(' | '));
} finally {
  if (browser) await browser.close();
  await new Promise((ok) => server.close(ok));
}

console.log(failures === 0 ? '\nall landing checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
