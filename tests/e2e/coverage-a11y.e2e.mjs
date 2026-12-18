// Browser walkthrough of the Coverage view's accessibility: the matrix table
// semantics (caption name, column/row header scoping, cell headers attributes),
// keyboard operation of the EUT and mode group toggles, opening the cell-detail
// inspector from the keyboard and returning focus when it closes, the filter and
// compare controls' accessible names, and focus staying on the control that was
// operated after each re-render.
//
//   node tests/e2e/coverage-a11y.e2e.mjs
//   PORT=8860 CDP_PORT=9460 node tests/e2e/coverage-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8860);
const CDP_PORT = Number(process.env.CDP_PORT || 9460);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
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

async function press(page, key, code, keyCode, { shift = false } = {}) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  const base = {
    key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
    modifiers: shift ? 8 : 0,
  };
  if (text) {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text });
  } else {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
  }
  await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  await sleep(140);
}

const HELPERS = `(() => {
  const visible = (el) => el.getClientRects().length > 0;
  const nameOf = (el) => {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      return lb.split(/\\s+/).map(function (id) {
        const n = document.getElementById(id);
        return n ? (n.textContent || '').trim() : '';
      }).filter(Boolean).join(' ').trim();
    }
    const al = el.getAttribute('aria-label');
    if (al) return al.trim();
    if (el.labels && el.labels.length) return el.labels[0].textContent.trim();
    const txt = (el.textContent || '').trim();
    if (txt) return txt;
    return (el.getAttribute('title') || '').trim();
  };
  const desc = (el) => {
    if (!el) return 'BODY';
    const d = Object.assign({}, el.dataset);
    return el.tagName + '|' + (el.id || '') + '|' + JSON.stringify(d).slice(0, 110)
      + '|' + nameOf(el).slice(0, 48);
  };
  window.__covA11y = {
    active() {
      const a = document.activeElement;
      return {
        tag: a ? a.tagName : null, id: a ? a.id : null,
        dataset: a ? Object.assign({}, a.dataset) : {},
        name: a ? nameOf(a) : '',
        inDetail: !!(a && document.getElementById('tg-cell-detail').contains(a)),
        desc: desc(a),
      };
    },
    focus(selector) {
      const el = document.querySelector(selector);
      if (!el) return false;
      el.focus();
      return document.activeElement === el;
    },
    controls() {
      const card = document.getElementById('tg-coverage-card');
      const bad = [];
      let count = 0;
      for (const el of card.querySelectorAll('button, select, input, textarea, [role="button"]')) {
        if (el.type === 'hidden' || !visible(el)) continue;
        count++;
        const name = nameOf(el);
        if (!name || /^[↑↓✕×✓▸▾＋+]{1,2}$/.test(name)) {
          bad.push((el.tagName + (el.id ? '#' + el.id : '')).slice(0, 30) + '=' + JSON.stringify(name));
        }
      }
      return { count, bad };
    },
    tabbables() {
      const card = document.getElementById('tg-coverage-card');
      return Array.from(card.querySelectorAll(
        'button:not([disabled]), select:not([disabled]), input:not([disabled]):not([type="hidden"]), [tabindex]:not([tabindex="-1"])'))
        .filter(function (el) {
          if (!visible(el)) return false;
          if (el.tagName === 'INPUT' && el.type === 'radio' && !el.checked) return false;
          return true;
        })
        .map(desc);
    },
    table() {
      const table = document.getElementById('tg-matrix');
      const ids = new Set(Array.from(table.querySelectorAll('[id]')).map(function (e) { return e.id; }));
      const cells = Array.from(table.querySelectorAll('td.tg-cell'));
      const missingHeaders = [];
      for (const cell of cells) {
        const hrefs = (cell.getAttribute('headers') || '').split(/\\s+/).filter(Boolean);
        if (hrefs.length !== 5 || hrefs.some(function (id) { return !ids.has(id); })) {
          missingHeaders.push(cell.dataset.tgCell + '/' + cell.dataset.tgCellView);
        }
      }
      const lane = Array.from(table.querySelectorAll('th.tg-lane')).map(function (th) {
        return { id: th.id, scope: th.getAttribute('scope'), text: th.textContent };
      });
      const cols = Array.from(table.querySelectorAll('th.tg-colhead')).map(function (th) {
        return { id: th.id, scope: th.getAttribute('scope') };
      });
      const bands = Array.from(table.querySelectorAll('th.tg-catband')).map(function (th) {
        return th.getAttribute('scope');
      });
      const corner = table.querySelector('th.tg-corner');
      const eutTh = table.querySelector('tr.tg-eutrow th');
      const eutBtn = table.querySelector('[data-tg-eut-toggle]');
      const modes = Array.from(table.querySelectorAll('[data-tg-mode-toggle]')).map(function (b) {
        return {
          id: b.dataset.tgModeToggle, expanded: b.getAttribute('aria-expanded'),
          controls: (b.getAttribute('aria-controls') || '').split(/\\s+/).filter(Boolean),
          controlsAllExist: (b.getAttribute('aria-controls') || '').split(/\\s+/).filter(Boolean)
            .every(function (id) { return ids.has(id); }),
          name: nameOf(b),
        };
      });
      const firstCell = cells[0];
      return {
        label: table.getAttribute('aria-label'),
        cornerScope: corner && corner.getAttribute('scope'),
        bands: bands, cols: cols, lanes: lane,
        eutThId: eutTh && eutTh.id,
        eutButton: eutBtn ? {
          expanded: eutBtn.getAttribute('aria-expanded'),
          tag: eutBtn.tagName,
          name: nameOf(eutBtn),
          insideTh: eutTh.contains(eutBtn),
        } : null,
        modes: modes,
        cellCount: cells.length,
        missingHeaders: missingHeaders,
        cellHeaders: firstCell ? firstCell.getAttribute('headers') : null,
        cellLabel: firstCell ? firstCell.getAttribute('aria-label') : null,
        cellTabindex: firstCell ? firstCell.getAttribute('tabindex') : null,
      };
    },
    detail() {
      const el = document.getElementById('tg-cell-detail');
      return {
        open: document.querySelector('.tg-coverage-body').classList.contains('has-detail'),
        label: el.getAttribute('aria-label'),
        tabindex: el.getAttribute('tabindex'),
        text: el.innerText.slice(0, 260),
        buttons: Array.from(el.querySelectorAll('button')).map(function (b) {
          return {
            key: (b.dataset.tgDetailClose ? 'close' : '') + (b.dataset.tgDetailCompare ? 'compare' : '')
              + (b.dataset.tgDetailOpen ? 'open' : '') + (b.dataset.tgDetailRuns ? 'runs' : '')
              + (b.dataset.tgDetailImport ? 'import' : '') + (b.dataset.tgCompareMini ? 'mini' : ''),
            name: nameOf(b),
            pressed: b.getAttribute('aria-pressed'),
          };
        }),
      };
    },
    tray() {
      const tray = document.getElementById('tg-compare-tray');
      return {
        hidden: tray.hidden,
        chips: Array.from(document.querySelectorAll('#tg-compare-chips .tg-compare-chip')).map(function (c) {
          const b = c.querySelector('[data-tg-compare-remove]');
          return { text: c.innerText.replace(/\\s+/g, ' ').trim(), removeName: b ? nameOf(b) : '', aria: b ? b.getAttribute('aria-label') : '' };
        }),
        compareName: nameOf(document.getElementById('tg-compare-run')),
        clearDisabled: document.getElementById('tg-compare-clear').disabled,
      };
    },
  };
  return true;
})()`;

const server_url = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(server_url, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(server_url, { waitMs: 1500 });
  await page.eval(HELPERS);

  await page.eval(`(() => {
    function makeGraph(id, testId, view, opts) {
      const o = opts || {};
      const lo = o.xMin == null ? 30 : o.xMin;
      const hi = o.xMax == null ? 1000 : o.xMax;
      const g = LDV.createGraphShape(id, id, { xMin: lo, xMax: hi, yMin: 0, yMax: 100 });
      g.testId = testId;
      g.viewKind = view;
      const freqs = [], amps = [];
      const amp = o.amp == null ? 40 : o.amp;
      for (let i = 0; i <= 400; i++) {
        freqs.push(lo * Math.pow(hi / lo, i / 400));
        amps.push(amp + 2 * Math.sin(i / 11));
      }
      g.traces = [{ id: id + '-t', label: id + ' emission', hidden: false, freqs, amps }];
      g.limits = { 'limit-test': { label: 'Test limit', color: '#f97316', thickness: 2, data: [{ x: lo, y: 60 }, { x: hi, y: 60 }], defaultChecked: true } };
      g.limitCheckedStates = { 'limit-test': true };
      projectState.project.graphs[id] = g;
      return g;
    }
    function addRun(test, views, date) {
      return LDV.addRun(projectState.project, test.id, { views: views, date: date });
    }
    const p = LDV.normalizeProjectShape({
      name: 'Coverage a11y', currentGraphId: 'a-h', graphs: {},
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
    window.__ids = { t1: t1.id, t3: t3.id, t4: t4.id, a: a.id, b: b.id, standby: standby.id, idle: idle.id };
    return true;
  })()`);
  await sleep(250);

  // Open Coverage from the keyboard, from the context-strip button.
  const opened = await page.eval(`(() => {
    const b = document.getElementById('tg-coverage-open-strip');
    b.focus();
    return document.activeElement === b;
  })()`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  check('Enter on Coverage… opens the Coverage card from the keyboard',
    opened && await page.eval("!document.getElementById('tg-coverage-card').hidden && document.querySelectorAll('#tg-matrix td.tg-cell').length > 0"));

  const sem = await page.eval('window.__covA11y.table()');
  check('the matrix table has an accessible name', sem.label === 'Campaign coverage matrix', String(sem.label));
  check('the column header stack scopes band, test type and lane headers',
    sem.cornerScope === 'col' && sem.bands.length === 2 && sem.bands.every((s) => s === 'colgroup')
      && sem.cols.length === 4 && sem.cols.every((c) => c.scope === 'col' && /^tg-cov-col-\d+$/.test(c.id))
      && sem.lanes.length === 7 && sem.lanes.every((l) => l.scope === 'col' && /^tg-cov-lane-/.test(l.id)),
    JSON.stringify({ corner: sem.cornerScope, bands: sem.bands, cols: sem.cols, lanes: sem.lanes.length }));
  check('the EUT group heading is a real focusable button with its own th id and aria-expanded',
    sem.eutThId === 'tg-cov-eut-' + await page.eval('window.__ids.a')
      && sem.eutButton && sem.eutButton.tag === 'BUTTON' && sem.eutButton.insideTh
      && sem.eutButton.expanded === 'true' && /^Collapse EUT Vega L — /.test(sem.eutButton.name),
    JSON.stringify(sem.eutButton));
  check('each mode toggle names what it controls and every controlled row exists',
    sem.modes.length === 2 && sem.modes.every((m) => m.controls.length >= 2 && m.controlsAllExist)
      && /Standby/.test(sem.modes[0].name),
    JSON.stringify(sem.modes));
  check('every status cell points its headers at the EUT, mode, test, column and lane header cells',
    sem.cellCount > 0 && sem.missingHeaders.length === 0 && sem.cellHeaders.split(' ').length === 5,
    JSON.stringify({ cells: sem.cellCount, missing: sem.missingHeaders, headers: sem.cellHeaders }));
  check('each cell exposes its full status as an accessible name and stays in the tab order',
    /^Vega L \/ Standby \/ CISPR 11 radiated \/ Horizontal — /.test(sem.cellLabel || '')
      && sem.cellTabindex === '0',
    String(sem.cellLabel));

  // Every visible control in the card has a real name.
  const controls = await page.eval('window.__covA11y.controls()');
  check('every visible Coverage control has a meaningful accessible name', controls.bad.length === 0,
    controls.count + ' controls; ' + JSON.stringify(controls.bad));
  const stdName = await page.eval("(document.getElementById('tg-cov-standard').getAttribute('aria-label') || '')");
  check('the test-type filter select is labelled, not title-only', stdName === 'Filter by test type', stdName);

  // --- EUT toggle from the keyboard ----------------------------------------
  const eutFocus = await page.eval("window.__covA11y.focus('#tg-matrix [data-tg-eut-toggle]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const eutCollapsed = await page.eval(`(() => {
    const btn = document.querySelector('#tg-matrix [data-tg-eut-toggle]');
    const a = window.__covA11y.active();
    return {
      expanded: btn.getAttribute('aria-expanded'),
      name: btn.getAttribute('aria-label'),
      rows: document.querySelectorAll('#tg-matrix tr.tg-modehead').length,
      activeToggle: a.dataset.tgEutToggle || '',
      activeTag: a.tag,
    };
  })()`);
  check('Enter on an EUT heading collapses its modes and keeps focus on that heading',
    eutFocus && eutCollapsed.expanded === 'false' && eutCollapsed.rows === 1
      && eutCollapsed.activeTag === 'BUTTON' && !!eutCollapsed.activeToggle
      && /^Expand EUT Vega L/.test(eutCollapsed.name),
    JSON.stringify(eutCollapsed));
  await press(page, ' ', 'Space', 32);
  await sleep(200);
  const eutExpanded = await page.eval(`(() => {
    const btn = document.querySelector('#tg-matrix [data-tg-eut-toggle]');
    const a = window.__covA11y.active();
    return { expanded: btn.getAttribute('aria-expanded'), rows: document.querySelectorAll('#tg-matrix tr.tg-modehead').length, activeToggle: a.dataset.tgEutToggle || '' };
  })()`);
  check('Space expands the EUT again and returns focus to the heading',
    eutExpanded.expanded === 'true' && eutExpanded.rows === 2 && !!eutExpanded.activeToggle,
    JSON.stringify(eutExpanded));

  // --- mode toggle from the keyboard ---------------------------------------
  const modeBefore = await page.eval(`(() => {
    const btn = document.querySelector('#tg-matrix [data-tg-mode-toggle]');
    const ids = new Set(Array.from(document.querySelectorAll('#tg-matrix [id]')).map((e) => e.id));
    const controls = (btn.getAttribute('aria-controls') || '').split(/\\s+/).filter(Boolean);
    return { controls, ok: controls.length === 4 && controls.every((id) => ids.has(id)) };
  })()`);
  await page.eval("window.__covA11y.focus('#tg-matrix [data-tg-mode-toggle]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const modeCollapsed = await page.eval(`(() => {
    const btn = document.querySelector('#tg-matrix [data-tg-mode-toggle]');
    const a = window.__covA11y.active();
    return {
      expanded: btn.getAttribute('aria-expanded'),
      tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
      activeMode: a.dataset.tgModeToggle || '',
      controls: (btn.getAttribute('aria-controls') || ''),
    };
  })()`);
  check('the expanded mode toggle points aria-controls at its own test rows',
    modeBefore.ok && modeBefore.controls.length === 4 && modeBefore.controls.every((id) => /^tg-cov-test-/.test(id)),
    JSON.stringify(modeBefore));
  check('Enter on a mode toggle collapses its tests and keeps focus on the same mode toggle',
    modeCollapsed.expanded === 'false' && modeCollapsed.tests === 1 && !!modeCollapsed.activeMode
      && !/tg-cov-gap-/.test(modeCollapsed.controls),
    JSON.stringify(modeCollapsed));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  check('Enter on the mode toggle expands its tests again with focus retained',
    await page.eval(`(() => {
      const btn = document.querySelector('#tg-matrix [data-tg-mode-toggle]');
      return btn.getAttribute('aria-expanded') === 'true'
        && document.querySelectorAll('#tg-matrix tr.tg-rowtest').length === 5
        && !!window.__covA11y.active().dataset.tgModeToggle;
    })()`));

  // --- cell opens the detail inspector, Escape returns focus ----------------
  await page.eval("window.__covA11y.focus('#tg-matrix td.tg-cell[data-tg-cell-view=\"horizontal\"]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const detailOpen = await page.eval('window.__covA11y.detail()');
  const activeAfterOpen = await page.eval('window.__covA11y.active()');
  check('Enter on a cell opens the detail inspector and moves focus into it',
    detailOpen.open && activeAfterOpen.id === 'tg-cell-detail',
    JSON.stringify({ open: detailOpen.open, active: activeAfterOpen.id }));
  check('the inspector is a focusable named region that names its test and view',
    detailOpen.tabindex === '-1' && detailOpen.label === 'Cell detail: CISPR 11 radiated — Horizontal',
    String(detailOpen.label));
  const actionNames = detailOpen.buttons.map((b) => b.key + '=' + b.name);
  check('every inspector action has a meaningful name and its close button comes first',
    detailOpen.buttons.length >= 5 && detailOpen.buttons[0].key.indexOf('close') === 0
      && detailOpen.buttons.every((b) => b.name.length > 2)
      && /In comparison|Compare/.test(detailOpen.buttons.find((b) => b.key.indexOf('compare') === 0).name),
    JSON.stringify(actionNames));
  check('the inspector compare action reports its pressed state',
    detailOpen.buttons.find((b) => b.key.indexOf('compare') === 0).pressed === 'false',
    JSON.stringify(detailOpen.buttons.map((b) => b.key + ':' + b.pressed)));

  // Tab from the panel reaches its close button, then its actions.
  await press(page, 'Tab', 'Tab', 9);
  const tabbed = await page.eval('window.__covA11y.active()');
  check('Tab from the inspector panel lands on its close button', !!tabbed.dataset.tgDetailClose && tabbed.inDetail,
    JSON.stringify(tabbed.dataset));
  const tabOrderDetail = [];
  for (let i = 0; i < 4; i++) {
    await press(page, 'Tab', 'Tab', 9);
    tabOrderDetail.push(await page.eval('window.__covA11y.active()'));
  }
  check('Tab then walks the inspector actions in order (compare, open, runs, import)',
    tabOrderDetail[0].dataset.tgDetailCompare !== undefined
      && tabOrderDetail[1].dataset.tgDetailOpen !== undefined
      && tabOrderDetail[2].dataset.tgDetailRuns !== undefined
      && tabOrderDetail[3].dataset.tgDetailImport !== undefined,
    JSON.stringify(tabOrderDetail.map((a) => Object.keys(a.dataset))));

  // Toggle compare from the detail panel: focus stays on its compare button.
  await page.eval("window.__covA11y.focus('#tg-cell-detail [data-tg-detail-compare]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const compareAfter = await page.eval(`(() => {
    const b = document.querySelector('#tg-cell-detail [data-tg-detail-compare]');
    const a = window.__covA11y.active();
    return {
      pressed: b.getAttribute('aria-pressed'),
      text: b.textContent.trim(),
      activeCompare: a.dataset.tgDetailCompare !== undefined,
      inDetail: a.inDetail,
      tray: window.__covA11y.tray(),
    };
  })()`);
  check('Enter on the inspector Compare button toggles the pick and keeps focus on that button',
    compareAfter.pressed === 'true' && /In comparison/.test(compareAfter.text)
      && compareAfter.activeCompare && compareAfter.inDetail && compareAfter.tray.chips.length === 1,
    JSON.stringify(compareAfter));
  check('the tray chip names the measurement it removes',
    /^Remove .+ from comparison$/.test(compareAfter.tray.chips[0].aria)
      && compareAfter.tray.chips[0].aria !== 'Remove' && /radiated/.test(compareAfter.tray.chips[0].removeName),
    JSON.stringify(compareAfter.tray.chips));

  // Escape from inside the inspector closes it and returns focus to the cell.
  await press(page, 'Escape', 'Escape', 27);
  await sleep(220);
  const afterEscape = await page.eval(`(() => ({
    open: document.querySelector('.tg-coverage-body').classList.contains('has-detail'),
    active: window.__covA11y.active(),
  }))()`);
  check('Escape in the inspector closes it and returns focus to the originating cell',
    !afterEscape.open && afterEscape.active.dataset.tgCellView === 'horizontal'
      && !!afterEscape.active.dataset.tgCell,
    JSON.stringify(afterEscape.active));

  // Close button does the same.
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  await page.eval("window.__covA11y.focus('#tg-cell-detail [data-tg-detail-close]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const afterClose = await page.eval(`(() => ({
    open: document.querySelector('.tg-coverage-body').classList.contains('has-detail'),
    active: window.__covA11y.active(),
  }))()`);
  check('the close button also returns focus to the cell it was opened from',
    !afterClose.open && afterClose.active.dataset.tgCellView === 'horizontal' && !!afterClose.active.dataset.tgCell,
    JSON.stringify(afterClose.active));

  // Test-row header activation selects the test and opens the inspector.
  await page.eval("window.__covA11y.focus('#tg-matrix th.tg-rowtest-head[data-tg-test-head]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const headOpen = await page.eval(`(() => ({
    open: document.querySelector('.tg-coverage-body').classList.contains('has-detail'),
    activeId: window.__covA11y.active().id,
    label: document.getElementById('tg-cell-detail').getAttribute('aria-label'),
  }))()`);
  check('Enter on a test row header opens that test in the inspector with focus in the panel',
    headOpen.open && headOpen.activeId === 'tg-cell-detail' && /CISPR 11 radiated/.test(headOpen.label || ''),
    JSON.stringify(headOpen));
  await press(page, 'Escape', 'Escape', 27);
  await sleep(200);

  // --- comparison mode: cell toggle keeps focus, chip removal, clear --------
  await page.eval("window.__covA11y.focus('#tg-compare-mode')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const compareMode = await page.eval(`(() => ({
    pressed: document.getElementById('tg-compare-mode').getAttribute('aria-pressed'),
    text: document.getElementById('tg-compare-mode').textContent.trim(),
  }))()`);
  check('the Compare mode toggle reports aria-pressed and its label follows',
    compareMode.pressed === 'true' && /Compare mode/.test(compareMode.text), JSON.stringify(compareMode));

  await page.eval("window.__covA11y.focus('#tg-matrix td.tg-cell[data-tg-cell-view=\"vertical\"]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const pickedInCompare = await page.eval(`(() => {
    const cell = document.querySelector('#tg-matrix td.tg-cell[data-tg-cell-view="vertical"]');
    const a = window.__covA11y.active();
    return {
      picked: !!cell && cell.classList.contains('tg-compare-picked'),
      activeCell: a.dataset.tgCellView || '',
      tray: window.__covA11y.tray(),
    };
  })()`);
  check('Enter on a cell in Compare mode picks it and keeps focus on the rebuilt cell',
    pickedInCompare.picked && pickedInCompare.activeCell === 'vertical'
      && pickedInCompare.tray.chips.length === 2 && pickedInCompare.tray.compareName !== '',
    JSON.stringify(pickedInCompare));

  const removeBtn = await page.eval("window.__covA11y.focus('#tg-compare-chips [data-tg-compare-remove]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const afterRemove = await page.eval(`(() => ({
    activeId: window.__covA11y.active().id,
    tray: window.__covA11y.tray(),
  }))()`);
  check('Enter on a chip remove button removes that pick and hands focus back to the Compare mode toggle',
    removeBtn && afterRemove.activeId === 'tg-compare-mode' && afterRemove.tray.chips.length === 1,
    JSON.stringify(afterRemove));

  await page.eval("window.__covA11y.focus('#tg-compare-clear')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  const afterClear = await page.eval(`(() => ({
    activeId: window.__covA11y.active().id,
    tray: window.__covA11y.tray(),
  }))()`);
  check('Enter on Clear empties the tray and moves focus to the Compare mode toggle',
    afterClear.activeId === 'tg-compare-mode' && afterClear.tray.chips.length === 0,
    JSON.stringify(afterClear));

  await page.eval("window.__covA11y.focus('#tg-compare-mode')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  check('Compare mode turns off again from the keyboard',
    await page.eval("document.getElementById('tg-compare-mode').getAttribute('aria-pressed') === 'false'"));

  // --- filters: status card, EUT card, clear, expand/collapse all -----------
  await page.eval("window.__covA11y.focus('#tg-coverage-summary [data-tg-cov-status=\"fail\"]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const statusFiltered = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    pressed: (document.querySelector('#tg-coverage-summary [data-tg-cov-status="fail"]') || {}).getAttribute
      ? document.querySelector('#tg-coverage-summary [data-tg-cov-status="fail"]').getAttribute('aria-pressed') : null,
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
  }))()`);
  check('Enter on a status card filters the matrix and returns focus to that card',
    statusFiltered.pressed === 'true' && statusFiltered.tests === 2
      && statusFiltered.active.dataset.tgCovStatus === 'fail',
    JSON.stringify(statusFiltered));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  check('Enter on the status card again clears the filter and keeps focus',
    await page.eval(`(() => {
      const b = document.querySelector('#tg-coverage-summary [data-tg-cov-status="fail"]');
      return b.getAttribute('aria-pressed') === 'false'
        && document.querySelectorAll('#tg-matrix tr.tg-rowtest').length === 5
        && window.__covA11y.active().dataset.tgCovStatus === 'fail';
    })()`));

  await page.eval("window.__covA11y.focus('#tg-coverage-euts [data-tg-cov-eut]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const eutFiltered = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    groups: document.querySelectorAll('#tg-matrix tr.tg-eutrow').length,
    pressed: document.querySelector('#tg-coverage-euts [data-tg-cov-eut]').getAttribute('aria-pressed'),
  }))()`);
  check('Enter on an EUT card focuses that EUT and keeps focus on the card',
    eutFiltered.groups === 1 && eutFiltered.pressed === 'true' && !!eutFiltered.active.dataset.tgCovEut,
    JSON.stringify(eutFiltered));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);

  await page.eval("window.__covA11y.focus('#tg-cov-search')");
  await page.cdp.send('Input.insertText', { text: 'Neutral' });
  await sleep(220);
  const midSearch = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    value: document.getElementById('tg-cov-search').value,
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
  }))()`);
  check('typing in the search box keeps focus in it through the re-render',
    midSearch.active.id === 'tg-cov-search' && midSearch.value === 'Neutral' && midSearch.tests === 1,
    JSON.stringify(midSearch));
  await page.eval("window.__covA11y.focus('#tg-cov-clear')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const cleared = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    hidden: document.getElementById('tg-cov-clear').hidden,
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
    value: document.getElementById('tg-cov-search').value,
  }))()`);
  check('Clear filters empties the query and moves focus to the search box',
    cleared.hidden && cleared.active.id === 'tg-cov-search' && cleared.tests === 5 && cleared.value === '',
    JSON.stringify(cleared));

  await page.eval("window.__covA11y.focus('#tg-collapse-all')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const collapsedAll = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
    expandDisabled: document.getElementById('tg-expand-all').disabled,
  }))()`);
  check('Collapse all collapses every mode and hands focus to the now-enabled Expand all',
    collapsedAll.tests === 0 && !collapsedAll.expandDisabled && collapsedAll.active.id === 'tg-expand-all',
    JSON.stringify(collapsedAll));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const expandedAll = await page.eval(`(() => ({
    active: window.__covA11y.active(),
    tests: document.querySelectorAll('#tg-matrix tr.tg-rowtest').length,
  }))()`);
  check('Expand all restores the tests and hands focus to Collapse all',
    expandedAll.tests === 5 && expandedAll.active.id === 'tg-collapse-all',
    JSON.stringify(expandedAll));

  // --- tab order landmarks --------------------------------------------------
  await page.eval("window.__covA11y.focus('#tg-matrix td.tg-cell[data-tg-cell-view=\"horizontal\"]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(220);
  const tabs = await page.eval('window.__covA11y.tabbables()');
  const indexOf = (re) => tabs.findIndex((d) => re.test(d));
  const order = {
    scope: indexOf(/tgCovScope/),
    select: indexOf(/tg-cov-standard/),
    search: indexOf(/tg-cov-search/),
    compareToggle: indexOf(/tg-compare-mode/),
    eutToggle: indexOf(/tgEutToggle/),
    modeToggle: indexOf(/tgModeToggle/),
    testHead: indexOf(/tgTestHead/),
    cell: indexOf(/tgCell\"/),
    detailClose: indexOf(/tgDetailClose/),
  };
  check('Tab order runs header compare toggle -> filter controls -> EUT/mode toggles -> test heads -> cells -> detail panel',
    order.compareToggle >= 0 && order.compareToggle < order.scope
      && order.scope < order.select && order.select < order.search
      && order.search < order.eutToggle
      && order.eutToggle < order.modeToggle && order.modeToggle < order.testHead
      && order.testHead < order.cell && order.cell < order.detailClose,
    JSON.stringify(order));
  const tabsNoGlyph = tabs.filter((d) => /^[↑↓✕×✓▸▾＋+]{1,2}$/.test(d.split('|').pop()));
  check('no bare glyph appears as an accessible name in the Tab order', tabsNoGlyph.length === 0,
    JSON.stringify(tabsNoGlyph));
  check('no uncaught page errors during the walkthrough', page.errors.length === 0, JSON.stringify(page.errors));
} finally {
  await browser?.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} coverage accessibility check(s) failed`);
  process.exit(1);
}
console.log('\nAll Coverage view accessibility checks passed.');
