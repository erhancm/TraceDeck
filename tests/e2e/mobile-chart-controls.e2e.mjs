// Mobile touch walkthrough of the controls a phone user touches around the chart and the
// Tests card: tab scroll/close buttons, context-strip run select and links, View Mode
// inputs, Tests card buttons/selects/H-V pills, zoom-window row actions and marker deletes.
// Every one of these must be at least 24x24 CSS pixels (WCAG 2.5.8) on a coarse pointer,
// and the primary ones must still work from a finger tap.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-chart-controls.e2e.mjs
//   PORT=8886 CDP_PORT=9486 node tests/e2e/mobile-chart-controls.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8886);
const CDP_PORT = Number(process.env.CDP_PORT || 9486);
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
    const p = LDV.normalizeProjectShape({
      name: 'Mobile chart controls walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 60; i++) { freqs.push(30 * Math.pow(1000/30, i/60)); amps.push(35 + 4*Math.sin(i/9)); }
    g.traces = [
      { id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 't2', label: 'Second trace', borderColor: '#10b981', hidden: false, freqs, amps: amps.map(a => a + 4) },
    ];
    g.zoomWindows = [{ id: 'w1', name: 'Window 1', xMin: 100, xMax: 200, yMin: 20, yMax: 60, visible: true, enabled: true }];
    g.markers = [{ freq: 120, amp: 40, trace: 't1' }];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    for (let k = 2; k <= 7; k++) {
      const gk = LDV.createGraphShape('g' + k, 'View ' + k + (k === 2 ? ' extra-long tab name' : ''), { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      gk.traces = [{ id: 't' + k, label: 'Trace ' + k, borderColor: '#f59e0b', hidden: false, freqs, amps }];
      p.graphs['g' + k] = gk;
    }
    projectState.project = p;
    const e = LDV.addEut(p, { name: 'Widget', serial: '' });
    const m = LDV.addMode(p, e.id, { name: 'Mode A' });
    const t = LDV.addTest(p, { eutId: e.id, modeId: m.id, name: 'Radiated RE', category: 'radiated', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, detector: 'QP', expectedPols: ['H','V'] });
    p.graphs.g1.testId = t.id; p.graphs.g1.viewKind = 'horizontal';
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(900);

  const touch = (type, pts) => page.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id ?? i })),
  });
  const centerOf = (sel, index = 0) => page.eval(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(sel)})[${index}];
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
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
  const bigEnough = (b) => !!b && b.w >= 24 && b.h >= 24;
  const sizeText = (b) => b ? `${b.w}x${b.h}${b.shown ? '' : ' hidden'}` : 'missing';

  // ---- 1. Emulation and coarse-pointer layout ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  const overflow = await page.eval(`document.documentElement.scrollWidth - innerWidth`);
  check('the page has no horizontal overflow at 390px', overflow <= 0, `overflow=${overflow}`);

  // ---- 2. Tab bar: overflow scroll buttons and tab close ----
  check('the tab bar overflows with many views', await page.eval(`document.getElementById('graph-tab-bar-wrapper').classList.contains('has-overflow')`));
  for (const id of ['tab-scroll-left', 'tab-scroll-right']) {
    const b = await boxOf('#' + id);
    check(`#${id} is at least 24x24`, bigEnough(b), sizeText(b));
  }
  const tabClose = await boxOf('.graph-tab .tab-close');
  check('the tab close button is at least 24x24', bigEnough(tabClose), sizeText(tabClose));
  const tabAdd = await boxOf('.graph-tab-add');
  check('the tab add button is at least 24x24', bigEnough(tabAdd), sizeText(tabAdd));

  // ---- 3. Context strip: run select, Runs…, Coverage… ----
  const runSel = await boxOf('#tg-run-select');
  check('the run select is at least 24px tall', runSel && runSel.h >= 24, sizeText(runSel));
  for (const id of ['tg-runs-open', 'tg-coverage-open-strip']) {
    const b = await boxOf('#' + id);
    check(`#${id} is at least 24x24`, bigEnough(b) && b.shown, sizeText(b));
  }
  const covLink = await boxOf('#tg-coverage-open');
  check('the Tests card Coverage link is at least 24x24', bigEnough(covLink), sizeText(covLink));

  // ---- 4. Tests card: selects, H/V pills, add/manage, assign ----
  for (const id of ['tg-eut-select', 'tg-mode-select']) {
    const b = await boxOf('#' + id);
    check(`#${id} is at least 24px tall`, b && b.h >= 24, sizeText(b));
  }
  for (const idx of [0, 1]) {
    const b = await boxOf('.tg-hv-btn', idx);
    check(`Tests card H/V pill ${idx + 1} is at least 24x24`, bigEnough(b), sizeText(b));
  }
  for (const id of ['tg-add-test', 'tg-manage-open', 'tg-unassigned-assign']) {
    const b = await boxOf('#' + id);
    check(`#${id} is at least 24x24`, bigEnough(b), sizeText(b));
  }

  // ---- 5. View Mode: selects, envelope sliders and checkboxes ----
  await page.eval(`(() => { const el = document.getElementById('view-mode-mode'); el.value = 'envelope'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(300);
  const vmSel = await boxOf('#view-mode-mode');
  check('the View Mode display select is at least 24px tall', vmSel && vmSel.h >= 24, sizeText(vmSel));
  for (const id of ['view-mode-envelope-fill-opacity', 'view-mode-envelope-edge-opacity', 'view-mode-envelope-edge-width']) {
    const b = await boxOf('#' + id);
    check(`#${id} slider is at least 24px tall`, b && b.h >= 24, sizeText(b));
  }
  const fillCb = await boxOf('#view-mode-envelope-fill');
  const fillRow = await page.eval(`(() => { const r = document.getElementById('view-mode-envelope-fill').closest('.checkbox-label').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  check('the envelope checkbox is at least 24x24', bigEnough(fillCb), sizeText(fillCb));
  check('the envelope checkbox row is at least 24px tall', fillRow.h >= 24, `${fillRow.w}x${fillRow.h}`);

  // ---- 6. Zoom window row and marker table actions ----
  const winName = await boxOf('#windows-table input.table-input');
  check('the zoom window name input is at least 24px tall', winName && winName.h >= 24, sizeText(winName));
  const winCb = await boxOf('#windows-table input[type="checkbox"]');
  check('the zoom window checkbox is at least 24x24', bigEnough(winCb), sizeText(winCb));
  const winFocus = await boxOf('#windows-table .win-focus-btn');
  const winRemove = await boxOf('#windows-table .win-remove-btn');
  check('the zoom window Focus View button is at least 24x24', bigEnough(winFocus), sizeText(winFocus));
  check('the zoom window delete button is at least 24x24', bigEnough(winRemove), sizeText(winRemove));
  const markerDel = await boxOf('#marker-table .remove-btn');
  const clearMarkers = await boxOf('#clear-markers');
  check('the marker Delete button is at least 24x24', bigEnough(markerDel), sizeText(markerDel));
  check('the Clear All markers button is at least 24px tall', clearMarkers && clearMarkers.h >= 24, sizeText(clearMarkers));

  // ---- 7. Finger taps still drive the chart/Tests controls ----
  const scrollBefore = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  await tap('#tab-scroll-right');
  const scrollAfter = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  check('tapping the tab scroll-right button scrolls the tab bar', scrollAfter > scrollBefore, `${scrollBefore} -> ${scrollAfter}`);
  await tap('#tab-scroll-left');
  const scrollBack = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  check('tapping the tab scroll-left button scrolls back', scrollBack < scrollAfter, `${scrollAfter} -> ${scrollBack}`);

  await tap('#tg-add-test');
  const addTitle = await page.eval(`document.getElementById('tg-dialog').classList.contains('open') || getComputedStyle(document.getElementById('tg-dialog')).display !== 'none' ? document.getElementById('tg-dialog-title').textContent : ''`);
  check('tapping + Add test opens the Add test dialog', /1 of 2/.test(addTitle), JSON.stringify(addTitle));
  await page.eval(`(() => { const b = document.getElementById('tg-dialog-close'); b.click(); return true; })()`);
  await sleep(250);
  await tap('#tg-manage-open');
  const manageTitle = await page.eval(`document.getElementById('tg-dialog-title').textContent`);
  check('tapping Manage opens the Manage tests dialog', /Manage tests/.test(manageTitle), JSON.stringify(manageTitle));
  await page.eval(`(() => { const b = document.getElementById('tg-dialog-close'); b.click(); return true; })()`);
  await sleep(250);

  await page.eval(`document.getElementById('tg-tests-card').scrollIntoView({ block: 'center' }); true`);
  await sleep(250);
  const viewBefore = await page.eval(`(() => ({ id: projectState.project.currentGraphId, kind: projectState.project.graphs[projectState.project.currentGraphId].viewKind }))()`);
  await tap('.tg-hv-btn', 1);
  await sleep(350);
  const viewAfter = await page.eval(`(() => ({ id: projectState.project.currentGraphId, kind: projectState.project.graphs[projectState.project.currentGraphId].viewKind }))()`);
  check('tapping the V pill opens the Vertical view', viewAfter.kind === 'vertical' && viewAfter.id !== viewBefore.id, `${viewBefore.id}/${viewBefore.kind} -> ${viewAfter.id}/${viewAfter.kind}`);

  // ---- 8. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
