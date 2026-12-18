// End-to-end check of the Tests card as the navigator: the EUT / Mode selects and the view a
// test opens on.
//
// The two selects are a filter over the test list, and picking a scope also fetches that
// scope's trace: switching to another mode (or EUT) opens the counterpart test there, with the
// same view kind, instead of leaving the previous mode's trace on screen. The selects must keep
// the user's choice too; they used to snap back to the active test's scope on the very render
// that was meant to show the choice.
//
// Opening a test keeps the polarisation the user is looking at: on Vertical another test opens
// on Vertical, and likewise Horizontal. One click anywhere on a row opens that test — including
// on its name; a second press on the same row inside the double-click window renames it instead.
//
// Everything is driven through the real dialog and the real selects; the project model is only
// read, never seeded.
//
//   node tests/e2e/tests-card-mode-select.e2e.mjs
//   PORT=8813 CDP_PORT=9413 node tests/e2e/tests-card-mode-select.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8813);
const CDP_PORT = Number(process.env.CDP_PORT || 9413);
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

// A <select> choice the way a user makes it: the element's value changes and the change event
// fires, so the app's own listener (not a model write) is what gets exercised.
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
  await sleep(150);
}

async function cardState(page) {
  return page.eval(`(() => {
    const mode = document.getElementById('tg-mode-select');
    const eut = document.getElementById('tg-eut-select');
    return {
      eut: eut && eut.selectedOptions[0] ? eut.selectedOptions[0].textContent : null,
      eutValue: eut ? eut.value : null,
      mode: mode && mode.selectedOptions[0] ? mode.selectedOptions[0].textContent : null,
      modeValue: mode ? mode.value : null,
      modes: mode ? [...mode.options].map((o) => o.textContent) : [],
      tests: [...document.querySelectorAll('#tg-test-list .tg-test-name')].map((e) => e.textContent)
    };
  })()`);
}

// Creates the first test (and with it the first EUT) through the real two-step dialog.
async function addFirstTest(page, { eutName, modeName, testName }) {
  await page.click('#tg-add-test');
  await page.fill('#tg-add-eut-name', eutName);
  await page.fill('#tg-add-mode-name', modeName);
  await page.fill('#tg-add-name', testName);
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor(`document.getElementById('tg-modal-overlay').hidden === true`, { timeoutMs: 10000 });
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

  // ---- Setup: one EUT with two modes, one test in each ----
  await addFirstTest(page, { eutName: 'iCombi Pro', modeName: 'Cooking', testName: 'CISPR 11' });
  await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });

  await page.click('#tg-add-test');
  await choose(page, '#tg-add-mode', '__new__');
  await page.fill('#tg-add-mode-name', 'Standby');
  await page.fill('#tg-add-name', 'Radiated');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 2', { timeoutMs: 10000 });

  const ids = await page.eval(`(() => {
    const project = projectState.project;
    const byName = (map, name) => Object.values(map).find((r) => r.name === name).id;
    return {
      cooking: byName(project.modes, 'Cooking'),
      standby: byName(project.modes, 'Standby')
    };
  })()`);

  // What the chart is actually showing: the graph's test and view, read from the app.
  const view = () => page.eval(`(() => {
    const g = projectState.currentGraph;
    return { graphId: projectState.project.currentGraphId, testId: g.testId, viewKind: g.viewKind };
  })()`);
  let current;

  let state = await cardState(page);
  check('setup: both modes are offered', JSON.stringify(state.modes) === JSON.stringify(['Cooking', 'Standby']), JSON.stringify(state.modes));
  check('setup: the new test leaves the card on its mode', state.mode === 'Standby' && state.modeValue === ids.standby, JSON.stringify(state));
  check('setup: and lists that mode\'s test', JSON.stringify(state.tests) === JSON.stringify(['Radiated']), JSON.stringify(state.tests));

  // ---- 1. Choosing a mode shows that mode's tests and keeps the choice ----
  await choose(page, '#tg-mode-select', ids.cooking);
  state = await cardState(page);
  check('choosing Cooking keeps Cooking selected', state.mode === 'Cooking' && state.modeValue === ids.cooking, JSON.stringify(state));
  check('and lists Cooking\'s test', JSON.stringify(state.tests) === JSON.stringify(['CISPR 11']), JSON.stringify(state.tests));

  if (process.env.SHOT) await page.screenshot(process.env.SHOT);

  // The choice must survive the renders other panels trigger (tab bar, layout, save), not just
  // the one the change handler runs.
  await page.eval('markProjectDirty()');
  await sleep(300);
  state = await cardState(page);
  check('Cooking is still selected after an unrelated render', state.modeValue === ids.cooking, JSON.stringify(state));

  // Opening the test the filter lists is the point of the filter; it must still work and must
  // not knock the card off the mode the user is browsing.
  const cispr = await page.eval(`Object.values(projectState.project.tests).find((t) => t.name === 'CISPR 11').id`);
  await page.click('#tg-test-list .tg-test-row');
  await sleep(300);
  const opened = await page.eval(`({
    currentTestId: projectState.project.currentTestId,
    graphTestId: projectState.currentGraph.testId
  })`);
  check('clicking the listed test opens that test', opened.currentTestId === cispr && opened.graphTestId === cispr, JSON.stringify(opened));
  state = await cardState(page);
  check('and the card still browses Cooking', state.mode === 'Cooking', JSON.stringify(state));

  await choose(page, '#tg-mode-select', ids.standby);
  state = await cardState(page);
  check('choosing Standby keeps Standby selected', state.mode === 'Standby' && state.modeValue === ids.standby, JSON.stringify(state));
  check('and lists Standby\'s test', JSON.stringify(state.tests) === JSON.stringify(['Radiated']), JSON.stringify(state.tests));

  // ---- 2. Choosing an EUT shows that EUT's modes and keeps the choice ----
  await page.click('#tg-add-test');
  await choose(page, '#tg-add-eut', '__new__');
  await page.fill('#tg-add-eut-name', 'Test Oven');
  await page.fill('#tg-add-mode-name', 'Bake');
  await page.fill('#tg-add-name', 'EN 55014');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 3', { timeoutMs: 10000 });

  state = await cardState(page);
  check('setup: the second EUT is selected with its own mode', state.eut === 'Test Oven' && state.mode === 'Bake', JSON.stringify(state));
  check('setup: and its test is listed', JSON.stringify(state.tests) === JSON.stringify(['EN 55014']), JSON.stringify(state.tests));

  const combi = await page.eval(`Object.values(projectState.project.euts).find((e) => e.name === 'iCombi Pro').id`);
  await choose(page, '#tg-eut-select', combi);
  state = await cardState(page);
  check('choosing iCombi Pro keeps it selected', state.eut === 'iCombi Pro' && state.eutValue === combi, JSON.stringify(state));
  check('and offers only its modes', JSON.stringify(state.modes) === JSON.stringify(['Cooking', 'Standby']), JSON.stringify(state.modes));
  check('landing on its first mode and that mode\'s tests',
    state.mode === 'Cooking' && JSON.stringify(state.tests) === JSON.stringify(['CISPR 11']), JSON.stringify(state));

  // Switching EUT also moves the trace: the open graph was Test Oven's, and iCombi Pro's first
  // test opens on the view being viewed (Horizontal here).
  current = await view();
  check('switching EUT opens that EUT\'s test on the same view',
    current.testId === cispr && current.viewKind === 'horizontal', JSON.stringify(current));

  // And the mode filter still works in the new EUT's context.
  await choose(page, '#tg-mode-select', ids.standby);
  state = await cardState(page);
  check('the mode filter works after an EUT switch',
    state.eut === 'iCombi Pro' && state.mode === 'Standby' && JSON.stringify(state.tests) === JSON.stringify(['Radiated']), JSON.stringify(state));

  // ---- 3. Switching mode fetches that mode's counterpart and keeps the view ----
  const radiated = await page.eval(`Object.values(projectState.project.tests).find((t) => t.name === 'Radiated').id`);

  // Standby gets a second test with Cooking's name, created after Radiated: the counterpart
  // rule must pick it by name, not "the first test of the mode".
  await page.click('#tg-add-test');
  await choose(page, '#tg-add-mode', ids.standby);
  await page.fill('#tg-add-name', 'CISPR 11');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor(`Object.keys(projectState.project.tests).length === 4`, { timeoutMs: 10000 });
  const standbyCispr = await page.eval(`(() => {
    const project = projectState.project;
    const standby = Object.values(project.modes).find((m) => m.name === 'Standby');
    return Object.values(project.tests).find((t) => t.modeId === standby.id && t.name === 'CISPR 11').id;
  })()`);
  state = await cardState(page);
  check('Standby lists Radiated then CISPR 11', JSON.stringify(state.tests) === JSON.stringify(['Radiated', 'CISPR 11']), JSON.stringify(state.tests));

  // The reported case: Cooking's CISPR 11 on Vertical, then switch to Standby. Standby's
  // CISPR 11 must open on Vertical — not Cooking's trace, and not Radiated (the first row).
  await choose(page, '#tg-mode-select', ids.cooking);
  await page.click('#tg-test-list [data-open-view="vertical"]');
  await sleep(300);
  current = await view();
  check('the V button opens Cooking CISPR 11 Vertical', current.testId === cispr && current.viewKind === 'vertical', JSON.stringify(current));

  await choose(page, '#tg-mode-select', ids.standby);
  current = await view();
  check('switching mode opens the counterpart test on the same view',
    current.testId === standbyCispr && current.viewKind === 'vertical', JSON.stringify(current));
  state = await cardState(page);
  check('and the card shows Standby with both tests',
    state.mode === 'Standby' && JSON.stringify(state.tests) === JSON.stringify(['Radiated', 'CISPR 11']), JSON.stringify(state));

  // Clicking another row may switch the test, but keeps Vertical.
  await page.click('#tg-test-list .tg-test-row', { index: 0 });
  await sleep(300);
  current = await view();
  check('clicking Radiated keeps Vertical', current.testId === radiated && current.viewKind === 'vertical', JSON.stringify(current));

  // Vice versa: from Horizontal, another test opens on Horizontal.
  await page.click('#tg-test-list [data-open-view="horizontal"]', { index: 0 });
  await sleep(300);
  current = await view();
  check('the H button opens Radiated Horizontal', current.testId === radiated && current.viewKind === 'horizontal', JSON.stringify(current));

  await page.click('#tg-test-list .tg-test-row', { index: 1 });
  await sleep(300);
  current = await view();
  check('clicking the counterpart row keeps Horizontal', current.testId === standbyCispr && current.viewKind === 'horizontal', JSON.stringify(current));

  // ---- 4. The name is part of the button ----
  // The name is the widest part of a row and used to be inert so the native dblclick could own
  // it for renaming; switching therefore took a second click on the thin meta line below it.
  // Click the name element itself, the way a user clicking the label would.
  const clickName = (testId) => page.eval(
    `document.querySelector('#tg-test-list .tg-test-row[data-test-id="${testId}"] .tg-test-name').click()`,
  );
  await clickName(radiated);
  await sleep(300);
  current = await view();
  check('one click on a test name opens that test', current.testId === radiated, JSON.stringify(current));

  await clickName(standbyCispr);
  await sleep(300);
  current = await view();
  check('and switching to the other test is one click on its name', current.testId === standbyCispr, JSON.stringify(current));

  // A second press on the same row renames instead of opening again. It has to count presses
  // that land on the row the first press re-rendered, so click the fresh name element again.
  await clickName(standbyCispr);
  let renaming = await page.eval(`(() => {
    const input = document.querySelector('.tg-inline-rename');
    return input ? input.value : null;
  })()`);
  check('a second press on the same row starts an inline rename', renaming === 'CISPR 11', String(renaming));
  await page.eval(`(() => {
    const input = document.querySelector('.tg-inline-rename');
    if (!input) return;
    input.value = 'CISPR 11 renamed';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  await sleep(300);
  const renamed = await page.eval(`projectState.project.tests['${standbyCispr}'].name`);
  check('and Enter commits the new name', renamed === 'CISPR 11 renamed', String(renamed));

  // ---- 5. An EUT switch lands on the new EUT's first operating mode ----
  // The owner: on EUT 1 / mode 1 / Vertical, switching to EUT 2 must open EUT 2's first defined
  // mode in the same polarisation — an empty graph is fine, the previous EUT's trace is not.
  // The first mode's own test wins, even when a test of the same name sits in a later mode;
  // and a mode that exists before anything is measured in it must not stop the switch.
  const oven = await page.eval(`Object.values(projectState.project.euts).find((e) => e.name === 'Test Oven').id`);
  const ovenIds = await page.eval(`(() => {
    const p = projectState.project;
    const first = LDV.modesForEut(p, '${oven}')[0];
    // The counterpart inside the first mode …
    const counterpart = LDV.addTest(p, {
      eutId: '${oven}', modeId: first.id, name: 'CISPR 11',
      standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000
    });
    // … and the same name in a later mode, which must not win.
    const later = LDV.addMode(p, '${oven}', { name: 'Standby' });
    LDV.addTest(p, {
      eutId: '${oven}', modeId: later.id, name: 'CISPR 11',
      standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000
    });
    tgSyncEutField(); markProjectDirty(); tgRender();
    return { firstMode: first.id, modeName: first.name, counterpart: counterpart.id };
  })()`);

  // From iCombi Pro / Cooking / CISPR 11 on Vertical.
  await choose(page, '#tg-eut-select', combi);
  await choose(page, '#tg-mode-select', ids.cooking);
  await page.click('#tg-test-list [data-open-view="vertical"]');
  await sleep(300);
  current = await view();
  check('setup: iCombi Pro Cooking / CISPR 11 is open on Vertical',
    current.testId === cispr && current.viewKind === 'vertical', JSON.stringify(current));

  await choose(page, '#tg-eut-select', oven);
  current = await view();
  check('an EUT switch opens the first mode\'s counterpart on the same polarisation',
    current.testId === ovenIds.counterpart && current.viewKind === 'vertical', JSON.stringify(current));
  const incomingTraces = await page.eval(`(projectState.currentGraph.traces || []).length`);
  check('and it opens that view even with no data in it, not the previous EUT\'s graph',
    incomingTraces === 0, String(incomingTraces));
  state = await cardState(page);
  check('and the card follows the first defined mode',
    state.eut === 'Test Oven' && state.mode === ovenIds.modeName, JSON.stringify(state));

  // A first mode with no tests ahead of the one that holds them (the Manage ↑ order).
  await page.eval(`(() => {
    const p = projectState.project;
    const empty = LDV.addMode(p, '${oven}', { name: 'Pre-check' });
    empty.order = -1;
    tgSyncEutField(); markProjectDirty(); tgRender();
  })()`);
  await choose(page, '#tg-eut-select', combi);
  await sleep(150);
  await choose(page, '#tg-eut-select', oven);
  state = await cardState(page);
  current = await view();
  check('a first mode with no tests does not stop the switch',
    current.testId === ovenIds.counterpart && current.viewKind === 'vertical', JSON.stringify({ current, state }));
  check('and the card names the mode the opened test belongs to',
    state.mode === ovenIds.modeName, JSON.stringify(state));

  // An EUT with no tests at all has nothing to open; the card must say so instead of leaving
  // the old trace looking like it belongs to the new EUT.
  const emptyEut = await page.eval(`(() => {
    const eut = LDV.addEut(projectState.project, { name: 'Spare unit' });
    tgSyncEutField(); markProjectDirty(); tgRender();
    return eut.id;
  })()`);
  await choose(page, '#tg-eut-select', emptyEut);
  const toast = await page.eval(`(() => {
    const el = document.getElementById('tg-toast-text');
    return el && !document.getElementById('tg-toast').hidden ? el.textContent : '';
  })()`);
  check('an EUT with no tests says why nothing opened', /no tests/i.test(toast), JSON.stringify(toast));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
