// Mobile touch walkthrough of the Compare view at 390px: on a coarse pointer every
// control a phone user touches on the comparison screen — header Options/Reset/Print/
// Back, the comparison table, the chart, the Zoom Windows / Peaks / Points panels and
// the chart options menu — must offer at least a 24x24 CSS-pixel hit area (WCAG 2.5.8),
// the page must not scroll sideways, one finger must pan the chart and two fingers must
// pinch-zoom it, and the Options button must open the same menu as right-click.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-compare.e2e.mjs
//   PORT=8810 CDP_PORT=9490 node tests/e2e/mobile-compare.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8810);
const CDP_PORT = Number(process.env.CDP_PORT || 9490);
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
    function makeGraph(id, testId, view, peakAmp, withMarker, withWindow) {
      const g = LDV.createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 100 });
      g.testId = testId;
      g.viewKind = view;
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 400; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 400);
        let a = 34 + 4 * Math.sin(i / 17);
        if (Math.abs(Math.log10(f / 120)) < 0.008) a = peakAmp;
        freqs.push(f);
        amps.push(a);
      }
      g.traces = [{ id: id + '-t', label: id + ' emission', hidden: false, freqs, amps }];
      g.limits = { 'limit-cispr11-b-3m': {
        label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
        defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
      } };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
      if (withMarker) g.markers = [{ trace: id + ' emission', freq: 120, amp: peakAmp }];
      if (withWindow) g.zoomWindows = [{ name: 'Low band', xMin: 30, xMax: 500, yMin: 20, yMax: 60, visible: true, enabled: true }];
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Mobile compare walkthrough', currentGraphId: 'g-a-h', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const a = LDV.addEut(p, { name: 'EUT Alpha', serial: 'A-1' });
    const mode = LDV.addMode(p, a.id, { name: 'Full load', condition: '120 V / 60 Hz' });
    const t1 = LDV.addTest(p, { eutId: a.id, modeId: mode.id, name: 'Variant A', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: a.id, modeId: mode.id, name: 'Variant B', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, notes: 'C12 100 nF added' });
    makeGraph('g-a-h', t1.id, 'horizontal', 58, true, true);
    makeGraph('g-a-v', t1.id, 'vertical', 62, false, false);
    makeGraph('g-b-h', t2.id, 'horizontal', 50, false, false);
    LDV.addRun(p, t1.id, { date: '2026-10-21T09:00:00.000Z', views: { horizontal: 'g-a-h', vertical: 'g-a-v' } });
    LDV.addRun(p, t2.id, { date: '2026-10-22T09:00:00.000Z', views: { horizontal: 'g-b-h' } });
    p.currentGraphId = 'g-a-h';
    tgResetForProject();
    loadGraphIntoUI('g-a-h');
    renderTabBar();
    tgRender();
    window.__ids = { t1: t1.id, t2: t2.id };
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
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const cardOf = (id) => page.eval(`(() => { const el = document.getElementById(${JSON.stringify(id)}); return !!el && !el.hidden; })()`);
  const getView = async () => JSON.parse(await page.eval(`JSON.stringify(tgUi.compareView)`));
  const plotBox = () => page.eval(`(() => {
    const c = tgUi.compareChart;
    const a = c.chartArea;
    const r = c.canvas.getBoundingClientRect();
    return { x: r.left + a.left, y: r.top + a.top, w: a.width, h: a.height };
  })()`);
  const spans = (v) => ({ xLog: Math.log10(v.xMax / v.xMin), y: v.yMax - v.yMin });
  const menuOpen = () => page.eval(`document.getElementById('compare-context-menu').style.display === 'block'`);

  // ---- 1. Reach the Compare view with finger taps ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  await tap('#tg-coverage-open-strip');
  check('tapping Coverage opens the Coverage card', await cardOf('tg-coverage-card'));
  await tap('#tg-compare-mode');
  const t1 = await page.eval(`window.__ids.t1`);
  const t2 = await page.eval(`window.__ids.t2`);
  await tapCell(`[data-tg-cell="${t1}"][data-tg-cell-view="horizontal"]`);
  await tapCell(`[data-tg-cell="${t2}"][data-tg-cell-view="horizontal"]`);
  check('two finger picks enable the Compare button', await page.eval(`!document.getElementById('tg-compare-run').disabled`));
  await tap('#tg-compare-run');
  await sleep(700);
  check('tapping Compare opens the comparison view', await cardOf('tg-compare-card'));
  check('the comparison view has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  // ---- 2. Header actions are finger-sized and fit the card ----
  const headBtns = await boxesOf('#tg-compare-card .tg-compare-head button');
  check('comparison header buttons are at least 24x24', allBig(headBtns), smallText(headBtns));
  check('the header has an Options button for touch users', await page.eval(`!!document.getElementById('tg-compare-options')`));
  check('header buttons stay inside the 390px viewport', await page.eval(`Array.from(document.querySelectorAll('#tg-compare-card .tg-compare-head button')).every(b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= window.innerWidth + 1; })`));
  check('the chart hint mentions touch pinch', await page.eval(`/Pinch/i.test(document.getElementById('tg-compare-chart-hint').textContent)`));

  // ---- 3. Comparison table, chart and panels ----
  check('the comparison table lists both measurements', await page.eval(`document.querySelectorAll('#tg-compare-table-wrap .tg-compare-table tbody tr').length === 2`));
  check('the chart canvas is on screen and finger-sized', await page.eval(`(() => {
    const c = document.getElementById('tg-compare-chart');
    const r = c.getBoundingClientRect();
    return r.width > 250 && r.height >= 300;
  })()`), await page.eval(`(() => { const r = document.getElementById('tg-compare-chart').getBoundingClientRect(); return Math.round(r.width) + 'x' + Math.round(r.height); })()`));
  check('the chart canvas disables browser touch panning/zooming', await page.eval(`getComputedStyle(document.getElementById('tg-compare-chart')).touchAction === 'none'`));

  const captureBtn = await boxesOf('#tg-compare-capture');
  check('the Capture current view button is at least 24x24', allBig(captureBtn), smallText(captureBtn));
  const panelChecks = await boxesOf('#tg-compare-panels .tg-compare-window-box input[type="checkbox"]');
  check('panel window checkboxes are at least 24x24', allBig(panelChecks), smallText(panelChecks));
  const panelActions = await boxesOf('#tg-compare-panels .tg-compare-panel-action');
  check('panel Focus view and Delete buttons are at least 24x24', allBig(panelActions), smallText(panelActions));
  check('the panels list the captured window and the flagged point', await page.eval(
    `document.querySelectorAll('#tg-compare-windows-table tbody tr').length === 1`
    + ` && document.querySelectorAll('#tg-compare-points-table tbody tr').length === 1`
    + ` && document.querySelectorAll('#tg-compare-peaks-table .tg-overshoot').length > 0`
  ));
  check('the comparison panels cause no sideways page overflow', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  // ---- 4. One-finger drag pans the chart ----
  const initial = await getView();
  await page.eval(`document.getElementById('tg-compare-chart').scrollIntoView({ block: 'center' }); true`);
  await sleep(400);
  const box = await plotBox();
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  await touch('touchStart', [{ x: cx, y: cy }]);
  await touch('touchMove', [{ x: cx + 30, y: cy + 15 }]);
  await touch('touchMove', [{ x: cx + 70, y: cy + 35 }]);
  await touch('touchEnd', []);
  await sleep(350);
  const panned = await getView();
  check('dragging one finger pans the frequency range',
    panned.xMin < initial.xMin - 1 && panned.xMax < initial.xMax,
    `${initial.xMin.toFixed(1)}–${initial.xMax.toFixed(0)} -> ${panned.xMin.toFixed(1)}–${panned.xMax.toFixed(0)}`);
  check('dragging one finger pans the amplitude range',
    panned.yMin !== initial.yMin || panned.yMax !== initial.yMax,
    `${initial.yMin.toFixed(1)}–${initial.yMax.toFixed(1)} -> ${panned.yMin.toFixed(1)}–${panned.yMax.toFixed(1)}`);
  check('panning keeps both axis spans',
    Math.abs(spans(panned).xLog - spans(initial).xLog) < 0.02 && Math.abs(spans(panned).y - spans(initial).y) < 0.5,
    `xlog ${spans(initial).xLog.toFixed(2)}->${spans(panned).xLog.toFixed(2)}, y ${spans(initial).y.toFixed(1)}->${spans(panned).y.toFixed(1)}`);

  // ---- 5. Two-finger pinch zooms the chart ----
  const beforePinch = await getView();
  await sleep(150);
  await touch('touchStart', [{ x: cx - 35, y: cy }]);
  await touch('touchStart', [{ x: cx - 35, y: cy }, { x: cx + 35, y: cy }]);
  await touch('touchMove', [{ x: cx - 55, y: cy }, { x: cx + 55, y: cy }]);
  await touch('touchMove', [{ x: cx - 75, y: cy }, { x: cx + 75, y: cy }]);
  await touch('touchEnd', []);
  await sleep(350);
  const pinched = await getView();
  check('pinching out narrows the frequency span', spans(pinched).xLog < spans(beforePinch).xLog * 0.75,
    `xlog ${spans(beforePinch).xLog.toFixed(2)} -> ${spans(pinched).xLog.toFixed(2)}`);
  check('pinching out narrows the amplitude span', spans(pinched).y < spans(beforePinch).y * 0.75,
    `y ${spans(beforePinch).y.toFixed(1)} -> ${spans(pinched).y.toFixed(1)}`);
  check('pinching around the plot centre keeps the centre frequency near it',
    Math.abs(Math.sqrt(pinched.xMin * pinched.xMax) - Math.sqrt(beforePinch.xMin * beforePinch.xMax))
      / Math.sqrt(beforePinch.xMin * beforePinch.xMax) < 0.15,
    `${Math.sqrt(beforePinch.xMin * beforePinch.xMax).toFixed(1)} -> ${Math.sqrt(pinched.xMin * pinched.xMax).toFixed(1)} MHz`);

  // ---- 6. Reset view button and touch options menu ----
  await tap('#tg-compare-reset-view');
  const reset = await getView();
  check('tapping Reset view restores the opening range',
    Math.abs(reset.xMin - initial.xMin) / initial.xMin < 0.02
    && Math.abs(reset.xMax - initial.xMax) / initial.xMax < 0.02
    && Math.abs(reset.yMin - initial.yMin) < 0.5 && Math.abs(reset.yMax - initial.yMax) < 0.5,
    `${reset.xMin.toFixed(1)}–${reset.xMax.toFixed(0)} / ${reset.yMin.toFixed(1)}–${reset.yMax.toFixed(1)}`);

  await tap('#tg-compare-options');
  check('tapping Options opens the comparison chart menu', await menuOpen());
  check('Options reports its menu as expanded', await page.eval(`document.getElementById('tg-compare-options').getAttribute('aria-expanded') === 'true'`));
  const menuItems = await boxesOf('#compare-context-menu .tg-ctx-item');
  check('chart menu rows are at least 24px tall', menuItems.length >= 4 && menuItems.every((b) => b.h >= 24), smallText(menuItems));
  const peaksItemBefore = await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="peaks"]').getAttribute('aria-checked')`);
  await tap('#compare-context-menu [data-compare-layer="peaks"]');
  check('tapping a menu layer toggles it and leaves the menu open', await page.eval(`(() => {
    const item = document.querySelector('#compare-context-menu [data-compare-layer="peaks"]');
    return item.getAttribute('aria-checked') !== ${JSON.stringify(peaksItemBefore)};
  })()`));
  check('the layer toggle keeps the chart menu visible', await menuOpen());
  await tap('#compare-context-menu [data-compare-layer="peaks"]');
  check('tapping the layer again restores it', await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="peaks"]').getAttribute('aria-checked') === ${JSON.stringify(peaksItemBefore)}`));

  // Pan away, then reset from the touch menu; focus returns to the Options button.
  await touch('touchStart', [{ x: cx, y: cy }]);
  await touch('touchMove', [{ x: cx - 60, y: cy }]);
  await touch('touchEnd', []);
  await sleep(300);
  await tap('#compare-context-menu [data-compare-action="reset"]');
  check('tapping Reset item in the menu closes it', !(await menuOpen()));
  check('closing the menu returns focus to the Options button', await page.eval(`document.activeElement && document.activeElement.id === 'tg-compare-options'`));
  const afterMenuReset = await getView();
  check('the menu Reset item restores the opening range',
    Math.abs(afterMenuReset.xMin - initial.xMin) / initial.xMin < 0.02, `${afterMenuReset.xMin.toFixed(1)}`);

  await tap('#tg-compare-options');
  await tap('#compare-context-menu [data-compare-action="save"]');
  check('tapping Save reveals the PNG/JPEG choices', await page.eval(`!document.getElementById('compare-save-submenu').hidden`));
  const saveItems = await boxesOf('#compare-context-menu [data-compare-format]');
  check('save-format rows are at least 24px tall', saveItems.length === 2 && saveItems.every((b) => b.h >= 24), smallText(saveItems));
  await tap('#tg-compare-title');
  check('tapping outside closes the chart menu', !(await menuOpen()));

  // ---- 7. Panel actions work by finger tap ----
  await tap('[data-compare-window-focus]');
  const focused = await getView();
  check('tapping Focus view narrows the chart to the zoom window',
    Math.abs(focused.xMin - 30) < 1 && Math.abs(focused.xMax - 500) < 5,
    `${focused.xMin.toFixed(1)}–${focused.xMax.toFixed(0)}`);
  await tap('#tg-compare-reset-view');

  await tap('#tg-compare-panels .tg-compare-window-box input[type="checkbox"]');
  check('tapping the window Box checkbox toggles it', await page.eval(`projectState.project.graphs['g-a-h'].zoomWindows[0].visible === false`));
  await tap('#tg-compare-panels .tg-compare-window-box input[type="checkbox"]');
  check('tapping the window Box checkbox again restores it', await page.eval(`projectState.project.graphs['g-a-h'].zoomWindows[0].visible === true`));

  await tap('#tg-compare-points-table [data-compare-point-delete]');
  check('tapping Delete removes the flagged point', await page.eval(`projectState.project.graphs['g-a-h'].markers.length === 0 && document.querySelectorAll('#tg-compare-points-table tbody tr').length === 1 && /No user selected points/.test(document.getElementById('tg-compare-points-table').innerText)`));

  // ---- 8. Back to Coverage by finger tap, no exceptions ----
  await tap('#tg-compare-back');
  check('tapping Back returns to Coverage', await cardOf('tg-coverage-card'));
  check('the page still has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
