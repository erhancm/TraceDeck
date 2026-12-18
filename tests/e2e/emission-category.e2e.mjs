// End-to-end check of the two emission categories: a conducted test is created through the
// real Add Test dialog and gets Line/Neutral roles and dBµV, a radiated one keeps H/V and
// dBµV/m, and the import workspace reads a conducted .TIL as conducted and offers only
// conducted tests to file it under.
//
//   node tests/e2e/emission-category.e2e.mjs
//   PORT=8833 CDP_PORT=9433 node tests/e2e/emission-category.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = join(repo, 'data/01, CE, N, No Load.TIL');
const HTTP_PORT = Number(process.env.PORT || 8833);
const CDP_PORT = Number(process.env.CDP_PORT || 9433);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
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
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

async function choose(page, selector, value) {
  const ok = await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`choose: no element for ${selector}`);
  await sleep(200);
}

/** Clicks the Add test type card: radiated / conducted. */
async function pickCategory(page, category) {
  const selector = `[data-tg-add-type="${category}"]`;
  const ok = await page.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    input.click();
    return true;
  })()`);
  if (!ok) throw new Error('pickCategory: no card for ' + category);
  await sleep(250);
}

async function addTest(page, { category, template, eutName, modeName, name, rangeMin, comment }) {
  await page.click('#tg-add-test');
  await page.waitFor(`!!document.querySelector('[data-tg-add-type]')`, { timeoutMs: 10000 });
  if (category) await pickCategory(page, category);
  if (template) await choose(page, '#tg-add-template', template);
  if (eutName) await page.fill('#tg-add-eut-name', eutName);
  if (modeName) await page.fill('#tg-add-mode-name', modeName);
  if (name) await page.fill('#tg-add-name', name);
  if (comment) await page.fill('#tg-add-notes', comment);
  await page.click('#tg-add-next');
  await page.waitFor(`!!document.getElementById('tg-add-range-min')`, { timeoutMs: 10000 });
  if (rangeMin != null) await page.fill('#tg-add-range-min', String(rangeMin));
  await page.click('#tg-add-create');
  await sleep(500);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('tg-add-test')`, { timeoutMs: 15000 });

  // ---- 1. The Add Test dialog offers a conducted category and its templates ----
  await page.click('#tg-add-test');
  await page.waitFor(`!!document.querySelector('[data-tg-add-type]')`, { timeoutMs: 10000 });
  const categories = await page.eval(`Array.from(document.querySelectorAll('[data-tg-add-type]')).map(r => r.value + ':' + r.closest('.tg-type-card').querySelector('.tg-type-title').textContent.trim())`);
  check('the type picker offers Radiated and Conducted', categories.join(',') === 'radiated:Radiated emissions,conducted:Conducted emissions', JSON.stringify(categories));
  check('and a comment is written on the same step as the type',
    await page.eval('!!document.getElementById("tg-add-notes")'));
  const radiatedTemplates = await page.eval(`Array.from(document.querySelectorAll('#tg-add-template option')).map(o => o.textContent)`);
  check('radiated templates are the H/V standards', radiatedTemplates.some((t) => /3 m/.test(t)) && radiatedTemplates.some((t) => /DO-160G/.test(t)), JSON.stringify(radiatedTemplates));
  await pickCategory(page, 'conducted');
  const conductedTemplates = await page.eval(`Array.from(document.querySelectorAll('#tg-add-template option')).map(o => o.textContent)`);
  check('conducted templates replace them with CE standards',
    conductedTemplates.some((t) => /CISPR 11 Class B \(CE\)/.test(t)) && conductedTemplates.some((t) => /CISPR 32 Class B/.test(t)),
    JSON.stringify(conductedTemplates));
  await page.click('#tg-add-cancel');

  // ---- 2. A conducted test is one conductor with QP and Average views ----
  await addTest(page, {
    category: 'conducted', template: 'cispr11b',
    eutName: 'iCombi Pro', modeName: 'Full load', name: 'CISPR 11 Class B (CE)',
    comment: 'LISN on the mains lead',
  });
  const conducted = await page.eval(`(() => {
    const p = projectState.project;
    const tests = Object.values(p.tests).filter(t => t.category === 'conducted');
    const test = p.tests[p.currentTestId];
    const views = Object.values(p.graphs).filter(g => g.testId === test.id)
      .map(g => ({
        view: g.viewKind, category: g.category,
        limits: Object.keys(g.limits || {}),
        checked: g.limitCheckedStates || {},
        viewport: g.defaultViewport && [g.defaultViewport.xMin, g.defaultViewport.xMax],
      }));
    return {
      count: tests.length,
      conductors: tests.map(t => t.conductor).sort(),
      category: test.category,
      notes: tests.map(t => t.notes).sort(),
      expectedPols: test.expectedPols,
      views,
      axis: emcChart.options.scales.y.title.text,
      tabs: LDV.visibleGraphIds(p).map(id => LDV.graphTabLabel(p.graphs[id])),
      row: Array.from(document.querySelectorAll('.tg-test-row')).map(r => r.textContent),
    };
  })()`);
  check('the two ticked conductors become two tests, one per conductor',
    conducted.count === 2 && conducted.conductors.join(',') === 'L,N', JSON.stringify(conducted.conductors));
  check('the comment written while adding is kept on every conductor test',
    conducted.notes.length === 2 && conducted.notes.every(n => n === 'LISN on the mains lead'), JSON.stringify(conducted.notes));
  check('a conducted test declares QP and Average views',
    conducted.category === 'conducted' && conducted.expectedPols.join(',') === 'QP,AVG', JSON.stringify(conducted.expectedPols));
  check('its planned views are QP and Average, and conducted',
    conducted.views.length === 2 && conducted.views.map((v) => v.view).sort().join(',') === 'avg,qp'
      && conducted.views.every((v) => v.category === 'conducted'),
    JSON.stringify(conducted.views));
  check('each view opens with its own CISPR 11 limit drawn and checked',
    conducted.views.every((v) => {
      const key = 'limit-cispr11-' + (v.view === 'qp' ? 'b-qp' : 'b-avg') + '-ce';
      return v.limits.indexOf(key) !== -1 && v.checked[key] === true;
    }),
    JSON.stringify(conducted.views.map((v) => v.limits)));
  check('a conducted view carries no radiated default limits',
    conducted.views.every((v) => !v.limits.some((k) => /-3m$/.test(k) || k === 'limit-do160-cat-h')),
    JSON.stringify(conducted.views.map((v) => v.limits)));
  check('its planned views use the conducted band', conducted.views.every((v) => v.viewport && v.viewport[0] === 0.15 && v.viewport[1] === 30), JSON.stringify(conducted.views));
  check('the chart axis is dBµV for a conducted view', conducted.axis === 'Amplitude (dBµV)', conducted.axis);
  check('the tab names are QP and Average', conducted.tabs.includes('QP') && conducted.tabs.includes('Average'), JSON.stringify(conducted.tabs));
  check('the test row is badged Conducted and names its conductor',
    conducted.row.some((row) => /Conducted/.test(row) && /CISPR 11 Class B \(CE\)/.test(row) && /Line/.test(row)),
    JSON.stringify(conducted.row));

  const coverage = await page.eval(`(() => {
    tgOpenCoverage();
    const head = document.getElementById('tg-matrix').textContent;
    const cols = LDV.coverageMatrix(projectState.project).columns.map(c => c.category);
    return { head, cols };
  })()`);
  check('coverage headers read QP/Average for a conducted column and show the category',
    /Conducted/.test(coverage.head) && /QP/.test(coverage.head) && /AVG/.test(coverage.head)
      && coverage.cols.every((c) => c === 'conducted'), JSON.stringify(coverage.cols));
  await page.eval(`tgCloseCoverage()`);
  await sleep(200);

  // ---- 3. A radiated test still gets H/V and dBµV/m ----
  await addTest(page, { category: 'radiated', template: 'cispr11b', name: 'CISPR 11 Class B (3 m)' });
  const radiated = await page.eval(`(() => {
    const p = projectState.project;
    const test = p.tests[p.currentTestId];
    const views = Object.values(p.graphs).filter(g => g.testId === test.id).map(g => g.viewKind);
    return { category: test.category, views, axis: emcChart.options.scales.y.title.text };
  })()`);
  check('the radiated test keeps H/V and dBµV/m',
    radiated.category === 'radiated' && radiated.views.sort().join(',') === 'horizontal,vertical'
      && radiated.axis === 'Amplitude (dBµV/m)', JSON.stringify(radiated));

  // ---- 4. A conducted .TIL is read as conducted and only conducted tests are offered ----
  // The file is an "N line" peak scan, so it belongs to the Neutral conductor's test and
  // lands in that test's Peak lane (its sweep is a PK pre-scan, not a QP measurement).
  const conductedTestId = await page.eval(`(() => {
    const p = projectState.project;
    const test = Object.values(p.tests).find(t => t.category === 'conducted' && t.conductor === 'N');
    tgOpenTest(test.id, 'qp');
    return test.id;
  })()`);
  await sleep(400);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#import-ws-input' });
  await page.cdp.send('DOM.setFileInputFiles', { files: [TIL], nodeId });
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`iwsFiles.length === 1 && iwsFiles[0].objects.length > 0`, { timeoutMs: 60000 });
  await sleep(200);
  const file = await page.eval(`(() => {
    const card = document.querySelector('#iws-file-list .iws-file');
    return { text: card.textContent, category: iwsFiles[0].category };
  })()`);
  check('the queued CE file is categorised as conducted', file.category === 'conducted', String(file.category));
  check('the file card says Emission: Conducted', /Conducted/.test(file.text), file.text.slice(0, 220));

  // Stage the file's graph, the state in which the filing step actually applies.
  await page.eval(`(() => {
    const box = document.querySelectorAll('#iws-file-list .iws-file')[0];
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-graph-chip').length === 1`, { timeoutMs: 30000 });
  await page.eval(`document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-graph-chip')[0].click()`);
  await page.waitFor(`(() => { const b = document.getElementById('iws-graph-preview-add'); return !!b && !b.disabled; })()`, { timeoutMs: 30000 });
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await sleep(500);
  const options = await page.eval(`Array.from(document.querySelectorAll('#iws-org-test option')).map(o => o.textContent)`);
  check('the filing target offers only conducted tests',
    options.some((o) => /Conducted ·/.test(o)) && !options.some((o) => /Radiated ·/.test(o)),
    JSON.stringify(options));

  // File it under the conducted test and commit: the "N line" file lands in Neutral, with
  // its own 150 kHz–30 MHz frame and a run on the conducted test.
  await choose(page, '#iws-org-test', conductedTestId);
  await page.eval(`document.getElementById('iws-commit').click()`);
  await page.waitFor(`(() => {
    const p = projectState.project;
    const g = p.graphs[p.currentGraphId];
    return !!g && (g.traces || []).length > 0;
  })()`, { timeoutMs: 30000 });
  await sleep(500);
  const landed = await page.eval(`(() => {
    const p = projectState.project;
    const g = p.graphs[p.currentGraphId];
    const test = g.testId ? p.tests[g.testId] : null;
    return {
      testId: g.testId, testCategory: test && test.category,
      viewKind: g.viewKind, graphCategory: g.category,
      runs: test ? test.runIds.length : 0,
      runViews: test && test.runIds.length ? Object.keys(p.runs[test.runIds[test.runIds.length - 1]].views) : [],
      traces: g.traces.length, axis: emcChart.options.scales.y.title.text,
    };
  })()`);
  check('the conducted import lands in the Neutral test\'s Peak lane',
    landed.testId === conductedTestId && landed.testCategory === 'conducted' && landed.viewKind === 'pk',
    JSON.stringify(landed));
  check('the landing view stays conducted and uses dBµV', landed.graphCategory === 'conducted' && landed.axis === 'Amplitude (dBµV)', JSON.stringify(landed));
  check('the import creates a run with the Peak view',
    landed.runs >= 1 && landed.runViews.indexOf('pk') !== -1 && landed.traces > 0, JSON.stringify(landed));

  // ---- 5. A comparison cannot mix the two units ----
  const guard = await page.eval(`(() => {
    const tests = Object.values(projectState.project.tests);
    const conductedTest = tests.find(t => t.category === 'conducted');
    const radiatedTest = tests.find(t => t.category === 'radiated');
    tgUi.compare = [];
    tgToggleCompare(conductedTest.id, LDV.categoryViews('conducted')[0]);
    tgToggleCompare(radiatedTest.id, LDV.categoryViews('radiated')[0]);
    return {
      picks: tgUi.compare.length,
      toast: document.getElementById('tg-toast-text').textContent,
    };
  })()`);
  check('a radiated pick is refused once a conducted one is in the comparison',
    guard.picks === 1 && /cannot share a comparison/i.test(guard.toast), JSON.stringify(guard));
  check('no page errors', page.errors.length === 0, JSON.stringify(page.errors.slice(0, 3)));

  await page.close();
} finally {
  await browser.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nemission categories: ok');
