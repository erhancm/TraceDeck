// Mobile touch walkthrough of the Tests dialogs (Add test, Manage, Assign views, Runs,
// Add run): on a coarse pointer every input, select, checkbox, mini button (move/delete/
// toggle/comment) and dialog action must offer at least a 24x24 CSS-pixel hit area
// (WCAG 2.5.8), the dialog must not scroll sideways at 390px, and finger taps must
// still drive the controls.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-tests-dialogs.e2e.mjs
//   PORT=8887 CDP_PORT=9487 node tests/e2e/mobile-tests-dialogs.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8887);
const CDP_PORT = Number(process.env.CDP_PORT || 9487);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not mocked"}'); return; }
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(PORT, '127.0.0.1', () => ok(s));
});

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const mk = (id, name, amp) => {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: id + '-t', label: 'Trace ' + id, borderColor: '#2563eb', hidden: false, freqs: [100, 200], amps: [amp, amp + 5] }];
      return g;
    };
    const p = LDV.normalizeProjectShape({
      name: 'Mobile tests dialogs walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    p.graphs.g1 = mk('g1', 'Radiated H', 35);
    p.graphs.g2 = mk('g2', 'Loose view two', 31);
    p.graphs.g3 = mk('g3', 'Loose view three', 33);
    projectState.project = p;
    const e = LDV.addEut(p, { name: 'Widget' });
    const m = LDV.addMode(p, e.id, { name: 'Mode A', condition: 'full load' });
    const t = LDV.addTest(p, { eutId: e.id, modeId: m.id, name: 'Radiated RE', category: 'radiated', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, detector: 'QP', expectedPols: ['H','V'] });
    const r = LDV.addRun(p, t.id, { date: '2026-12-17T09:30:00.000Z', operator: 'Lab', views: { horizontal: 'g1' } });
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return !!r;
  })()`);
  await sleep(900);

  const touch = (type, pts) => page.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id ?? i })),
  });
  const centerOf = (sel, index = 0) => page.eval(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(sel)})[${index}];
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const tap = async (sel, index = 0) => {
    const c = await centerOf(sel, index);
    if (!c) throw new Error('no element ' + sel);
    await sleep(120);
    await touch('touchStart', [{ x: c.x, y: c.y }]);
    await touch('touchEnd', []);
    await sleep(300);
  };
  const boxOf = (sel, index = 0) => page.eval(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(sel)})[${index}];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return { w: Math.round(r.width), h: Math.round(r.height), shown: r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' };
  })()`);
  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40) };
  })`);
  const bigEnough = (b) => !!b && b.w >= 24 && b.h >= 24;
  const sizeText = (b) => b ? `${b.w}x${b.h}${b.shown ? '' : ' hidden'}` : 'missing';
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);
  const smallText = (list) => list.filter((b) => b.w < 24 || b.h < 24).map((b) => `${b.text || '?'}=${b.w}x${b.h}`).join(', ') || `${list.length} ok`;
  const allTall = (list, min = 24) => list.length > 0 && list.every((b) => b.h >= min);
  const shortText = (list, min = 24) => list.filter((b) => b.h < min).map((b) => `${b.text || '?'}=h${b.h}`).join(', ') || `${list.length} ok`;
  const dialogTitle = () => page.eval(`document.getElementById('tg-modal-overlay').hidden ? '' : document.getElementById('tg-dialog-title').textContent`);
  const dialogOverflow = () => page.eval(`(() => { const d = document.getElementById('tg-dialog'); return d.scrollWidth - d.clientWidth; })()`);
  const closeDialog = async () => {
    await page.eval(`document.getElementById('tg-dialog-close').click(); true`);
    await sleep(250);
  };

  // ---- 1. Emulation and coarse-pointer layout ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  const pageOverflow = await page.eval(`document.documentElement.scrollWidth - innerWidth`);
  check('the page has no horizontal overflow at 390px', pageOverflow <= 0, `overflow=${pageOverflow}`);

  // ---- 2. Add test dialog (both steps) ----
  await tap('#tg-add-test');
  check('tapping + Add test opens the Add test dialog', /1 of 2/.test(await dialogTitle()), JSON.stringify(await dialogTitle()));
  check('Add test has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const closeBtn = await boxOf('#tg-dialog-close');
  check('#tg-dialog-close is at least 24x24', bigEnough(closeBtn), sizeText(closeBtn));
  const addFields1 = await boxesOf('#tg-dialog-body .tg-field input:not([type="checkbox"]):not([type="radio"]), #tg-dialog-body .tg-field select, #tg-dialog-body .tg-field textarea');
  check('Add test step 1 inputs/selects are at least 24px tall', allTall(addFields1), shortText(addFields1));
  const typeRadios = await boxesOf('#tg-dialog-body .tg-type-card input[type="radio"]');
  check('Add test type radios are at least 24x24', allBig(typeRadios), smallText(typeRadios));
  const typeCards = await boxesOf('#tg-dialog-body .tg-type-card');
  check('Add test type cards are at least 24px tall', allTall(typeCards), shortText(typeCards));
  const addActions1 = await boxesOf('#tg-dialog-actions .btn');
  check('Add test step 1 action buttons are at least 24x24', allBig(addActions1), smallText(addActions1));

  await tap('#tg-add-next');
  check('tapping Next shows step 2 of 2', /2 of 2/.test(await dialogTitle()), JSON.stringify(await dialogTitle()));
  check('Add test step 2 has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const addFields2 = await boxesOf('#tg-dialog-body .tg-field input:not([type="checkbox"]):not([type="radio"]), #tg-dialog-body .tg-field select, #tg-dialog-body .tg-field textarea');
  check('Add test step 2 inputs/selects are at least 24px tall', allTall(addFields2), shortText(addFields2));
  const addChecks = await boxesOf('#tg-dialog-body .tg-check-row input[type="checkbox"]');
  check('Add test checkboxes are at least 24x24', allBig(addChecks), smallText(addChecks));
  const addCheckLabels = await boxesOf('#tg-dialog-body .tg-check-row label');
  check('Add test checkbox labels are at least 24px tall', allTall(addCheckLabels), shortText(addCheckLabels));
  const addActions2 = await boxesOf('#tg-dialog-actions .btn');
  check('Add test step 2 action buttons are at least 24x24', allBig(addActions2), smallText(addActions2));
  await closeDialog();
  check('tapping/tapping-close hides Add test', (await dialogTitle()) === '');

  // ---- 3. Manage tests dialog ----
  await tap('#tg-manage-open');
  check('tapping Manage opens the Manage tests dialog', (await dialogTitle()) === 'Manage tests', JSON.stringify(await dialogTitle()));
  check('Manage tests has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const manageClose = await boxOf('#tg-dialog-close');
  check('Manage #tg-dialog-close is at least 24x24', bigEnough(manageClose), sizeText(manageClose));
  const toggles = await boxesOf('#tg-dialog-body .tg-manage-toggle');
  check('Manage collapse toggles are at least 24x24', allBig(toggles), smallText(toggles));
  const renameInputs = await boxesOf('#tg-dialog-body .tg-list-row input[type="text"]');
  check('Manage rename inputs are at least 24px tall', allTall(renameInputs), shortText(renameInputs));
  const miniBtns = await boxesOf('#tg-dialog-body .tg-mini-btn');
  check('Manage move/delete/add mini buttons are at least 24x24', allBig(miniBtns), smallText(miniBtns));
  const commentBtns = await boxesOf('#tg-dialog-body .tg-manage-comment');
  check('Manage comment buttons are at least 24x24', allBig(commentBtns), smallText(commentBtns));
  const manageActions = await boxesOf('#tg-dialog-actions .btn');
  check('Manage action buttons are at least 24x24', allBig(manageActions), smallText(manageActions));

  const expandedBefore = await page.eval(`document.querySelector('#tg-dialog-body .tg-manage-toggle').getAttribute('aria-expanded')`);
  await tap('#tg-dialog-body .tg-manage-toggle');
  const expandedAfter = await page.eval(`document.querySelector('#tg-dialog-body .tg-manage-toggle').getAttribute('aria-expanded')`);
  check('tapping the collapse toggle flips aria-expanded', expandedBefore !== expandedAfter, `${expandedBefore} -> ${expandedAfter}`);
  await tap('#tg-dialog-body .tg-manage-toggle');
  if ((await page.eval(`document.querySelector('#tg-dialog-body .tg-manage-toggle').getAttribute('aria-expanded')`)) !== expandedBefore) {
    await tap('#tg-dialog-body .tg-manage-toggle');
  }

  await tap('#tg-dialog-body .tg-manage-comment');
  const commentEdit = await boxOf('#tg-dialog-body .tg-manage-comment-edit');
  check('tapping a comment opens the textarea', !!commentEdit && commentEdit.shown, sizeText(commentEdit));
  check('the comment textarea is at least 24px tall', !!commentEdit && commentEdit.h >= 24, sizeText(commentEdit));
  await page.eval(`document.activeElement && document.activeElement.blur(); true`);
  await sleep(200);

  // ---- 4. Assign existing views dialog ----
  await tap('#tg-manage-assign');
  check('tapping Assign existing views opens its dialog', (await dialogTitle()) === 'Assign existing views', JSON.stringify(await dialogTitle()));
  check('Assign views has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const assignSelects = await boxesOf('#tg-dialog-body .tg-field select');
  check('Assign views selects are at least 24px tall', allTall(assignSelects), shortText(assignSelects));
  const assignChecks = await boxesOf('#tg-dialog-body .tg-assign-cb');
  check('Assign views checkboxes are at least 24x24', allBig(assignChecks), smallText(assignChecks));
  const assignRows = await boxesOf('#tg-dialog-body .tg-list-row');
  check('Assign views rows are at least 24px tall', allTall(assignRows), shortText(assignRows));
  const assignActions = await boxesOf('#tg-dialog-actions .btn');
  check('Assign views action buttons are at least 24x24', allBig(assignActions), smallText(assignActions));
  await tap('#tg-dialog-body .tg-assign-cb');
  const assignChecked = await page.eval(`document.querySelector('#tg-dialog-body .tg-assign-cb').checked`);
  check('tapping an assign checkbox checks it', assignChecked === true);
  await tap('#tg-assign-cancel');
  check('tapping Cancel closes Assign views', (await dialogTitle()) === '', JSON.stringify(await dialogTitle()));

  // Manage stayed open behind Assign (or closed): close it if visible.
  if ((await dialogTitle()) !== '') await closeDialog();

  // ---- 5. Runs dialog and Add run dialog ----
  await tap('#tg-runs-open');
  check('tapping Runs opens the Runs dialog', /^Runs/.test(await dialogTitle()), JSON.stringify(await dialogTitle()));
  check('Runs has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const runActionBtns = await boxesOf('#tg-dialog-body .tg-run-actions .btn');
  check('Runs Load/Delete buttons are at least 24x24', allBig(runActionBtns), smallText(runActionBtns));
  const runsActions = await boxesOf('#tg-dialog-actions .btn');
  check('Runs action buttons are at least 24x24', allBig(runsActions), smallText(runsActions));

  await tap('#tg-runs-add');
  check('tapping + Add run opens the Add run dialog', /^Add run/.test(await dialogTitle()), JSON.stringify(await dialogTitle()));
  check('Add run has no horizontal overflow at 390px', (await dialogOverflow()) <= 0, `overflow=${await dialogOverflow()}`);
  const addRunFields = await boxesOf('#tg-dialog-body .tg-field input:not([type="checkbox"]):not([type="radio"]), #tg-dialog-body .tg-field select, #tg-dialog-body .tg-field textarea');
  check('Add run inputs are at least 24px tall', allTall(addRunFields), shortText(addRunFields));
  const addRunChecks = await boxesOf('#tg-dialog-body .tg-check-row input[type="checkbox"]');
  check('Add run checkboxes are at least 24x24', allBig(addRunChecks), smallText(addRunChecks));
  const addRunActions = await boxesOf('#tg-dialog-actions .btn');
  check('Add run action buttons are at least 24x24', allBig(addRunActions), smallText(addRunActions));
  await tap('#tg-run-cancel');
  check('tapping Cancel closes Add run back to Runs', /^Runs/.test(await dialogTitle()), JSON.stringify(await dialogTitle()));
  await closeDialog();
  check('closing Runs leaves the overlay hidden', (await dialogTitle()) === '');

  // ---- 6. A finger tap on the dialog close button (not a scripted click) ----
  await tap('#tg-manage-open');
  await tap('#tg-dialog-close');
  check('tapping the dialog close button closes Manage tests', (await dialogTitle()) === '');

  // ---- 7. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
