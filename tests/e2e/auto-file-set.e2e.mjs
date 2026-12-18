// End-to-end check of the set import: one queued folder becomes one EUT's structure.
//
// The owner's conducted set is six .TIL files from one EUT measured at three load
// conditions on both mains conductors. Staging them one at a time re-creates the same EUT,
// modes and tests six times, and "File under a test" can only name one destination per
// commit. The panel this test drives reads the identity each file records and proposes the
// whole queue as:
//
//   EUT → operating mode → one test per mode and conductor → one run per file,
//   with the file's Peak and Average sweeps and the CISPR lines already drawn.
//
// The proposal is staged, not filed: it appears in "2 · Staged imports", where the test
// descriptions and operating modes can be corrected (the files do not always agree on
// their wording), and only the ordinary Import button creates it.
//
// The queued files are synthetic: the entry points below are the real workspace functions,
// fed the same object/meta shape a parsed .TIL produces, so the grouping and landing are
// exercised without carrying 31 MB of native test data in the repository. The parser and
// the limit resolver have their own tests (`app/tests/import-set.test.ts`,
// `app/tests/conducted-emissions.test.ts`).
//
//   node tests/e2e/auto-file-set.e2e.mjs
//   PORT=8831 CDP_PORT=9431 node tests/e2e/auto-file-set.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8831);
const CDP_PORT = Number(process.env.CDP_PORT || 9431);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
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
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const QP = [[0.15, 66], [0.5, 56], [5, 56], [5.000001, 60], [30, 60]].map(([x, y]) => ({ x, y }));
const AVG = [[0.15, 56], [0.5, 46], [5, 46], [5.000001, 50], [30, 50]].map(([x, y]) => ({ x, y }));

// The same shape `iwsAddParsedFile` receives once a .TIL has been parsed. The points are
// short: this test is about where a sweep lands, not about its resolution.
function queueFile(name, { mode, coupling, date, category = 'conducted', equipment = 'Calypso' }) {
  return `(() => {
    const objects = [
      { name: 'cal_quickscan_pk', type: 'trace', label: 'Peak detector',
        spec: 'raw_quickscan_pk+cf_total',
        points: [{ x: 0.15, y: 40 }, { x: 1, y: 35 }, { x: 30, y: 20 }] },
      { name: 'cal_quickscan_av', type: 'trace', label: 'Average detector',
        spec: 'raw_quickscan_av+cf_total',
        points: [{ x: 0.15, y: 30 }, { x: 1, y: 25 }, { x: 30, y: 15 }] },
      { name: 'limit_qp', type: 'limit', label: 'CISPR 11 Class B QP (CE)', points: ${JSON.stringify(QP)} },
      { name: 'limit_avg', type: 'limit', label: 'CISPR 32 Class B AVG (CE)', points: ${JSON.stringify(AVG)} }
    ];
    iwsAddParsedFile(${JSON.stringify(name)}, 'til', objects, null, {
      category: ${JSON.stringify(category)},
      profileDate: ${JSON.stringify(date)},
      documentTitle: ${JSON.stringify(name.replace(/\.[^.]+$/, ''))},
      windows: [], graphs: [],
      metaCandidates: [
        { label: 'Equipment ID', value: ${JSON.stringify(equipment)}, targetKey: 'equipmentId' },
        { label: 'Serial #', value: 'SN-0042-7731', targetKey: 'serialNumber' },
        { label: 'Operating mode', value: ${JSON.stringify(mode)}, targetKey: 'operatingMode' },
        ${coupling ? `{ label: 'Coupling (EUT)', value: ${JSON.stringify(coupling)}, targetKey: null },` : ''}
        { label: 'Contact (EUT)', value: '206', targetKey: null },
        { label: 'Client', value: 'Northwind', targetKey: 'client' }
      ]
    });
    iwsRender();
    return true;
  })()`;
}

const SET = [
  ['01, CE, N, No Load.TIL', { mode: 'No Load', date: '2026-10-29T12:37:20.000Z' }],
  ['02, CE, N, Half load.TIL', { mode: 'Half Load', date: '2026-10-29T12:41:31.000Z' }],
  ['04, CE, L1, Full load.TIL', { mode: 'Full Load', coupling: 'L1', date: '2026-10-29T12:45:41.000Z' }],
  ['05, CE, L1, No load.TIL', { mode: 'No Load', coupling: 'L1', date: '2026-10-29T13:03:42.000Z' }],
];

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1700,1050'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1600 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);

  // ---- 1. A queue the set path cannot place says why, and cannot be committed ----
  await page.eval(queueFile('09, CE, No Load.TIL', { mode: 'No Load', date: '2026-10-29T14:00:00.000Z' }));
  await sleep(300);
  const blocked = await page.eval(`(() => ({
    hidden: document.getElementById('iws-set').hidden,
    hint: document.getElementById('iws-set-hint').textContent,
    disabled: document.getElementById('iws-set-import').disabled,
    rows: document.querySelectorAll('#iws-set-rows .iws-set-row').length
  }))()`);
  check('a file with no conductor is reported instead of guessed',
    blocked.hidden === false && /does not name a mains conductor/.test(blocked.hint),
    JSON.stringify(blocked));
  check('and the set cannot be committed', blocked.disabled === true && blocked.rows === 0);

  // A radiated queue is the workspace's ordinary business: no set panel.
  await page.eval(`document.getElementById('iws-clear').click()`);
  await sleep(200);
  await page.eval(queueFile('20 - Radiated.TIL', {
    mode: 'No Load', date: '2026-10-29T14:10:00.000Z', category: 'radiated',
  }));
  await sleep(300);
  check('a radiated queue does not grow a set panel',
    await page.eval(`document.getElementById('iws-set').hidden === true`));

  // ---- 2. The four-file set is read as one EUT, three modes, four tests ----
  await page.eval(`document.getElementById('iws-clear').click()`);
  await sleep(200);
  for (const [name, opts] of SET) await page.eval(queueFile(name, opts));
  await sleep(400);
  const panel = await page.eval(`(() => ({
    hidden: document.getElementById('iws-set').hidden,
    sub: document.getElementById('iws-set-sub').textContent,
    rows: Array.from(document.querySelectorAll('#iws-set-rows .iws-set-row'))
      .map(row => Array.from(row.children).map(cell => cell.textContent)),
    hint: document.getElementById('iws-set-hint').textContent,
    button: document.getElementById('iws-set-import').textContent,
    disabled: document.getElementById('iws-set-import').disabled
  }))()`);
  check('the panel names the set it read', panel.hidden === false
    && panel.sub === 'Calypso · 3 operating modes · 4 tests · 4 runs', panel.sub);
  check('and lists one row per test with its mode, conductor, date and lanes',
    panel.rows.length === 4
      && panel.rows[0][0] === 'No Load' && panel.rows[0][1] === 'Neutral'
      && panel.rows[2][1] === 'Line' && panel.rows[2][3] === 'Peak + Average',
    JSON.stringify(panel.rows));
  check('the stage button counts the files and tests', /Stage 4 files as 4 tests/.test(panel.button), panel.button);
  check('the hint says what will be staged', /Stages the EUT, modes and tests/.test(panel.hint), panel.hint);
  check('the set can be staged', panel.disabled === false);

  await page.eval(`document.getElementById('iws-set-import').click()`);
  await page.waitFor(`!!document.querySelector('#iws-rule-list .iws-set-staged')`, { timeoutMs: 10000 });
  await sleep(300);
  const staged = await page.eval(`(() => {
    const card = document.querySelector('#iws-rule-list .iws-set-staged');
    const rows = Array.from(card.querySelectorAll('.iws-set-stage-test'));
    return {
      setPanelHidden: document.getElementById('iws-set').hidden,
      tests: Object.keys(projectState.project.tests).length,
      title: card.querySelector('.iws-rule-name').textContent,
      rows: rows.length,
      inputs: rows.map(row => Array.from(row.querySelectorAll('input')).map(input => input.value)),
      files: rows.map(row => row.querySelector('.iws-set-stage-files').textContent),
      eutInput: card.querySelector('.iws-set-stage-eut input') ? card.querySelector('.iws-set-stage-eut input').value : null,
      commit: document.getElementById('iws-commit').textContent,
      commitDisabled: document.getElementById('iws-commit').disabled,
      stageCount: document.getElementById('iws-stage-count').textContent,
      fileUnderTestHidden: document.getElementById('iws-org-target').style.display === 'none'
    };
  })()`);
  check('staging puts the plan in "Staged imports" and builds nothing',
    staged.setPanelHidden === true && staged.tests === 0 && staged.title === 'Conducted set — Calypso',
    JSON.stringify({ setPanelHidden: staged.setPanelHidden, tests: staged.tests, title: staged.title }));
  check('the staged set lists the four tests with their modes, descriptions and source files',
    staged.rows === 4
      && staged.inputs[0][0] === 'No Load' && staged.inputs[2][0] === 'Full Load'
      && staged.inputs[0][1] === 'CISPR 11/32 Class B (CE) · Neutral'
      && staged.files[0] === '01, CE, N, No Load.TIL' && staged.files[2] === '04, CE, L1, Full load.TIL',
    JSON.stringify({ inputs: staged.inputs, files: staged.files }));
  check('the staged card offers the EUT name, and the ordinary Import button commits it',
    staged.eutInput === 'Calypso'
      && staged.commit === '⬇ Import set — 4 files as 4 tests' && staged.commitDisabled === false
      && staged.stageCount === '1 staged' && staged.fileUnderTestHidden === true,
    JSON.stringify({ eut: staged.eutInput, commit: staged.commit, disabled: staged.commitDisabled, count: staged.stageCount, underTest: staged.fileUnderTestHidden }));

  // Correct the description the files do not record the way the lab names the test.
  await page.eval(`(() => {
    const input = document.querySelector('.iws-set-stage-test[data-test-index="0"] .iws-set-stage-field:nth-child(2) input');
    input.value = 'No Load · Neutral (reviewed)';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  check('a corrected description is kept in the staged plan',
    await page.eval(`document.querySelector('.iws-set-stage-test[data-test-index="0"] .iws-set-stage-field:nth-child(2) input').value`) === 'No Load · Neutral (reviewed)');
  await page.screenshot(process.env.STAGED_SHOT || join(repo, 'analysis', 'auto-file-set-staged.png'));

  await page.eval(`document.getElementById('iws-commit').click()`);
  await page.waitFor(`Object.keys(projectState.project.tests).length === 4`, { timeoutMs: 20000 });
  await sleep(1200);

  // ---- 3. The project now holds the structure, not four unrelated tabs ----
  const model = await page.eval(`(() => {
    const p = projectState.project;
    const graph = (id) => p.graphs[id];
    return {
      euts: Object.values(p.euts).map(e => ({ name: e.name, model: e.model, serial: e.serial, customer: e.customer, notes: e.notes })),
      sharedEut: p.sharedDoc ? p.sharedDoc.eut : '',
      modes: Object.values(p.modes).map(m => m.name),
      tests: Object.values(p.tests).map(t => ({
        id: t.id, name: t.name, mode: p.modes[t.modeId].name, conductor: t.conductor,
        standard: t.standard, pols: t.expectedPols, limitKeys: t.limitKeys,
        runs: t.runIds.map(id => ({ date: p.runs[id].date, views: p.runs[id].views }))
      })),
      graphs: Object.values(p.graphs).map(g => ({
        name: g.name, test: g.testId || null, view: g.viewKind || null, run: g.runId || null,
        category: g.category, viewport: g.defaultViewport,
        traces: (g.traces || []).map(t => ({ label: t.label, points: t.freqs ? t.freqs.length : 0, x0: t.freqs && t.freqs[0], x1: t.freqs && t.freqs[t.freqs.length - 1] })),
        limits: Object.keys(g.limits || {}).map(key => ({ key, checked: g.limitCheckedStates[key] === true }))
      })),
      queue: { files: iwsFiles.length, rules: iwsRules.length },
      workspaceOpen: document.getElementById('import-ws-overlay').classList.contains('active'),
      current: { testId: p.currentTestId, graphId: p.currentGraphId, traces: (p.graphs[p.currentGraphId].traces || []).length },
    };
  })()`);

  check('one EUT carries the identity the files recorded',
    model.euts.length === 1 && model.euts[0].name === 'Calypso'
      && model.euts[0].model === 'Calypso' && model.euts[0].serial === 'SN-0042-7731'
      && model.euts[0].customer === 'Northwind' && /206/.test(model.euts[0].notes),
    JSON.stringify(model.euts));
  check('the shared EUT field reaches the report panel', model.sharedEut === 'Calypso', model.sharedEut);
  check('three operating modes, in the files\' order',
    JSON.stringify(model.modes) === JSON.stringify(['No Load', 'Half Load', 'Full Load']), JSON.stringify(model.modes));
  check('four tests, one per mode and conductor',
    model.tests.length === 4
      && JSON.stringify(model.tests.map(t => [t.mode, t.conductor])) === JSON.stringify([
        ['No Load', 'N'], ['Half Load', 'N'], ['Full Load', 'L'], ['No Load', 'L'],
      ]),
    JSON.stringify(model.tests.map(t => [t.mode, t.conductor])));
  check('the corrected description is the test name the project keeps',
    model.tests[0].name === 'No Load · Neutral (reviewed)', model.tests[0].name);
  check('every test is conducted, names its conductor, and opens on Peak and Average',
    model.tests.every((t, index) => (index === 0 || t.name === 'CISPR 11/32 Class B (CE) · ' + (t.conductor === 'N' ? 'Neutral' : 'Line'))
      && t.standard === 'CISPR 11/32 Class B (CE)'
      && JSON.stringify(t.pols) === JSON.stringify(['PK', 'AVG'])
      && t.limitKeys.pk === 'limit-cispr11-b-qp-ce' && t.limitKeys.avg === 'limit-cispr32-b-avg-ce'),
    JSON.stringify(model.tests.map(t => t.name)));
  check('one run per file, dated from that file, with both views in it',
    model.tests.every(t => t.runs.length === 1
      && Object.keys(t.runs[0].views).length === 2
      && /^2026-10-29T/.test(t.runs[0].date))
      && model.tests.map(t => t.runs[0].date).join(',') === SET.map(([, o]) => o.date).join(','),
    JSON.stringify(model.tests.map(t => t.runs[0].date)));

  check('four tests × two lanes are eight views, none left unassigned',
    model.graphs.length === 8 && model.graphs.every(g => g.test && g.view && g.run),
    JSON.stringify(model.graphs.map(g => [g.name, g.test, g.view])));
  check('the views are conducted, on the 150 kHz–30 MHz band',
    model.graphs.every(g => g.category === 'conducted'
      && g.viewport.xMin === 0.15 && g.viewport.xMax === 30 && g.viewport.yMin === 0 && g.viewport.yMax === 80),
    JSON.stringify(model.graphs[0].viewport));
  check('each lane holds the detector sweep the file measured',
    model.graphs.every(g => g.traces.length === 1 && g.traces[0].points === 3
      && g.traces[0].x0 === 0.15 && g.traces[0].x1 === 30
      && g.traces[0].label === (g.view === 'pk' ? 'Peak detector' : 'Average detector')),
    JSON.stringify(model.graphs.map(g => g.traces)));
  check('each lane opens with its standard limit drawn and checked',
    model.graphs.every(g => g.limits.length === 1 && g.limits[0].checked
      && g.limits[0].key === (g.view === 'pk' ? 'limit-cispr11-b-qp-ce' : 'limit-cispr32-b-avg-ce')),
    JSON.stringify(model.graphs.map(g => g.limits)));

  check('the workspace closes and clears after the commit', model.queue.files === 0
    && model.queue.rules === 0 && model.workspaceOpen === false, JSON.stringify(model.queue));
  check('the project opens on the first test\'s Peak view, with its trace drawn',
    model.current.testId === model.tests[0].id && model.current.traces === 1,
    JSON.stringify({ current: model.current, first: model.tests[0].id }));

  // ---- 3b. The lanes read Peak then Average, and a click on the test opens Peak ----
  // The file's own sweep order decides: it measured the pre-scan first, so the tab bar and
  // the Tests card list Peak first, and re-opening the test lands on Peak — not Average.
  await page.eval(`document.querySelector('#tg-test-list [data-test-id="${model.tests[0].id}"]').click()`);
  await sleep(600);
  const lanes = await page.eval(`(() => {
    const p = projectState.project;
    const row = document.querySelector('#tg-test-list [data-test-id="${model.tests[0].id}"]');
    return {
      view: p.graphs[p.currentGraphId].viewKind,
      tabs: [...document.querySelectorAll('#graph-tab-bar .graph-tab')].map(t => ({
        label: t.querySelector('.tab-label').textContent,
        active: t.classList.contains('active'),
      })),
      buttons: [...row.querySelectorAll('.tg-hv-btn')].map(b => ({ label: b.textContent, disabled: b.disabled })),
    };
  })()`);
  check('a Peak + Average test lists Peak first, then Average',
    JSON.stringify(lanes.tabs.map(t => t.label)) === JSON.stringify(['Peak', 'Average'])
      && JSON.stringify(lanes.buttons.map(b => b.label)) === JSON.stringify(['PK', 'AVG', 'QP']),
    JSON.stringify(lanes));
  check('clicking the test opens its Peak view', lanes.view === 'pk' && lanes.tabs[0].active,
    JSON.stringify({ view: lanes.view, tabs: lanes.tabs }));
  await page.screenshot(process.env.LANE_SHOT || join(repo, 'analysis', 'conducted-peak-first.png'));

  // ---- 4. Queueing the same set again adds runs, not a second copy of the structure ----
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(250);
  for (const [name, opts] of SET) await page.eval(queueFile(name, opts));
  await sleep(300);
  await page.eval(`document.getElementById('iws-set-import').click()`);
  await sleep(300);
  await page.eval(`document.getElementById('iws-commit').click()`);
  await sleep(1200);
  const again = await page.eval(`(() => {
    const p = projectState.project;
    const tests = Object.values(p.tests);
    return {
      euts: Object.keys(p.euts).length,
      modes: Object.keys(p.modes).length,
      tests: tests.length,
      runs: Object.keys(p.runs).length,
      graphs: Object.keys(p.graphs).length,
      runsPerTest: tests.map(t => t.runIds.length),
      distinctViewsPerTest: tests.map(t => new Set(t.runIds.flatMap(id => Object.values(p.runs[id].views))).size),
      eutName: Object.values(p.euts)[0].name
    };
  })()`);
  check('importing the set again reuses the EUT, modes and tests',
    again.euts === 1 && again.modes === 3 && again.tests === 4 && again.eutName === 'Calypso',
    JSON.stringify(again));
  check('and adds one run per file to each test',
    again.runs === 8 && JSON.stringify(again.runsPerTest) === JSON.stringify([2, 2, 2, 2]),
    JSON.stringify({ runs: again.runs, perTest: again.runsPerTest }));
  check('each run lands in its own views, not over the previous run\'s',
    again.graphs === 16 && JSON.stringify(again.distinctViewsPerTest) === JSON.stringify([4, 4, 4, 4]),
    JSON.stringify({ graphs: again.graphs, distinct: again.distinctViewsPerTest }));

  // ---- 5. A set is filed under an EUT the project already holds ----
  // A lab enters its unit before the files arrive, under the project's own name for it.
  // The files name that unit "Calypso"; the set must be able to put its modes and tests
  // under the existing record — leaving that record exactly as the lab wrote it — instead
  // of growing a second EUT beside it.
  const calypsoId = await page.eval(
    `Object.values(projectState.project.euts).find(e => e.name === 'Calypso').id`);
  const japanId = await page.eval(`(() => {
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'Calypso Japan', model: 'C-JP', serial: 'C-JP-01', customer: 'Northwind Japan' });
    LDV.addMode(p, eut.id, { name: 'No Load' });
    if (typeof tgRender === 'function') tgRender();
    return eut.id;
  })()`);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(250);
  for (const [name, opts] of SET) await page.eval(queueFile(name, opts));
  await sleep(400);

  const destinations = await page.eval(`(() => {
    const sel = document.getElementById('iws-set-eut');
    return {
      hidden: document.getElementById('iws-set').hidden,
      fieldHidden: document.getElementById('iws-set-eut-field').hidden,
      value: sel.value,
      options: Array.from(sel.options).map(option => ({ value: option.value, label: option.textContent })),
      sub: document.getElementById('iws-set-sub').textContent
    };
  })()`);
  check('the panel offers a destination for every EUT the project holds',
    destinations.hidden === false && destinations.fieldHidden === false && destinations.options.length === 3,
    JSON.stringify(destinations));
  check('and defaults to the EUT the files already name',
    destinations.value === calypsoId
      && destinations.sub === 'Calypso (existing EUT) · 3 operating modes · 4 tests · 4 runs',
    JSON.stringify({ value: destinations.value, sub: destinations.sub }));
  const labels = destinations.options.map(option => option.label);
  check('the options name the new unit and the project\'s own records',
    labels[0] === 'New EUT from the files — Calypso'
      && labels.some(text => text === 'Calypso · SN-0042-7731 — 3 modes, 4 tests')
      && labels.some(text => text === 'Calypso Japan · C-JP-01 — 1 mode, 0 tests'),
    JSON.stringify(labels));

  const pointed = await page.eval(`(() => {
    const sel = document.getElementById('iws-set-eut');
    sel.value = ${JSON.stringify(japanId)};
    sel.dispatchEvent(new Event('change'));
    return {
      value: document.getElementById('iws-set-eut').value,
      sub: document.getElementById('iws-set-sub').textContent,
      hint: document.getElementById('iws-set-hint').textContent,
      button: document.getElementById('iws-set-import').textContent,
      disabled: document.getElementById('iws-set-import').disabled
    };
  })()`);
  check('choosing an existing EUT re-points the whole plan at it',
    pointed.value === japanId
      && pointed.sub === 'Calypso Japan (existing EUT) · 3 operating modes · 4 tests · 4 runs',
    JSON.stringify({ value: pointed.value, sub: pointed.sub }));
  check('and says the record keeps its own identity, noting the files\' name',
    /already holds/.test(pointed.hint)
      && /The files record Calypso as the EUT — filing them under Calypso Japan as chosen/.test(pointed.hint),
    pointed.hint);
  check('the set can be staged under it',
    pointed.disabled === false && /Stage 4 files as 4 tests/.test(pointed.button));

  // The destination list is the one control here long enough to actually be opened, so its
  // popup has to be readable in the dark theme: the page's controls inherit light text, and a
  // popup left to the platform's light palette made every row but the highlighted one
  // invisible. The theme's color-scheme darkens the popup; the options are coloured too.
  const dark = await page.eval(`(() => {
    const theme = document.getElementById('theme-selector');
    const before = theme.value;
    theme.value = 'dark';
    theme.dispatchEvent(new Event('change'));
    const pick = document.getElementById('iws-set-eut');
    const pickStyle = getComputedStyle(pick);
    const optionStyle = getComputedStyle(pick.options[1]);
    return {
      before,
      theme: document.documentElement.getAttribute('data-theme'),
      scheme: pickStyle.colorScheme,
      background: pickStyle.backgroundColor,
      optionBackground: optionStyle.backgroundColor,
      optionColor: optionStyle.color
    };
  })()`);
  check('the destination list is readable in the dark theme',
    dark.theme === 'dark' && dark.scheme === 'dark'
      && dark.background === 'rgb(15, 23, 42)'
      && dark.optionBackground === 'rgb(30, 41, 59)'
      && dark.optionColor === 'rgb(248, 250, 252)',
    JSON.stringify(dark));
  // The body's colour transition is 0.2 s: without the wait the screenshot catches every
  // inherited label mid-fade (dark on a dark dialog) and says nothing about the theme.
  await sleep(400);
  await page.screenshot(process.env.SET_SHOT || join(repo, 'analysis', 'auto-file-set-existing-eut.png'));
  await page.eval(`(() => {
    const theme = document.getElementById('theme-selector');
    theme.value = ${JSON.stringify(dark.before)};
    theme.dispatchEvent(new Event('change'));
  })()`);

  await page.eval(`document.getElementById('iws-set-import').click()`);
  await page.waitFor(`!!document.querySelector('#iws-rule-list .iws-set-staged')`, { timeoutMs: 10000 });
  await sleep(300);
  const stagedJapan = await page.eval(`(() => {
    const card = document.querySelector('#iws-rule-list .iws-set-staged');
    const firstRow = card.querySelector('.iws-set-stage-test[data-test-index="0"]');
    const secondRow = card.querySelector('.iws-set-stage-test[data-test-index="1"]');
    const firstSelect = firstRow.querySelector('.iws-set-stage-mode-select');
    const secondSelect = secondRow.querySelector('.iws-set-stage-mode-select');
    const modeState = (row, select) => select ? {
      value: select.value,
      text: select.selectedOptions[0].textContent,
      inputHidden: row.querySelector('.iws-set-stage-mode input').style.display === 'none'
    } : null;
    const eutSelect = card.querySelector('.iws-set-stage-eut-select');
    return {
      eutSelect: eutSelect.value,
      eutText: eutSelect.selectedOptions[0].textContent,
      eutOptions: Array.from(eutSelect.options).map(option => option.textContent),
      hasEutInput: !!card.querySelector('.iws-set-stage-eut input'),
      rows: card.querySelectorAll('.iws-set-stage-test').length,
      sub: card.querySelector('.iws-set-stage-sub').textContent,
      modeSelects: card.querySelectorAll('.iws-set-stage-mode-select').length,
      modeOptions: firstSelect ? Array.from(firstSelect.options).map(option => option.textContent) : [],
      firstMode: modeState(firstRow, firstSelect),
      secondMode: modeState(secondRow, secondSelect),
      warning: card.querySelector('.iws-set-stage-warn') ? card.querySelector('.iws-set-stage-warn').textContent : ''
    };
  })()`);
  check('the staged set opens on the existing EUT it was filed under',
    stagedJapan.eutSelect === japanId && /Calypso Japan/.test(stagedJapan.eutText)
      && stagedJapan.hasEutInput === false && stagedJapan.rows === 4
      && stagedJapan.eutOptions.length === 3
      && /filing them under Calypso Japan/.test(stagedJapan.warning),
    JSON.stringify(stagedJapan));
  check('its tests offer the modes that EUT already has, and default to the matching one',
    stagedJapan.modeSelects === 4
      && stagedJapan.firstMode && stagedJapan.firstMode.text === 'No Load'
      && stagedJapan.firstMode.inputHidden === true
      && stagedJapan.secondMode && stagedJapan.secondMode.value === '__new__'
      && stagedJapan.secondMode.inputHidden === false
      && stagedJapan.modeOptions.indexOf('No Load') !== -1
      && stagedJapan.modeOptions.indexOf('New mode…') !== -1,
    JSON.stringify({ first: stagedJapan.firstMode, second: stagedJapan.secondMode, options: stagedJapan.modeOptions }));
  await page.screenshot(process.env.EXISTING_STAGED_SHOT || join(repo, 'analysis', 'auto-file-set-staged-existing.png'));

  // The destination is not frozen at staging: an existing record can be chosen, and going
  // back to "new EUT" restores the identity the files themselves describe.
  await page.eval(`(() => {
    const select = document.querySelector('.iws-set-stage-eut-select');
    select.value = '__new__';
    select.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await sleep(250);
  const newDestination = await page.eval(`(() => {
    const card = document.querySelector('#iws-rule-list .iws-set-staged');
    const nameInput = card.querySelector('.iws-set-stage-eut input');
    return {
      title: card.querySelector('.iws-rule-name').textContent,
      select: card.querySelector('.iws-set-stage-eut-select').value,
      nameInput: nameInput ? nameInput.value : null,
      modeSelects: card.querySelectorAll('.iws-set-stage-mode-select').length,
      firstModeInput: card.querySelector('.iws-set-stage-test[data-test-index="0"] .iws-set-stage-mode input').value,
      warning: card.querySelector('.iws-set-stage-warn') ? card.querySelector('.iws-set-stage-warn').textContent : ''
    };
  })()`);
  check('switching the destination to a new EUT restores the files\' identity and drops the existing modes',
    newDestination.title === 'Conducted set — Calypso' && newDestination.select === '__new__'
      && newDestination.nameInput === 'Calypso' && newDestination.modeSelects === 0
      && newDestination.firstModeInput === 'No Load'
      && !/filing them under/.test(newDestination.warning),
    JSON.stringify(newDestination));

  await page.eval(`(() => {
    const select = document.querySelector('.iws-set-stage-eut-select');
    select.value = ${JSON.stringify(japanId)};
    select.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await sleep(250);

  // Assign the "Half Load" row to the existing "No Load" mode instead of typing it: the
  // picker is the point, and the resulting row joins the first test's second run.
  const assigned = await page.eval(`(() => {
    const row = document.querySelector('.iws-set-stage-test[data-test-index="1"]');
    const select = row.querySelector('.iws-set-stage-mode-select');
    const option = Array.from(select.options).find(item => item.textContent === 'No Load');
    select.value = option.value;
    select.dispatchEvent(new Event('change'));
    return {
      value: select.value,
      text: select.selectedOptions[0].textContent,
      inputHidden: row.querySelector('.iws-set-stage-mode input').style.display === 'none',
      merge: document.querySelector('.iws-set-stage-merge').textContent,
      sub: document.querySelector('.iws-set-stage-sub').textContent,
      commit: document.getElementById('iws-commit').textContent,
      targetHint: document.getElementById('iws-target-hint').textContent,
      warning: document.querySelector('.iws-set-stage-warn') ? document.querySelector('.iws-set-stage-warn').textContent : ''
    };
  })()`);
  check('an existing mode can be assigned with the picker, and its runs join the matching test',
    assigned.value !== '__new__' && assigned.text === 'No Load' && assigned.inputHidden === true
      && /No Load · Neutral/.test(assigned.merge)
      && /2 operating modes/.test(assigned.sub) && /3 tests/.test(assigned.sub)
      && /Import set — 4 files as 3 tests/.test(assigned.commit)
      && /Set: 3 tests/.test(assigned.targetHint)
      && /filing them under Calypso Japan/.test(assigned.warning),
    JSON.stringify(assigned));

  await page.eval(`document.getElementById('iws-commit').click()`);
  await sleep(1400);
  const filed = await page.eval(`(() => {
    const p = projectState.project;
    const eut = p.euts[${JSON.stringify(japanId)}];
    const tests = Object.values(p.tests).filter(test => test.eutId === eut.id);
    const graphs = Object.values(p.graphs).filter(graph => graph.testId && tests.some(test => test.id === graph.testId));
    const others = Object.values(p.tests).filter(test => test.eutId !== eut.id);
    return {
      euts: Object.keys(p.euts).length,
      identity: { name: eut.name, model: eut.model, serial: eut.serial, customer: eut.customer },
      modes: Object.values(p.modes).filter(mode => mode.eutId === eut.id).map(mode => mode.name),
      tests: tests.length,
      runs: tests.reduce((sum, test) => sum + test.runIds.length, 0),
      graphs: graphs.length,
      docEuts: Array.from(new Set(graphs.map(graph => graph.doc ? graph.doc.eut : ''))),
      otherTests: others.length,
      otherRuns: others.reduce((sum, test) => sum + test.runIds.length, 0)
    };
  })()`);
  check('the set lands under the existing EUT, and no second copy is created',
    filed.euts === 2 && filed.identity.name === 'Calypso Japan' && filed.identity.model === 'C-JP'
      && filed.identity.serial === 'C-JP-01' && filed.identity.customer === 'Northwind Japan',
    JSON.stringify({ euts: filed.euts, identity: filed.identity }));
  check('its modes and tests are the set\'s, with the existing mode reused and the new mode created',
    JSON.stringify(filed.modes) === JSON.stringify(['No Load', 'Full Load'])
      && filed.tests === 3 && filed.runs === 4,
    JSON.stringify({ modes: filed.modes, tests: filed.tests, runs: filed.runs }));
  check('the other EUT keeps its own tests and runs untouched',
    filed.otherTests === 4 && filed.otherRuns === 8,
    JSON.stringify({ tests: filed.otherTests, runs: filed.otherRuns }));
  check('the new views report the existing EUT',
    filed.graphs === 8 && JSON.stringify(filed.docEuts) === JSON.stringify(['Calypso Japan']),
    JSON.stringify({ graphs: filed.graphs, docEuts: filed.docEuts }));
  check('no page errors', page.errors.length === 0, JSON.stringify(page.errors.slice(0, 3)));

  await page.screenshot(process.env.SHOT || join(repo, 'analysis', 'auto-file-set.png'));
  await page.close();
} finally {
  await browser.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nauto-file set: ok');
