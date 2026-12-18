// Mobile touch walkthrough of the Coverage view at 390px: on a coarse pointer every
// control a phone user touches — header Expand/Collapse and Compare, scope pills,
// filter select and search, stats and EUT cards, matrix EUT/mode toggles, cells,
// the not-planned add button, the cell-detail close/actions and the compare-tray
// chips — must offer at least a 24x24 CSS-pixel hit area (WCAG 2.5.8), the page
// must not scroll sideways, and finger taps must still drive the filters, detail,
// compare picks and Compare view.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-coverage.e2e.mjs
//   PORT=8888 CDP_PORT=9488 node tests/e2e/mobile-coverage.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8888);
const CDP_PORT = Number(process.env.CDP_PORT || 9488);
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
    function makeGraph(id, testId, view, amp) {
      const g = LDV.createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 100 });
      g.testId = testId;
      g.viewKind = view;
      g.traces = [{ id: id + '-t', label: id + ' emission', hidden: false, freqs: [30, 100, 300, 1000], amps: [amp, amp, amp, amp] }];
      g.limits = { 'limit-test': { label: 'Test limit', color: '#f97316', thickness: 2, data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }], defaultChecked: true } };
      g.limitCheckedStates = { 'limit-test': true };
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Mobile coverage walkthrough', currentGraphId: 'g-h', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const a = LDV.addEut(p, { name: 'Vega L', serial: 'VL-042' });
    const standby = LDV.addMode(p, a.id, { name: 'Standby', condition: '120 V / 50 Hz' });
    LDV.addMode(p, a.id, { name: 'Idle', condition: 'no load' });
    const c11 = { standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 };
    const t1 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'CISPR 11 radiated', expectedPols: ['H', 'V'] }, c11));
    makeGraph('g-h', t1.id, 'horizontal', 40);
    makeGraph('g-v', t1.id, 'vertical', 75);
    LDV.addRun(p, t1.id, { date: '2026-10-21T09:00:00.000Z', views: { horizontal: 'g-h', vertical: 'g-v' } });
    const t1b = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'CISPR 11 radiated variant', expectedPols: ['H'] }, c11));
    makeGraph('g-variant', t1b.id, 'horizontal', 42);
    const ce = { standard: 'CISPR 11', rangeMin: 0.15, rangeMax: 30, category: 'conducted' };
    const t2 = LDV.addTest(p, Object.assign({ eutId: a.id, modeId: standby.id, name: 'Conducted Line', conductor: 'L' }, ce));
    makeGraph('g-l', t2.id, 'qp', 40);
    LDV.addRun(p, t2.id, { date: '2026-10-22T09:00:00.000Z', views: { qp: 'g-l' } });
    const b = LDV.addEut(p, { name: 'TraceDeck', serial: 'TD-7' });
    const active = LDV.addMode(p, b.id, { name: 'Active', condition: 'full load' });
    const t3 = LDV.addTest(p, Object.assign({ eutId: b.id, modeId: active.id, name: 'CISPR 11 radiated', expectedPols: ['H'] }, c11));
    makeGraph('g-b-h', t3.id, 'horizontal', 40);
    LDV.addRun(p, t3.id, { date: '2026-10-24T09:00:00.000Z', views: { horizontal: 'g-b-h' } });
    p.currentGraphId = 'g-h';
    tgResetForProject();
    loadGraphIntoUI('g-h');
    renderTabBar();
    tgRender();
    window.__ids = { t1: t1.id, t2: t2.id, t3: t3.id };
    return true;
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
  // Matrix cells sit beside a sticky row header that can cover them at the left
  // edge of the scroll wrapper; scroll them right and aim at the visible strip.
  const tapCell = async (sel) => {
    const c = await page.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const wrap = el.closest('.tg-matrix-wrap');
      const th = el.closest('tr') && el.closest('tr').querySelector('.tg-rowtest-head');
      const cover = th ? th.getBoundingClientRect().right : wrap.getBoundingClientRect().left;
      const before = el.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      if (before.left < cover + 4) wrap.scrollLeft -= cover + 4 - before.left;
      let r = el.getBoundingClientRect();
      if (r.right > wr.right - 2) {
        wrap.scrollLeft += r.right - (wr.right - 2);
        r = el.getBoundingClientRect();
      }
      const left = Math.max(r.left, cover + 2);
      const right = Math.min(r.right, wr.right - 2);
      return { x: right - left > 8 ? (left + right) / 2 : wr.right - 8, y: r.y + r.height / 2 };
    })()`);
    if (!c) throw new Error('no element ' + sel);
    await sleep(120);
    await touch('touchStart', [{ x: c.x, y: c.y }]);
    await touch('touchEnd', []);
    await sleep(300);
  };
  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 36) };
  })`);
  const smallText = (list) => list.filter((b) => b.w < 24 || b.h < 24).map((b) => `${b.text || '?'}=${b.w}x${b.h}`).join(', ') || `${list.length} ok`;
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);
  const shortText = (list) => list.filter((b) => b.h < 24).map((b) => `${b.text || '?'}=h${b.h}`).join(', ') || `${list.length} ok`;
  const allTall = (list) => list.length > 0 && list.every((b) => b.h >= 24);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const cardOf = (id) => page.eval(`(() => { const el = document.getElementById(${JSON.stringify(id)}); return !!el && !el.hidden; })()`);

  // ---- 1. Open Coverage with a finger tap ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  await tap('#tg-coverage-open-strip');
  check('tapping Coverage opens the Coverage card', await cardOf('tg-coverage-card'));
  check('the matrix rendered cells at 390px', (await page.eval(`document.querySelectorAll('#tg-matrix td.tg-cell').length`)) > 0);
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  // ---- 2. Header, scope, filter and overview-card sizes ----
  const headerBtns = await boxesOf('#tg-coverage-card .tg-coverage-actions button');
  check('Coverage header buttons are at least 24x24', allBig(headerBtns), smallText(headerBtns));
  const scopeBtns = await boxesOf('#tg-coverage-card .tg-scope-btn');
  check('scope pills are at least 24x24', allBig(scopeBtns), smallText(scopeBtns));
  const filterSelects = await boxesOf('#tg-coverage-card .tg-coverage-filters select');
  check('filter select is at least 24px tall', allTall(filterSelects), shortText(filterSelects));
  const filterSearch = await boxesOf('#tg-cov-search');
  check('search input is at least 24px tall', allTall(filterSearch), shortText(filterSearch));
  const statCards = await boxesOf('#tg-coverage-summary .tg-stat');
  check('summary cards are at least 24x24', allBig(statCards), smallText(statCards));
  const eutCards = await boxesOf('#tg-coverage-euts .tg-eut-card');
  check('EUT cards are at least 24x24', allBig(eutCards), smallText(eutCards));

  // ---- 3. Matrix controls ----
  const eutToggles = await boxesOf('#tg-matrix .tg-eut-head-btn');
  check('matrix EUT group toggles are at least 24px tall', allTall(eutToggles), shortText(eutToggles));
  const modeToggles = await boxesOf('#tg-matrix .tg-mode-toggle');
  check('matrix mode toggles are at least 24px tall', allTall(modeToggles), shortText(modeToggles));
  const cells = await boxesOf('#tg-matrix td.tg-cell');
  check('matrix cells are at least 24x24', allBig(cells), smallText(cells));
  const missingAdd = await boxesOf('#tg-matrix .tg-missing-add');
  check('not-planned add buttons are visible and at least 24x24 on touch',
    allBig(missingAdd) && await page.eval(`Array.from(document.querySelectorAll('#tg-matrix .tg-missing-add')).every(el => getComputedStyle(el).opacity === '1' && getComputedStyle(el).pointerEvents !== 'none')`),
    smallText(missingAdd));

  // ---- 4. Finger taps drive the scope and search filters ----
  await tap('.tg-scope-btn[data-tg-cov-scope="conducted"]');
  check('tapping the Conducted scope selects it', await page.eval(`document.querySelector('.tg-scope-btn[data-tg-cov-scope="conducted"]').getAttribute('aria-pressed') === 'true'`));
  await tap('.tg-scope-btn[data-tg-cov-scope="all"]');
  check('tapping All restores both scopes', await page.eval(`document.querySelector('.tg-scope-btn[data-tg-cov-scope="all"]').getAttribute('aria-pressed') === 'true'`));

  await tap('#tg-cov-search');
  check('tapping the search field focuses it', await page.eval(`document.activeElement && document.activeElement.id === 'tg-cov-search'`));
  await page.cdp.send('Input.insertText', { text: 'TraceDeck' });
  await sleep(350);
  check('typing filters the matrix to the matching EUT',
    await page.eval(`document.querySelectorAll('#tg-matrix .tg-eutrow').length === 1 && /TraceDeck/.test(document.querySelector('#tg-matrix .tg-eutrow').innerText)`),
    await page.eval(`Array.from(document.querySelectorAll('#tg-matrix .tg-eutrow')).map(el => el.innerText.trim()).join(' | ').slice(0, 80)`));
  await tap('#tg-cov-clear');
  check('tapping Clear filters empties the search and restores all EUTs',
    await page.eval(`document.getElementById('tg-cov-search').value === '' && document.querySelectorAll('#tg-matrix .tg-eutrow').length === 2`));

  // ---- 5. Expand / Collapse toggles work by tap ----
  const modesBefore = await page.eval(`document.querySelectorAll('#tg-matrix tr.tg-rowtest').length`);
  await tap('#tg-collapse-all');
  const modesCollapsed = await page.eval(`document.querySelectorAll('#tg-matrix tr.tg-rowtest').length`);
  check('tapping Collapse all hides the mode rows', modesCollapsed < modesBefore, `${modesBefore} -> ${modesCollapsed}`);
  await tap('#tg-expand-all');
  const modesExpanded = await page.eval(`document.querySelectorAll('#tg-matrix tr.tg-rowtest').length`);
  check('tapping Expand all restores the mode rows', modesExpanded === modesBefore, `${modesCollapsed} -> ${modesExpanded}`);

  // ---- 6. Cell detail: finger tap opens it, buttons are finger-sized, close works ----
  const t1 = await page.eval(`window.__ids.t1`);
  await tapCell(`[data-tg-cell="${t1}"][data-tg-cell-view="horizontal"]`);
  check('tapping a cell opens its detail', await page.eval(`document.querySelector('.tg-coverage-body').classList.contains('has-detail')`));
  const detailBtns = await boxesOf('#tg-cell-detail button');
  check('cell-detail buttons are at least 24x24', allBig(detailBtns), smallText(detailBtns));
  check('cell detail has its close button', await page.eval(`!!document.querySelector('#tg-cell-detail .tg-detail-close')`));
  await tap('#tg-cell-detail .tg-detail-close');
  check('tapping the detail close closes the detail', await page.eval(`!document.querySelector('.tg-coverage-body').classList.contains('has-detail')`));

  // ---- 7. Compare tray: finger taps pick and remove, Compare opens the compare view ----
  await tap('#tg-compare-mode');
  check('tapping Compare mode turns it on', await page.eval(`document.getElementById('tg-compare-mode').getAttribute('aria-pressed') === 'true'`));
  await tapCell(`[data-tg-cell="${t1}"][data-tg-cell-view="horizontal"]`);
  const chipRemove = await boxesOf('#tg-compare-chips .tg-compare-chip button');
  check('a picked cell adds a tray chip with a 24x24 remove button', allBig(chipRemove), smallText(chipRemove));
  await tap('#tg-compare-chips .tg-compare-chip button');
  check('tapping the chip remove drops the pick', await page.eval(`document.querySelectorAll('#tg-compare-chips .tg-compare-chip').length === 0`));
  const trayBtns = await boxesOf('#tg-compare-tray button');
  check('compare-tray buttons are at least 24x24', allBig(trayBtns), smallText(trayBtns));

  await tapCell(`[data-tg-cell="${t1}"][data-tg-cell-view="horizontal"]`);
  await tapCell(`[data-tg-cell="${t1}"][data-tg-cell-view="vertical"]`);
  check('two finger picks enable the Compare button',
    await page.eval(`!document.getElementById('tg-compare-run').disabled && document.querySelectorAll('#tg-compare-chips .tg-compare-chip').length === 2`));
  const compareBtn = await boxesOf('#tg-compare-run');
  check('the Compare button is at least 24x24', allBig(compareBtn), smallText(compareBtn));
  await tap('#tg-compare-run');
  await sleep(500);
  check('tapping Compare opens the comparison view', await cardOf('tg-compare-card'));
  check('the comparison view has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);
  const compareHeadBtns = await boxesOf('#tg-compare-card .tg-compare-head button');
  check('comparison header buttons are at least 24x24', allBig(compareHeadBtns), smallText(compareHeadBtns));
  await tap('#tg-compare-back');
  check('tapping Back returns to Coverage', await cardOf('tg-coverage-card'));

  // ---- 8. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
