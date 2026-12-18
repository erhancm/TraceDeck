// End-to-end check of the Coverage overview: summary cards, EUT strip, and a matrix
// whose headers line up with the lanes each test type actually plans.
//
//   node tests/e2e/coverage-overview.e2e.mjs
//   PORT=8820 CDP_PORT=9420 SHOT=tests/e2e/.shots/coverage-overview.png node tests/e2e/coverage-overview.e2e.mjs
//
// The project is built through the real model helpers, then every assertion reads the
// rendered DOM or the matrix the app itself computed. No fixture markup is injected.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8820);
const CDP_PORT = Number(process.env.CDP_PORT || 9420);
const WIDTH = Number(process.env.WIDTH || 1500);
const HEIGHT = Number(process.env.HEIGHT || 1000);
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

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: [`--window-size=${WIDTH},${HEIGHT}`] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  await page.eval(`(() => {
    function makeGraph(id, testId, view, opts) {
      const o = opts || {};
      const lo = o.xMin == null ? 30 : o.xMin;
      const hi = o.xMax == null ? 1000 : o.xMax;
      const g = LDV.createGraphShape(id, id, { xMin: lo, xMax: hi, yMin: 0, yMax: 100 });
      g.testId = testId;
      g.viewKind = view;
      const freqs = [];
      const amps = [];
      const amp = o.amp == null ? 40 : o.amp;
      for (let i = 0; i <= 400; i++) {
        freqs.push(lo * Math.pow(hi / lo, i / 400));
        amps.push(amp + 2 * Math.sin(i / 11));
      }
      g.traces = [{ id: id + '-t', label: id + ' emission', hidden: false, freqs, amps }];
      g.limits = { 'limit-test': {
        label: 'Test limit', color: '#f97316', thickness: 2, data: [{ x: lo, y: 60 }, { x: hi, y: 60 }],
        defaultChecked: true,
      } };
      g.limitCheckedStates = { 'limit-test': true };
      projectState.project.graphs[id] = g;
      return g;
    }
    function addRun(test, views, date) {
      return LDV.addRun(projectState.project, test.id, { views: views, date: date });
    }
    const p = LDV.normalizeProjectShape({
      name: 'Coverage demo', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const a = LDV.addEut(p, { name: 'Vega L', serial: 'VL-042' });
    const standby = LDV.addMode(p, a.id, { name: 'Standby', condition: '120 V / 50 Hz' });
    const c11 = { standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 };
    const t1 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'CISPR 11 radiated', notes: 'R56 10 kΩ → 22 kΩ' }, c11));
    makeGraph('a-h', t1.id, 'horizontal', { amp: 40 });
    makeGraph('a-v', t1.id, 'vertical', { amp: 75 });
    addRun(t1, { horizontal: 'a-h', vertical: 'a-v' }, '2026-10-21T09:00:00.000Z');

    const ce = { standard: 'CISPR 11', rangeMin: 0.15, rangeMax: 30, category: 'conducted' };
    const t2 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'Conducted Line', conductor: 'L' }, ce));
    makeGraph('a-l-qp', t2.id, 'qp', { xMin: 0.15, xMax: 30, amp: 40 });
    addRun(t2, { qp: 'a-l-qp' }, '2026-10-22T09:00:00.000Z');

    const t3 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'Conducted Neutral', conductor: 'N' }, ce));
    makeGraph('a-n-qp', t3.id, 'qp', { xMin: 0.15, xMax: 30, amp: 75 });
    makeGraph('a-n-avg', t3.id, 'avg', { xMin: 0.15, xMax: 30, amp: 40 });
    addRun(t3, { qp: 'a-n-qp', avg: 'a-n-avg' }, '2026-10-23T09:00:00.000Z');

    const t4 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'Peak pre-scan', conductor: 'PE', expectedPols: ['PK'] }, ce));

    const b = LDV.addEut(p, { name: 'TraceDeck', serial: 'TD-7' });
    const idle = LDV.addMode(p, b.id, { name: 'Idle' });
    const t5 = LDV.addTest(p, Object.assign({ eutId: b.id, modeId: idle.id, name: 'CISPR 11 radiated' }, c11));
    makeGraph('b-v', t5.id, 'vertical', { amp: 40 });
    addRun(t5, { vertical: 'b-v' }, '2026-10-24T09:00:00.000Z');

    p.currentGraphId = 'a-h';
    tgResetForProject();
    loadGraphIntoUI('a-h');
    renderTabBar();
    tgRender();
    tgOpenCoverage();
    return { t1: t1.id, t4: t4.id };
  })()`);
  await sleep(300);

  const overview = await page.eval(`(() => {
    const cards = [...document.querySelectorAll('#tg-coverage-summary .tg-stat')];
    return {
      cards: cards.map(c => c.innerText.replace(/\\n/g, ' ').trim()),
      active: cards.filter(c => c.classList.contains('is-active')).map(c => c.dataset.tgCovStatus),
      euts: [...document.querySelectorAll('#tg-coverage-euts .tg-eut-card')].map(c => c.innerText.replace(/\\n/g, ' ').trim()),
      lede: document.getElementById('tg-cov-lede').innerText,
      showing: document.getElementById('tg-cov-showing').innerText,
      groups: [...document.querySelectorAll('#tg-matrix .tg-eutrow')].length,
    };
  })()`);
  check('the overview shows five status cards', overview.cards.length === 5, JSON.stringify(overview.cards));
  check('the lead card counts measured over planned', /6\/9\s+measured/.test(overview.cards[0]), overview.cards[0]);
  check('the failing card names the affected EUT', /2\s+failing/.test(overview.cards[1]) && /1 EUT affected/.test(overview.cards[1]), overview.cards[1]);
  check('the open card counts the planned-but-unrun lanes', /3\s+open/.test(overview.cards[2]), overview.cards[2]);
  check('the passing card counts the measured passes', /4\s+passing/.test(overview.cards[4]), overview.cards[4]);
  check('the campaign line summarises EUTs, modes, tests and planned lanes',
    /2 EUTs · 2 modes · 5 tests · 9 planned measurements/.test(overview.lede), overview.lede);
  check('the all-status card is the resting selection', overview.active.join(',') === '', JSON.stringify(overview.active));
  check('one EUT card per EUT, with its own coverage', overview.euts.length === 2
    && /Vega L/.test(overview.euts[0]) && /5\/7/.test(overview.euts[0])
    && /TraceDeck/.test(overview.euts[1]) && /1\/2/.test(overview.euts[1]), JSON.stringify(overview.euts));
  check('the matrix groups modes under both EUTs', overview.groups === 2, String(overview.groups));

  const matrix = await page.eval(`(() => {
    const heads = [...document.querySelectorAll('#tg-matrix th.tg-colhead')];
    const bands = [...document.querySelectorAll('#tg-matrix th.tg-catband')];
    const lanes = [...document.querySelectorAll('#tg-matrix tr.tg-subhead th')];
    const firstTestRow = document.querySelector('#tg-matrix tr.tg-rowtest');
    return {
      heads: heads.map(th => ({ text: th.textContent, span: th.colSpan })),
      bands: bands.map(th => th.textContent),
      lanes: lanes.map(th => th.textContent),
      spanSum: heads.reduce((n, th) => n + th.colSpan, 0),
      testRowCells: firstTestRow ? [...firstTestRow.children].reduce((n, el) => n + (el.colSpan || 1), 0) : 0,
      modeHeads: [...document.querySelectorAll('#tg-matrix tr.tg-modehead')].map(tr => tr.innerText.replace(/\\n/g, ' ').trim()),
      testRows: [...document.querySelectorAll('#tg-matrix tr.tg-rowtest')].map(tr => tr.innerText.replace(/\\n/g, ' ').trim()),
      conductorBadges: [...document.querySelectorAll('#tg-matrix th.tg-colhead .tg-conductor')].map(el => el.textContent),
      scopeCounts: [...document.querySelectorAll('[data-tg-cov-scope-count]')].map(el => el.textContent),
    };
  })()`);
  check('the coverage matrix titles each category above its columns',
    matrix.bands.length === 2 && /Radiated/.test(matrix.bands[0]) && /dBµV\/m/.test(matrix.bands[0])
      && /Conducted/.test(matrix.bands[1]) && /dBµV/.test(matrix.bands[1]),
    JSON.stringify(matrix.bands));
  check('the scope counts test types, not measurements', matrix.scopeCounts.join(',') === '4,1,3',
    JSON.stringify(matrix.scopeCounts));
  check('a conducted column is one test type per conductor, each naming L/N/PE',
    matrix.heads.length === 4
      && /CISPR 11/.test(matrix.heads[1].text) && /L/.test(matrix.heads[1].text)
      && /N/.test(matrix.heads[2].text) && /PE/.test(matrix.heads[3].text),
    JSON.stringify(matrix.heads.map(h => h.text)));
  check('a QP/Average test opens two lanes, not a Peak lane it never planned',
    matrix.heads[1].span === 2 && matrix.heads[2].span === 2, JSON.stringify(matrix.heads));
  check('a peak-only test opens just the Peak lane',
    matrix.heads[3].span === 1 && matrix.lanes.filter(l => l === 'PK').length === 1, JSON.stringify(matrix.heads[3]));
  check('every mode is a group header and every test is its own row',
    matrix.modeHeads.length === 2 && matrix.testRows.length === 5
      && /Standby/.test(matrix.modeHeads[0]) && /4 tests/.test(matrix.modeHeads[0])
      && /TraceDeck|Idle/.test(matrix.modeHeads[1]),
    JSON.stringify({ modeHeads: matrix.modeHeads, testRows: matrix.testRows.length }));
  check('each test row spans the header lane for lane',
    matrix.spanSum === matrix.lanes.length && matrix.testRowCells === matrix.lanes.length + 1,
    JSON.stringify({ spanSum: matrix.spanSum, lanes: matrix.lanes.length, testRowCells: matrix.testRowCells }));
  check('the test row carries the test and its change note',
    /CISPR 11 radiated/.test(matrix.testRows[0]) && /R56 10 kΩ/.test(matrix.testRows[0]),
    matrix.testRows[0]);
  check('the conductor badges are short, readable codes', matrix.conductorBadges.join(',') === 'L,N,PE',
    JSON.stringify(matrix.conductorBadges));

  // --- the scope switch scopes the matrix and the summary -------------------
  await page.eval("document.querySelector('[data-tg-cov-scope=\"radiated\"]').click()");
  await sleep(200);
  const radiatedScope = await page.eval(`(() => ({
    heads: document.querySelectorAll('#tg-matrix th.tg-colhead').length,
    bands: [...document.querySelectorAll('#tg-matrix th.tg-catband')].map(th => th.textContent),
    lede: document.getElementById('tg-cov-lede').innerText,
    cards: [...document.querySelectorAll('#tg-coverage-summary .tg-stat')].map(c => c.innerText.replace(/\\n/g, ' ')),
    showing: document.getElementById('tg-cov-showing').innerText,
    clearHidden: document.getElementById('tg-cov-clear').hidden,
    active: document.querySelector('.tg-scope-btn.is-active').dataset.tgCovScope,
  }))()`);
  check('Radiated scope leaves one test type and one band',
    radiatedScope.heads === 1 && radiatedScope.bands.length === 1 && /Radiated/.test(radiatedScope.bands[0])
      && radiatedScope.active === 'radiated', JSON.stringify(radiatedScope));
  check('Radiated scope scopes the summary to radiated measurements',
    /3\/4\s+measured/.test(radiatedScope.cards[0]) && /1\s+failing/.test(radiatedScope.cards[1])
      && /1\s+open/.test(radiatedScope.cards[2]) && /2\s+passing/.test(radiatedScope.cards[4])
      && /RADIATED/i.test(radiatedScope.lede) && /2 tests · 4 planned measurements/.test(radiatedScope.lede),
    JSON.stringify({ cards: radiatedScope.cards, lede: radiatedScope.lede }));
  check('the toolbar names the scope and Clear filters is offered',
    /Radiated only/.test(radiatedScope.showing) && radiatedScope.clearHidden === false,
    JSON.stringify({ showing: radiatedScope.showing, clearHidden: radiatedScope.clearHidden }));

  await page.eval("document.querySelector('[data-tg-cov-scope=\"conducted\"]').click()");
  await sleep(200);
  const conductedScope = await page.eval(`(() => ({
    heads: document.querySelectorAll('#tg-matrix th.tg-colhead').length,
    lede: document.getElementById('tg-cov-lede').innerText,
    card: document.querySelector('#tg-coverage-summary .tg-stat').innerText.replace(/\\n/g, ' '),
    allLabel: document.getElementById('tg-cov-standard').options[0].textContent,
    bands: [...document.querySelectorAll('#tg-matrix th.tg-catband')].map(th => th.textContent),
  }))()`);
  check('Conducted scope leaves the three conductor columns and scopes the summary',
    conductedScope.heads === 3 && /Conducted/.test(conductedScope.bands[0])
      && /3\/5\s+measured/.test(conductedScope.card)
      && /CONDUCTED/i.test(conductedScope.lede) && /3 tests · 5 planned measurements/.test(conductedScope.lede)
      && conductedScope.allLabel === 'All conducted test types', JSON.stringify(conductedScope));

  await page.eval("document.querySelector('[data-tg-cov-scope=\"all\"]').click()");
  await sleep(200);
  check('All restores the whole campaign', await page.eval(
    "document.querySelectorAll('#tg-matrix th.tg-colhead').length === 4"
    + " && document.querySelectorAll('#tg-matrix th.tg-catband').length === 2"
    + " && /5 tests · 9 planned measurements/.test(document.getElementById('tg-cov-lede').innerText)",
  ));

  // --- the three header rows stay stacked while the matrix scrolls ----------
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1200, height: 300, deviceScaleFactor: 1, mobile: false,
  });
  await sleep(200);
  const sticky = await page.eval(`(() => {
    const wrap = document.querySelector('.tg-matrix-wrap');
    wrap.scrollTop = 80;
    const top = (sel) => {
      const el = document.querySelector(sel);
      return el ? Math.round(el.getBoundingClientRect().top - wrap.getBoundingClientRect().top) : null;
    };
    return {
      band: top('.tg-cathead .tg-catband'),
      col: top('.tg-colrow .tg-colhead'),
      lane: top('.tg-subhead .tg-lane'),
      scrollTop: wrap.scrollTop,
    };
  })()`);
  check('the band, test type and lane rows stay stacked as one header',
    sticky.scrollTop > 0 && sticky.band <= 2 && sticky.col >= 18 && sticky.lane > sticky.col,
    JSON.stringify(sticky));
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await sleep(200);

  const cellText = await page.eval(`(() => {
    const cell = document.querySelector('#tg-matrix .tg-cell[data-tg-cell-view="horizontal"]');
    const fail = document.querySelector('#tg-matrix .tg-cell[data-tg-cell-view="vertical"]');
    return { pass: cell.innerText, fail: fail.innerText };
  })()`);
  check('a pass cell names the status and its one margin', /Pass/.test(cellText.pass)
    && /\+[0-9]+\.\d dB/.test(cellText.pass)
    && (cellText.pass.match(/\.\d dB/g) || []).length === 1, JSON.stringify(cellText.pass));
  check('a fail cell names the overshoot once', /Fail/.test(cellText.fail)
    && /\d+\.\d dB over/.test(cellText.fail)
    && (cellText.fail.match(/dB over/g) || []).length === 1, JSON.stringify(cellText.fail));

  // --- the status cards are the filter -------------------------------------
  await page.eval("document.querySelector('[data-tg-cov-status=\"fail\"]').click()");
  await sleep(200);
  const filtered = await page.eval(`(() => ({
    active: document.querySelector('[data-tg-cov-status="fail"]').classList.contains('is-active'),
    groups: document.querySelectorAll('#tg-matrix .tg-eutrow').length,
    modeHeads: document.querySelectorAll('#tg-matrix tr.tg-modehead').length,
    testRows: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
    testNames: [...document.querySelectorAll('#tg-matrix tr.tg-rowtest .tg-rowtest-title')].map(el => el.textContent),
    modeCounts: [...document.querySelectorAll('#tg-matrix tr.tg-modehead .tg-mode-count')].map(el => el.textContent),
    shown: document.getElementById('tg-cov-showing').innerText,
    clearHidden: document.getElementById('tg-cov-clear').hidden,
  }))()`);
  check('clicking a status card filters the matrix and marks it active', filtered.active && filtered.groups === 1,
    JSON.stringify(filtered));
  check('the filtered matrix hides the tests that do not match',
    filtered.testRows === 2 && filtered.modeHeads === 1
      && filtered.testNames.join(',') === 'CISPR 11 radiated,Conducted Neutral'
      && /2 of 4 tests/.test(filtered.modeCounts[0]),
    JSON.stringify(filtered));
  check('the toolbar says what is being shown', /Failing/.test(filtered.shown) && /1 of 2 modes/.test(filtered.shown), filtered.shown);
  check('a filtered view offers Clear filters', filtered.clearHidden === false);

  await page.click('#tg-cov-clear');
  await sleep(200);
  check('Clear filters restores the whole campaign', await page.eval(
    "document.querySelectorAll('#tg-matrix .tg-eutrow').length === 2"
    + " && document.getElementById('tg-cov-clear').hidden"
    + " && !document.querySelector('[data-tg-cov-status=\"fail\"]').classList.contains('is-active')",
  ));

  // --- EUT cards are the second filter -------------------------------------
  await page.eval("document.querySelectorAll('[data-tg-cov-eut]')[1].click()");
  await sleep(200);
  const eutFiltered = await page.eval(`(() => ({
    groups: document.querySelectorAll('#tg-matrix .tg-eutrow').length,
    name: (document.querySelector('#tg-matrix .tg-eutrow') || {}).innerText || '',
    active: document.querySelectorAll('[data-tg-cov-eut]')[1].classList.contains('is-active'),
  }))()`);
  check('clicking an EUT card focuses that EUT', eutFiltered.groups === 1 && /TraceDeck/.test(eutFiltered.name) && eutFiltered.active,
    JSON.stringify(eutFiltered));
  await page.eval("document.querySelectorAll('[data-tg-cov-eut]')[1].click()");
  await sleep(200);

  // --- search, inspect, close ----------------------------------------------
  await page.fill('#tg-cov-search', 'Neutral');
  await sleep(200);
  check('search by test name keeps only the matching mode', await page.eval(
    "document.querySelectorAll('#tg-matrix .tg-eutrow').length === 1"
    + " && /Vega L/.test(document.querySelector('#tg-matrix .tg-eutrow').innerText)",
  ));
  await page.fill('#tg-cov-search', '');
  await sleep(200);
  await page.fill('#tg-cov-search', '22 kΩ');
  await sleep(200);
  check('search reaches a test note, not only its name', await page.eval(
    "document.querySelectorAll('#tg-matrix .tg-eutrow').length === 1"
    + " && document.querySelectorAll('#tg-matrix .tg-rowtest').length === 1"
    + " && /R56 10 kΩ/.test(document.querySelector('#tg-matrix .tg-rowtest').innerText)",
  ), await page.eval("document.getElementById('tg-cov-showing').innerText"));
  await page.fill('#tg-cov-search', '');
  await sleep(200);

  await page.eval("document.querySelector('#tg-matrix .tg-cell[data-tg-cell-view=\"horizontal\"]').click()");
  await sleep(200);
  const detail = await page.eval(`(() => {
    const body = document.querySelector('.tg-coverage-body');
    const el = document.getElementById('tg-cell-detail');
    return {
      open: body.classList.contains('has-detail'),
      text: el.innerText,
      run: /Latest run/.test(el.innerText),
      close: !!el.querySelector('[data-tg-detail-close]'),
    };
  })()`);
  check('clicking a cell opens its inspector', detail.open && /CISPR 11 radiated/.test(detail.text) && detail.close, detail.text.slice(0, 180));
  check('the inspector names the view, status, margin and latest run',
    /Horizontal/.test(detail.text) && /Pass/.test(detail.text) && /\+[0-9]+\.\d dB/.test(detail.text) && detail.run,
    detail.text.slice(0, 240));

  await page.click('#tg-cell-detail [data-tg-detail-close]');
  await sleep(200);
  check('closing the inspector gives the matrix its full width back', await page.eval(
    "!document.querySelector('.tg-coverage-body').classList.contains('has-detail')"
    + " && getComputedStyle(document.getElementById('tg-cell-detail')).display === 'none'",
  ));

  // --- a missing test type is a quiet planning affordance -------------------
  const missing = await page.eval(`(() => {
    const cell = document.querySelector('#tg-matrix td.tg-missing');
    const add = cell && cell.querySelector('[data-tg-add-cell]');
    return {
      count: document.querySelectorAll('#tg-matrix td.tg-missing').length,
      colspan: cell ? cell.colSpan : 0,
      hasAdd: !!add,
      addText: add ? add.textContent : '',
      addHidden: add ? add.hidden : true,
      visible: add ? getComputedStyle(add).opacity : '',
    };
  })()`);
  check('a mode without a test type gets one quiet, spanning add cell', missing.count > 0 && missing.colspan >= 1 && missing.hasAdd,
    JSON.stringify(missing));
  check('the add button stays out of the way until its cell is hovered', missing.visible === '0',
    JSON.stringify({ text: missing.addText, visible: missing.visible }));

  // --- modes collapse from their headers, and the top buttons do all --------
  const collapsedInitial = await page.eval(`(() => ({
    expandDisabled: document.getElementById('tg-expand-all').disabled,
    collapseDisabled: document.getElementById('tg-collapse-all').disabled,
    modes: document.querySelectorAll('#tg-matrix tr.tg-modehead [data-tg-mode-toggle]').length,
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
  }))()`);
  check('the mode controls start expanded with only Collapse all available',
    collapsedInitial.modes === 2 && collapsedInitial.tests === 5
      && collapsedInitial.expandDisabled && !collapsedInitial.collapseDisabled,
    JSON.stringify(collapsedInitial));

  await page.eval("document.querySelectorAll('#tg-matrix tr.tg-modehead [data-tg-mode-toggle]')[0].click()");
  await sleep(200);
  const collapsedOne = await page.eval(`(() => {
    const first = document.querySelector('#tg-matrix tr.tg-modehead [data-tg-mode-toggle]');
    return {
      expanded: first.getAttribute('aria-expanded'),
      tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
      modes: document.querySelectorAll('#tg-matrix tr.tg-modehead').length,
      badges: [...first.querySelectorAll('.tg-mode-badge')].map(el => el.textContent),
      body: first.innerText.replace(/\\n/g, ' '),
      expandDisabled: document.getElementById('tg-expand-all').disabled,
    };
  })()`);
  check('one mode header collapses only its own test rows',
    collapsedOne.expanded === 'false' && collapsedOne.modes === 2 && collapsedOne.tests === 1
      && collapsedOne.badges.length > 0 && /4 tests/.test(collapsedOne.body) && !collapsedOne.expandDisabled,
    JSON.stringify(collapsedOne));
  if (process.env.SHOT_COLLAPSED_ONE) await page.screenshot(process.env.SHOT_COLLAPSED_ONE);

  await page.click('#tg-collapse-all');
  await sleep(200);
  const allCollapsed = await page.eval(`(() => ({
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
    modes: document.querySelectorAll('#tg-matrix tr.tg-modehead').length,
    open: document.querySelectorAll('#tg-matrix [data-tg-mode-toggle][aria-expanded="true"]').length,
    expandDisabled: document.getElementById('tg-expand-all').disabled,
    collapseDisabled: document.getElementById('tg-collapse-all').disabled,
    badges: [...document.querySelectorAll('#tg-matrix .tg-mode-badge')].map(el => el.textContent),
  }))()`);
  check('Collapse all leaves the mode headers and their status badges',
    allCollapsed.tests === 0 && allCollapsed.modes === 2 && allCollapsed.open === 0
      && !allCollapsed.expandDisabled && allCollapsed.collapseDisabled && allCollapsed.badges.length > 0,
    JSON.stringify(allCollapsed));
  if (process.env.SHOT_COLLAPSED) await page.screenshot(process.env.SHOT_COLLAPSED);

  await page.click('#tg-expand-all');
  await sleep(200);
  check('Expand all restores every test row', await page.eval(
    "document.querySelectorAll('#tg-matrix tr.tg-rowtest').length === 5"
    + " && document.querySelectorAll('#tg-matrix [data-tg-mode-toggle][aria-expanded=\"false\"]').length === 0"
    + " && document.getElementById('tg-expand-all').disabled",
  ));
  await page.eval("document.querySelector('#tg-matrix .tg-eutrow').click()");
  await sleep(200);
  check('an EUT header still collapses its mode groups', await page.eval(
    "document.querySelectorAll('#tg-matrix tr.tg-modehead').length === 1"
    + " && document.querySelectorAll('#tg-matrix tr.tg-rowtest').length === 1"
    + " && /Idle|TraceDeck/.test(document.querySelector('#tg-matrix tr.tg-modehead').innerText)",
  ), await page.eval("document.querySelectorAll('#tg-matrix tr.tg-modehead').length + ' modes / '"
    + " + document.querySelectorAll('#tg-matrix tr.tg-rowtest').length + ' tests'"));
  await page.eval("document.querySelector('#tg-matrix .tg-eutrow').click()");
  await sleep(200);
  check('expanding the EUT brings its tests back', await page.eval(
    "document.querySelectorAll('#tg-matrix tr.tg-modehead').length === 2"
    + " && document.querySelectorAll('#tg-matrix tr.tg-rowtest').length === 5",
  ));

  if (process.env.SHOT) await page.screenshot(process.env.SHOT);
  if (process.env.DARK) {
    await page.eval('applyTheme("dark")');
    await sleep(150);
    if (process.env.SHOT_DARK) await page.screenshot(process.env.SHOT_DARK);
  }
  check('no uncaught page errors', page.errors.length === 0, JSON.stringify(page.errors));
} finally {
  await browser?.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} coverage-overview check(s) failed`);
  process.exit(1);
}
console.log('\nall coverage-overview checks passed');
