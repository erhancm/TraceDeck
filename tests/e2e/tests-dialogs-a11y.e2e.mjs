// Browser walkthrough of the Tests dialogs' accessibility: the two-step Add test dialog, the
// Runs dialog (and its Add run step), Manage tests and Assign existing views. Opens each from
// the keyboard, checks the dialog role / modal flag / accessible name, verifies every visible
// control has a meaningful accessible name (row buttons name the EUT, mode, test or run they
// act on), walks Tab and Shift+Tab to prove the focus trap visits each control and stays
// inside the dialog, operates the controls from the keyboard, and checks that closing hands
// focus back to the button that opened the dialog.
//
//   node tests/e2e/tests-dialogs-a11y.e2e.mjs
//   PORT=8858 CDP_PORT=9458 node tests/e2e/tests-dialogs-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8858);
const CDP_PORT = Number(process.env.CDP_PORT || 9458);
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

const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

async function press(page, key, code, keyCode, { shift = false, ctrl = false } = {}) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  const base = {
    key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
    modifiers: (shift ? 8 : 0) + (ctrl ? 2 : 0),
  };
  if (text) {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text });
  } else {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
  }
  await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  await sleep(120);
}

// Focuses a control by selector (optionally matching a data attribute value) before a key press.
async function focusOn(page, selector) {
  const ok = await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  })()`);
  if (!ok) throw new Error(`focusOn: no element for ${selector}`);
  await sleep(60);
}

// In-page helpers: accessible names, focusable order and the dialog state.
const INSTALL_HELPERS = `(() => {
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
  const keyOf = (el) => el.tagName + '|' + (el.id || '') + '|'
    + Array.from(el.attributes).filter(function (a) { return a.name.indexOf('data-') === 0; })
      .map(function (a) { return a.name + '=' + a.value; }).join(',')
    + '|' + (el.textContent || '').trim().slice(0, 24);
  window.__tdA11y = {
    report() {
      const d = document.getElementById('tg-dialog');
      const ids = (d.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean);
      const bad = [];
      let controls = 0;
      for (const el of d.querySelectorAll('input, select, textarea, button, [role="button"]')) {
        if (el.type === 'hidden' || !visible(el)) continue;
        controls++;
        const name = nameOf(el);
        // A bare arrow or cross is an announcer reading "upwards arrow", not an action.
        if (!name || /^[↑↓✕×✓▸▾＋+]{1,2}$/.test(name)) {
          bad.push((el.tagName + (el.id ? '#' + el.id : '')).slice(0, 30) + '=' + JSON.stringify(name));
        }
      }
      return {
        open: !document.getElementById('tg-modal-overlay').hidden,
        title: document.getElementById('tg-dialog-title').textContent,
        role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'),
        name: ids.map(function (id) {
          const n = document.getElementById(id);
          return n ? (n.textContent || '').trim() : '';
        }).join(' ').trim(),
        focusInside: d.contains(document.activeElement),
        focus: document.activeElement
          ? (document.activeElement.id || nameOf(document.activeElement) || document.activeElement.tagName) : null,
        controls, bad,
      };
    },
    tabbables() {
      const d = document.getElementById('tg-dialog');
      return Array.from(d.querySelectorAll(
        'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), a[href]'))
        .filter(function (el) {
          if (!visible(el)) return false;
          // Only the checked radio of a group is a Tab stop.
          if (el.tagName === 'INPUT' && el.type === 'radio' && !el.checked) return false;
          return true;
        })
        .map(keyOf);
    },
    stop() {
      const a = document.activeElement;
      const d = document.getElementById('tg-dialog');
      return {
        key: a && a !== document.body ? keyOf(a) : 'BODY',
        inside: !!a && d.contains(a),
        id: a ? (a.id || '') : '',
        label: a ? (a.getAttribute('aria-label') || '') : '',
      };
    },
    groups() {
      const d = document.getElementById('tg-dialog');
      return Array.from(d.querySelectorAll('[role="group"], [role="radiogroup"]')).map(function (g) {
        const lb = g.getAttribute('aria-labelledby');
        const al = g.getAttribute('aria-label');
        const name = lb ? lb.split(/\\s+/).map(function (id) {
          const n = document.getElementById(id);
          return n ? (n.textContent || '').trim() : '';
        }).join(' ').trim() : (al || '').trim();
        return { role: g.getAttribute('role'), name: name, controls: g.querySelectorAll('input').length };
      });
    },
    buttons() {
      const d = document.getElementById('tg-dialog');
      return Array.from(d.querySelectorAll('button')).filter(visible).map(function (b) {
        return {
          id: b.id, label: nameOf(b), text: (b.textContent || '').trim().slice(0, 24),
          dt: Object.assign({}, b.dataset),
        };
      });
    },
  };
  return true;
})()`;

async function report(page) {
  return page.eval('__tdA11y.report()');
}

// Tabs forward from wherever focus is until a control repeats; every stop must sit inside
// the dialog and the run must have covered every tabbable control.
async function walkTab(page, { max = 160 } = {}) {
  const visited = [];
  let outside = 0;
  let first = null;
  let prevKey = null;
  for (let i = 0; i < max; i++) {
    await press(page, 'Tab', 'Tab', 9);
    const stop = await page.eval('__tdA11y.stop()');
    if (!stop.inside) outside++;
    if (first === null) first = stop.key;
    // A datetime-local field holds several Tab stops of its own, so the same element can
    // repeat consecutively; a full cycle is the first control coming back after another one.
    if (stop.key === first && prevKey !== null && prevKey !== first) break;
    if (!visited.includes(stop.key)) visited.push(stop.key);
    prevKey = stop.key;
  }
  const expected = await page.eval('__tdA11y.tabbables()');
  const missing = expected.filter((k) => !visited.includes(k));
  const extra = visited.filter((k) => !expected.includes(k));
  return { visited, expected, missing, extra, outside };
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1200'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1200, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.eval(`localStorage.clear(); indexedDB.deleteDatabase('labviewer-blobstore'); true`);
  await page.goto(URL_PAGE, { waitMs: 1400 });
  await page.waitFor('typeof LDV === "object" && !!projectState.project');
  await page.eval(INSTALL_HELPERS);

  // A project with one EUT, mode, radiated test, one run and one loose view (for Assign).
  await page.eval(`(() => {
    const mk = (id, name, amp) => {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: id + '-t', label: 'Emission', borderColor: '#000', hidden: false, freqs: [100], amps: [amp] }];
      return g;
    };
    projectState.project = LDV.normalizeProjectShape({
      name: 'Tests dialogs a11y', currentGraphId: 'g-v',
      graphs: { 'g-h': mk('g-h', 'Horizontal', 30), 'g-v': mk('g-v', 'Vertical', 31), 'loose': mk('loose', 'Loose', 32) },
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: '001' });
    const mode = LDV.addMode(p, eut.id, { name: 'Mode 1', condition: '120V' });
    const t1 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Radiated emissions',
      standard: 'CISPR 32', category: 'radiated', rangeMin: 30, rangeMax: 1000, expectedPols: ['H', 'V'] });
    p.graphs['g-h'].testId = t1.id; p.graphs['g-h'].viewKind = 'horizontal';
    p.graphs['g-v'].testId = t1.id; p.graphs['g-v'].viewKind = 'vertical';
    const run = LDV.addRun(p, t1.id, { date: '2026-12-17T10:00:00', operator: 'EA' });
    if (run) run.views = { horizontal: 'g-h', vertical: 'g-v' };
    tgResetForProject(); loadGraphIntoUI('g-v'); renderTabBar(); tgRender();
    return true;
  })()`);
  await sleep(150);

  // ===================== 1. Add test — step 1 (Scope) =====================
  await focusOn(page, '#tg-add-test');
  await press(page, 'Enter', 'Enter', 13);
  const add1 = await report(page);
  check('Enter on "+ Add test" opens the dialog on step 1',
    add1.open && /^Add test · 1 of 2 · Scope$/.test(add1.title), JSON.stringify(add1.title));
  check('the dialog is a modal with role=dialog and a name from its title',
    add1.role === 'dialog' && add1.modal === 'true' && add1.name === add1.title,
    JSON.stringify({ role: add1.role, modal: add1.modal, name: add1.name }));
  check('focus starts inside the dialog on the first field', add1.focusInside && add1.focus === 'tg-add-eut',
    String(add1.focus));
  check('step 1: every visible control has a name (no glyph-only buttons)',
    add1.bad.length === 0 && add1.controls >= 8, JSON.stringify(add1.bad));
  const groups1 = await page.eval('__tdA11y.groups()');
  check('the test type cards form a named radio group',
    groups1.some((g) => g.role === 'radiogroup' && g.name === 'Test type' && g.controls === 2),
    JSON.stringify(groups1));

  const tab1 = await walkTab(page);
  check('step 1: Tab cycles inside the dialog and visits every control',
    tab1.outside === 0 && tab1.missing.length === 0 && tab1.extra.length === 0
      && tab1.visited.length === tab1.expected.length && tab1.visited.length >= 9,
    JSON.stringify({ stops: tab1.visited.length, expected: tab1.expected.length, missing: tab1.missing, extra: tab1.extra, outside: tab1.outside }));
  await focusOn(page, '#tg-dialog-close');
  await press(page, 'Tab', 'Tab', 9, { shift: true });
  const backWrap = await page.eval('__tdA11y.stop()');
  const expected1 = await page.eval('__tdA11y.tabbables()');
  check('step 1: Shift+Tab from the first control wraps to the last',
    backWrap.inside && backWrap.key === expected1[expected1.length - 1], JSON.stringify(backWrap));

  // Arrow keys switch the type card; the form redraws as Conducted.
  await focusOn(page, '[data-tg-add-type="radiated"]');
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  await sleep(150);
  const switched = await page.eval(`(() => ({
    conductedChecked: document.querySelector('[data-tg-add-type="conducted"]').checked,
    conductedFocused: document.activeElement === document.querySelector('[data-tg-add-type="conducted"]'),
    conductors: Array.from(document.querySelectorAll('#tg-dialog label')).some((l) => l.textContent.trim() === 'Conductors'),
    groups: (window.__tdA11y ? __tdA11y.groups() : []),
  }))()`);
  const condGroup = switched.groups.find((g) => g.name === 'Conductors');
  check('ArrowDown selects Conducted and moves focus to the chosen radio',
    switched.conductedChecked && switched.conductedFocused, JSON.stringify(switched.conductedFocused));
  check('the conductor checkboxes are a named group with their caption',
    switched.conductors && !!condGroup && condGroup.role === 'group' && condGroup.controls === 3,
    JSON.stringify(condGroup));
  const add1b = await report(page);
  check('step 1 after the redraw: controls still named and focus inside',
    add1b.bad.length === 0 && add1b.focusInside, JSON.stringify(add1b.bad));

  // ===================== 2. Add test — step 2 (Setup) =====================
  await focusOn(page, '#tg-add-next');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const add2 = await report(page);
  check('Enter on Next opens step 2 and the dialog name follows the new title',
    add2.open && /^Add test · 2 of 2 · Setup$/.test(add2.title) && add2.name === add2.title,
    JSON.stringify({ title: add2.title, name: add2.name }));
  check('step 2 opens with focus inside the dialog', add2.focusInside, String(add2.focus));
  check('step 2: every visible control has a name', add2.bad.length === 0 && add2.controls >= 9,
    JSON.stringify(add2.bad));
  const groups2 = await page.eval('__tdA11y.groups()');
  const viewGroup = groups2.find((g) => g.name === 'Expected views');
  const limitGroup = groups2.find((g) => g.name === 'Limit per view');
  check('step 2: expected views and per-view limits are named groups',
    !!viewGroup && viewGroup.role === 'group' && viewGroup.controls === 2
      && !!limitGroup && limitGroup.role === 'group', JSON.stringify(groups2));
  const tab2 = await walkTab(page);
  check('step 2: Tab cycles inside the dialog and visits every control',
    tab2.outside === 0 && tab2.missing.length === 0 && tab2.extra.length === 0,
    JSON.stringify({ stops: tab2.visited.length, missing: tab2.missing, extra: tab2.extra, outside: tab2.outside }));

  // Space toggles an expected-view checkbox, and Back returns to step 1.
  await focusOn(page, '[data-tg-add-pol]');
  const beforeSpace = await page.eval(`document.querySelector('[data-tg-add-pol]').checked`);
  await press(page, ' ', 'Space', 32);
  const afterSpace = await page.eval(`document.querySelector('[data-tg-add-pol]').checked`);
  check('Space toggles an expected-view checkbox', beforeSpace === true && afterSpace === false,
    `${beforeSpace} -> ${afterSpace}`);
  await focusOn(page, '#tg-add-back');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const back1 = await report(page);
  check('Enter on Back returns to step 1 with focus inside',
    back1.open && /^Add test · 1 of 2 · Scope$/.test(back1.title) && back1.focusInside,
    JSON.stringify({ title: back1.title, focus: back1.focus }));

  // Escape closes the dialog and hands focus back to + Add test.
  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const closedAdd = await page.eval(`({
    hidden: document.getElementById('tg-modal-overlay').hidden,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
  })`);
  check('Escape closes Add test and returns focus to the + Add test button',
    closedAdd.hidden && closedAdd.focus === 'tg-add-test', JSON.stringify(closedAdd));

  // ===================== 3. Runs dialog =====================
  await focusOn(page, '#tg-runs-open');
  await press(page, 'Enter', 'Enter', 13);
  const runs = await report(page);
  check('Runs opens from its button with the test name in the dialog title',
    runs.open && runs.role === 'dialog' && runs.modal === 'true' && runs.name === 'Runs · Radiated emissions',
    JSON.stringify({ title: runs.title, name: runs.name }));
  check('Runs: every visible control has a name', runs.bad.length === 0, JSON.stringify(runs.bad));
  const runsButtons = await page.eval('__tdA11y.buttons()');
  const runTitle = await page.eval(`document.querySelector('#tg-dialog .tg-run-title').textContent`);
  const runLoad = runsButtons.find((b) => 'tgLoadRun' in b.dt);
  const runDel = runsButtons.find((b) => 'tgDelRun' in b.dt);
  check('Runs: Load and Delete name the run they act on',
    !!runLoad && runLoad.label === 'Load run ' + runTitle
      && !!runDel && runDel.label === 'Delete run ' + runTitle,
    JSON.stringify({ runTitle, load: runLoad && runLoad.label, del: runDel && runDel.label }));
  const tabRuns = await walkTab(page);
  check('Runs: Tab cycles inside the dialog and visits every control',
    tabRuns.outside === 0 && tabRuns.missing.length === 0 && tabRuns.extra.length === 0,
    JSON.stringify({ stops: tabRuns.visited.length, missing: tabRuns.missing, extra: tabRuns.extra, outside: tabRuns.outside }));

  // Add run dialog from the Runs footer (Enter on + Add run).
  await focusOn(page, '#tg-runs-add');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const addRun = await report(page);
  check('Enter on + Add run opens the Add run dialog under the test',
    addRun.open && addRun.name === 'Add run · Radiated emissions', JSON.stringify({ title: addRun.title, name: addRun.name }));
  check('Add run: every visible control has a name', addRun.bad.length === 0, JSON.stringify(addRun.bad));
  const groupsRun = await page.eval('__tdA11y.groups()');
  const runViewsGroup = groupsRun.find((g) => g.name === 'Views measured in this run');
  check('Add run: the measured-view checkboxes are a named group',
    !!runViewsGroup && runViewsGroup.role === 'group' && runViewsGroup.controls === 3,
    JSON.stringify(groupsRun));
  const tabRun = await walkTab(page);
  check('Add run: Tab cycles inside the dialog and visits every control',
    tabRun.outside === 0 && tabRun.missing.length === 0 && tabRun.extra.length === 0,
    JSON.stringify({ stops: tabRun.visited.length, missing: tabRun.missing, extra: tabRun.extra, outside: tabRun.outside }));
  await focusOn(page, '#tg-run-a');
  await press(page, ' ', 'Space', 32);
  check('Space toggles the Ambient view checkbox', await page.eval(`document.getElementById('tg-run-a').checked`) === true);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const closedAddRun = await page.eval(`({
    hidden: document.getElementById('tg-modal-overlay').hidden,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
  })`);
  check('Escape closes Add run and focus returns to the Runs button',
    closedAddRun.hidden && closedAddRun.focus === 'tg-runs-open', JSON.stringify(closedAddRun));

  // Reopen Runs and load the run with Enter; that closes the dialog too.
  await focusOn(page, '#tg-runs-open');
  await press(page, 'Enter', 'Enter', 13);
  await focusOn(page, '[data-tg-load-run]');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const loaded = await page.eval(`(() => {
    const test = projectState.project.tests[projectState.project.currentTestId];
    return {
      hidden: document.getElementById('tg-modal-overlay').hidden,
      focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
      chosen: test ? Object.values(test.selectedRunByView || {}) : [],
      runId: Object.values(projectState.project.runs)[0].id,
    };
  })()`);
  check('Enter on Load loads the run, closes the dialog and returns focus to Runs…',
    loaded.hidden && loaded.chosen.includes(loaded.runId) && loaded.focus === 'tg-runs-open', JSON.stringify(loaded));

  // ===================== 4. Manage tests =====================
  await focusOn(page, '#tg-manage-open');
  await press(page, 'Enter', 'Enter', 13);
  const manage = await report(page);
  check('Manage tests opens from its button as a named modal dialog',
    manage.open && manage.role === 'dialog' && manage.modal === 'true' && manage.name === 'Manage tests',
    JSON.stringify({ title: manage.title, name: manage.name }));
  check('Manage: every visible control has a name (no glyph-only buttons)',
    manage.bad.length === 0 && manage.controls >= 12, JSON.stringify(manage.bad));

  const rowButtons = await page.eval(`Array.from(document.querySelectorAll('#tg-dialog [data-tg-move], #tg-dialog [data-tg-del]'))
    .map((b) => b.getAttribute('aria-label'))`);
  const uniqueRow = new Set(rowButtons);
  check('Manage: every move/delete button names its EUT, mode or test, and all are distinct',
    rowButtons.length === 9 && uniqueRow.size === 9
      && rowButtons.includes('Move EUT EUT A up') && rowButtons.includes('Delete EUT EUT A')
      && rowButtons.includes('Move mode Mode 1 down') && rowButtons.includes('Delete test Radiated emissions'),
    JSON.stringify(rowButtons));
  const toggles = await page.eval(`Array.from(document.querySelectorAll('#tg-dialog [data-tg-manage-toggle]')).map((b) => ({
    kind: b.dataset.tgManageToggle, expanded: b.getAttribute('aria-expanded'),
    controls: b.getAttribute('aria-controls'),
    target: !!document.getElementById(b.getAttribute('aria-controls') || ''),
    label: b.getAttribute('aria-label'),
  }))`);
  check('Manage: each fold toggle names its node and points at the subtree it hides',
    toggles.length === 2 && toggles.every((t) => t.target && /^(Collapse|Expand) this (EUT|operating mode): /.test(t.label)),
    JSON.stringify(toggles));

  const tabManage = await walkTab(page);
  check('Manage: Tab cycles inside the dialog and visits every control',
    tabManage.outside === 0 && tabManage.missing.length === 0 && tabManage.extra.length === 0,
    JSON.stringify({ stops: tabManage.visited.length, missing: tabManage.missing, extra: tabManage.extra, outside: tabManage.outside }));

  // Enter collapses the EUT, Space expands it again; focus stays on the toggle.
  await focusOn(page, '[data-tg-manage-toggle="eut"]');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const collapsed = await page.eval(`(() => {
    const b = document.querySelector('[data-tg-manage-toggle="eut"]');
    const node = b.closest('[data-tg-manage-node]');
    return { expanded: b.getAttribute('aria-expanded'), label: b.getAttribute('aria-label'),
      collapsed: node.dataset.collapsed, focused: document.activeElement === b };
  })()`);
  check('Enter on the EUT toggle folds it and keeps the name and focus',
    collapsed.expanded === 'false' && collapsed.collapsed === 'true' && collapsed.focused
      && collapsed.label === 'Expand this EUT: EUT A', JSON.stringify(collapsed));
  await press(page, ' ', 'Space', 32);
  await sleep(150);
  const expanded = await page.eval(`(() => {
    const b = document.querySelector('[data-tg-manage-toggle="eut"]');
    return { expanded: b.getAttribute('aria-expanded'), label: b.getAttribute('aria-label') };
  })()`);
  check('Space expands the EUT again and the toggle label follows',
    expanded.expanded === 'true' && expanded.label === 'Collapse this EUT: EUT A', JSON.stringify(expanded));

  // Escape is refused because Manage holds staged edits — announced through the live toast.
  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const refused = await page.eval(`({
    open: !document.getElementById('tg-modal-overlay').hidden,
    toastHidden: document.getElementById('tg-toast').hidden,
    toastText: document.getElementById('tg-toast-text').textContent,
    live: document.getElementById('tg-toast').getAttribute('role') + ':' + document.getElementById('tg-toast').getAttribute('aria-live'),
  })`);
  check('Escape keeps Manage open and says so in the live status line',
    refused.open && refused.toastHidden === false && /Manage tests stays open/.test(refused.toastText)
      && refused.live === 'status:polite', JSON.stringify(refused));

  // Rename a test from the keyboard: Enter commits, labels follow the new name and focus
  // stays in the field so Tab continues with that row's buttons.
  await focusOn(page, 'input[data-tg-rename="test"]');
  await page.eval(`(() => { const i = document.activeElement; i.setSelectionRange(0, i.value.length); return true; })()`);
  await page.cdp.send('Input.insertText', { text: 'Radiated emissions alt' });
  await sleep(80);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const renamed = await page.eval(`(() => {
    const i = document.querySelector('input[data-tg-rename="test"]');
    return {
      value: i.value, focused: document.activeElement === i,
      inputLabel: i.getAttribute('aria-label'),
      moveLabel: document.querySelector('[data-tg-move="test"]').getAttribute('aria-label'),
      delLabel: document.querySelector('[data-tg-del="test"]').getAttribute('aria-label'),
      commentLabel: document.querySelector('[data-tg-comment]').getAttribute('aria-label'),
    };
  })()`);
  check('Enter commits the rename, keeps focus in the field and relabels the row controls',
    renamed.value === 'Radiated emissions alt' && renamed.focused
      && renamed.inputLabel === 'Test name: Radiated emissions alt'
      && renamed.moveLabel === 'Move test Radiated emissions alt up'
      && renamed.delLabel === 'Delete test Radiated emissions alt'
      && /^Add a comment to Radiated emissions alt$/.test(renamed.commentLabel), JSON.stringify(renamed));
  await press(page, 'Tab', 'Tab', 9);
  const afterRenameTab = await page.eval('__tdA11y.stop()');
  check('Tab after the rename moves to that row’s next button, not the dialog top',
    afterRenameTab.label === 'Move test Radiated emissions alt up', JSON.stringify(afterRenameTab));

  // The comment button opens its editor from the keyboard and Escape returns focus to it.
  await focusOn(page, '[data-tg-comment]');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(180);
  const editor = await page.eval(`({
    open: !!document.querySelector('.tg-manage-comment-edit'),
    focused: document.activeElement ? document.activeElement.className : null,
  })`);
  check('Enter on the comment button opens its editor with focus in the textarea',
    editor.open && editor.focused === 'tg-manage-comment-edit', JSON.stringify(editor));
  await page.cdp.send('Input.insertText', { text: 'Ferrite moved' });
  await sleep(80);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const commentEsc = await page.eval(`(() => {
    const b = document.querySelector('[data-tg-comment]');
    return { editor: !!document.querySelector('.tg-manage-comment-edit'),
      focused: document.activeElement === b, btnText: b.textContent.trim() };
  })()`);
  check('Escape cancels the comment edit and returns focus to its button',
    !commentEsc.editor && commentEsc.focused && commentEsc.btnText !== 'Ferrite moved', JSON.stringify(commentEsc));

  // Ctrl+Enter saves a comment and focuses its button; the name carries test + note.
  await press(page, 'Enter', 'Enter', 13);
  await sleep(180);
  await page.cdp.send('Input.insertText', { text: 'A note on the cable' });
  await sleep(80);
  await press(page, 'Enter', 'Enter', 13, { ctrl: true });
  await sleep(180);
  const commentSaved = await page.eval(`(() => {
    const b = document.querySelector('[data-tg-comment]');
    return { editor: !!document.querySelector('.tg-manage-comment-edit'),
      focused: document.activeElement === b, label: b.getAttribute('aria-label') };
  })()`);
  check('Ctrl+Enter saves the comment, focuses its button and names test and note',
    !commentSaved.editor && commentSaved.focused
      && commentSaved.label === 'Comment on Radiated emissions alt: A note on the cable', JSON.stringify(commentSaved));

  // Done commits and returns focus to the Manage tests opener.
  await focusOn(page, '#tg-manage-done');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const done = await page.eval(`({
    hidden: document.getElementById('tg-modal-overlay').hidden,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
    testName: Object.values(projectState.project.tests)[0].name,
  })`);
  check('Enter on Done closes Manage, applies the staged rename and returns focus to its button',
    done.hidden && done.focus === 'tg-manage-open' && done.testName === 'Radiated emissions alt',
    JSON.stringify(done));

  // ===================== 5. Assign existing views =====================
  await focusOn(page, '#tg-unassigned-assign');
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const assign = await report(page);
  check('Assign existing views opens from its button as a named modal dialog',
    assign.open && assign.role === 'dialog' && assign.modal === 'true' && assign.name === 'Assign existing views',
    JSON.stringify({ title: assign.title, name: assign.name }));
  check('Assign: every visible control has a name', assign.bad.length === 0, JSON.stringify(assign.bad));
  const assignGroups = await page.eval('__tdA11y.groups()');
  const viewRows = assignGroups.find((g) => g.name === 'Views without a test');
  check('Assign: the view checkboxes are a named group',
    !!viewRows && viewRows.role === 'group' && viewRows.controls === 1, JSON.stringify(assignGroups));
  const checkboxName = await page.eval(`(() => {
    const cb = document.querySelector('.tg-assign-cb');
    return cb.labels && cb.labels.length ? cb.labels[0].textContent.replace(/\\s+/g, ' ').trim() : '';
  })()`);
  check('Assign: the view checkbox names the view and its trace count',
    /^Loose 1 trace$/.test(checkboxName), JSON.stringify(checkboxName));
  const tabAssign = await walkTab(page);
  check('Assign: Tab cycles inside the dialog and visits every control',
    tabAssign.outside === 0 && tabAssign.missing.length === 0 && tabAssign.extra.length === 0,
    JSON.stringify({ stops: tabAssign.visited.length, missing: tabAssign.missing, extra: tabAssign.extra, outside: tabAssign.outside }));
  await focusOn(page, '.tg-assign-cb');
  await press(page, ' ', 'Space', 32);
  check('Space ticks the view checkbox', await page.eval(`document.querySelector('.tg-assign-cb').checked`) === true);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const closedAssign = await page.eval(`({
    hidden: document.getElementById('tg-modal-overlay').hidden,
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null,
  })`);
  check('Escape closes Assign and returns focus to its button',
    closedAssign.hidden && closedAssign.focus === 'tg-unassigned-assign', JSON.stringify(closedAssign));

  check('no uncaught page errors during the walkthrough', page.errors.length === 0, JSON.stringify(page.errors));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll Tests dialog accessibility checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
