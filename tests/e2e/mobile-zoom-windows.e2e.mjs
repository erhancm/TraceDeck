// Mobile touch walkthrough of the Report Zoom Windows card at 390px: on a coarse
// pointer the six-column table becomes one stacked card per window with visible
// labels, a full-width name field and finger-sized toggles and actions (WCAG 2.5.8
// minimum 24px), without any sideways scrolling; finger taps must drive Capture,
// rename, Visible/Enabled checkboxes, Focus View and Delete.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-zoom-windows.e2e.mjs
//   PORT=8892 CDP_PORT=9492 node tests/e2e/mobile-zoom-windows.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8892);
const CDP_PORT = Number(process.env.CDP_PORT || 9492);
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
      name: 'Mobile zoom windows walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 160; i++) { freqs.push(30 * Math.pow(1000 / 30, i / 160)); amps.push(35 + 8 * Math.sin(i / 9)); }
    g.traces = [{ id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps }];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1'); renderTabBar(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(1400);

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
    await sleep(110);
    await touch('touchStart', [{ x: c.x, y: c.y }]);
    await touch('touchEnd', []);
    await sleep(320);
  };
  const press = async (key, code, keyCode, modifiers = 0) => {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers };
    await page.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, base));
    await page.cdp.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
  };
  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height),
      text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40) };
  })`);
  const smallText = (list) => list.filter((b) => b.w < 24 || b.h < 24).map((b) => `${b.text || '?'}=${b.w}x${b.h}`).join(', ') || `${list.length} ok`;
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const withinViewport = (list) => list.every((b) => b.x >= 0 && b.right <= 390);

  // ---- 1. Open on the Zoom Windows card with a phone viewport ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);
  const captureBox = await boxesOf('#btn-capture-window');
  check('Capture Current View is a finger-sized single-line button',
    captureBox.length === 1 && captureBox[0].w >= 200 && captureBox[0].h >= 32 && captureBox[0].h <= 56,
    JSON.stringify(captureBox));

  // ---- 2. Capture two windows by finger tap ----
  await tap('#btn-capture-window');
  await tap('#btn-capture-window');
  check('two finger taps capture two zoom windows',
    await page.eval(`document.querySelectorAll('#windows-table tbody tr').length === 2 && zoomWindows.length === 2`));
  check('the page and the table wrapper have no sideways overflow',
    (await pageOverflow()) <= 1 && await page.eval(`(() => { const w = document.querySelector('.card[data-resize-key="zoom-windows"] .table-wrapper'); return w.scrollWidth - w.clientWidth <= 1; })()`),
    `page=${await pageOverflow()}`);

  // ---- 3. Stacked layout: labels visible, no sticky hidden columns ----
  const layout = await page.eval(`(() => {
    const card = document.querySelector('.card[data-resize-key="zoom-windows"]');
    const wrapper = card.querySelector('.table-wrapper');
    const labels = Array.from(card.querySelectorAll('#windows-table tbody tr:first-child .win-mobile-label'));
    const table = document.getElementById('windows-table');
    const thead = table.querySelector('thead');
    const cr = card.getBoundingClientRect(), wr = wrapper.getBoundingClientRect(), tr = table.getBoundingClientRect();
    return {
      cardRight: cr.right, wrapLeft: wr.left, wrapRight: wr.right, wrapWidth: wr.width,
      tableWidth: tr.width, theadHeight: thead.getBoundingClientRect().height,
      labels: labels.map(el => ({ text: el.textContent.trim(), shown: getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0 })),
      cols: Array.from(card.querySelectorAll('#windows-table tbody tr:first-child > th, #windows-table tbody tr:first-child > td')).map(el => {
        const r = el.getBoundingClientRect();
        return { cls: el.className, x: Math.round(r.x), right: Math.round(r.right), y: Math.round(r.y) };
      }),
    };
  })()`);
  check('each window row carries visible field labels on a phone',
    layout.labels.length === 5 && layout.labels.every(l => l.shown) &&
    layout.labels.map(l => l.text).join(' | ') === 'Window name | Frequency (MHz) | Amplitude (dBµV) | Visible (Box) | Enabled (Print)',
    layout.labels.map(l => `${l.text}:${l.shown}`).join(', '));
  check('the window table fits the card width instead of scrolling sideways',
    layout.tableWidth <= layout.wrapWidth + 1 && layout.wrapRight <= layout.cardRight + 1 && layout.theadHeight <= 2,
    `table=${Math.round(layout.tableWidth)} wrapper=${Math.round(layout.wrapWidth)} theadH=${Math.round(layout.theadHeight)}`);
  check('every row cell sits inside the card',
    layout.cols.every(c => c.x >= Math.round(layout.wrapLeft) - 1 && c.right <= Math.round(layout.wrapRight) + 1),
    JSON.stringify(layout.cols));

  // ---- 4. Finger-sized controls, all within the viewport ----
  const nameInputs = await boxesOf('#windows-table input[data-field="name"]');
  check('window name inputs are full-width and at least 32px tall',
    nameInputs.length === 2 && nameInputs.every(b => b.w >= 200 && b.h >= 32) && withinViewport(nameInputs),
    JSON.stringify(nameInputs));
  const checkboxes = await boxesOf('#windows-table input[type="checkbox"]');
  check('Visible and Enabled checkboxes are at least 24x24 and on screen',
    allBig(checkboxes) && withinViewport(checkboxes), smallText(checkboxes));
  const toggles = await boxesOf('#windows-table .win-toggle');
  check('checkbox labels give a 24px+ tall tap row',
    toggles.length === 4 && toggles.every(b => b.h >= 24 && b.w >= 80) && withinViewport(toggles),
    JSON.stringify(toggles.map(b => `${b.w}x${b.h}`)));
  const focusBtns = await boxesOf('#windows-table .win-focus-btn');
  check('Focus View buttons are at least 24x24 and fill the action row',
    allBig(focusBtns) && focusBtns.every(b => b.w >= 180 && b.h >= 32) && withinViewport(focusBtns), smallText(focusBtns));
  const removeBtns = await boxesOf('#windows-table .win-remove-btn');
  check('Delete buttons are at least 24x24 and on screen',
    allBig(removeBtns) && removeBtns.every(b => b.h >= 32) && withinViewport(removeBtns), smallText(removeBtns));

  // ---- 5. Rename a window by tapping the field, typing, and leaving it ----
  await tap('#windows-table input[data-field="name"]');
  check('tapping the name field focuses it',
    await page.eval(`document.activeElement === document.querySelector('#windows-table input[data-field="name"]')`));
  await press('a', 'KeyA', 65, 2); // Ctrl+A
  await page.cdp.send('Input.insertText', { text: 'Low band' });
  await press('Escape', 'Escape', 27);
  await page.eval(`document.querySelector('#windows-table input[data-field="name"]').blur(); true`);
  await sleep(200);
  check('editing the name updates the window and its accessible labels',
    await page.eval(`zoomWindows[0].name === 'Low band'
      && document.querySelector('#windows-table .win-remove-btn').getAttribute('aria-label') === 'Delete zoom window Low band'
      && document.querySelector('#windows-table input[data-field="visible"]').getAttribute('aria-label') === 'Show Low band on the chart'`),
    await page.eval(`JSON.stringify({ name: zoomWindows[0].name, del: document.querySelector('#windows-table .win-remove-btn').getAttribute('aria-label') })`));

  // ---- 6. Finger taps toggle Visible and Enabled ----
  await tap('#windows-table input[data-field="visible"]');
  check('tapping Visible unchecks it on the model and the box',
    await page.eval(`zoomWindows[0].visible === false && !document.querySelector('#windows-table input[data-field="visible"]').checked`));
  await tap('#windows-table input[data-field="enabled"]');
  check('tapping Enabled unchecks it without touching Visible',
    await page.eval(`zoomWindows[0].enabled === false && zoomWindows[0].visible === false`));
  await tap('#windows-table input[data-field="visible"]');
  check('tapping Visible again restores it', await page.eval(`zoomWindows[0].visible === true`));

  // ---- 7. Focus View moves the chart to the window range ----
  await page.eval(`(() => {
    zoomWindows[0].xMin = 100; zoomWindows[0].xMax = 300; zoomWindows[0].yMin = 10; zoomWindows[0].yMax = 40;
    updateWindowsTable();
    emcChart.options.scales.x.min = 30; emcChart.options.scales.x.max = 1000;
    emcChart.options.scales.y.min = 0; emcChart.options.scales.y.max = 80;
    refreshAllChartObjects();
    return true;
  })()`);
  await sleep(200);
  await tap('#windows-table .win-focus-btn');
  check('tapping Focus View aligns the chart to the window range',
    await page.eval(`emcChart.options.scales.x.min === 100 && emcChart.options.scales.x.max === 300
      && emcChart.options.scales.y.min === 10 && emcChart.options.scales.y.max === 40`),
    await page.eval(`JSON.stringify({ x: [emcChart.options.scales.x.min, emcChart.options.scales.x.max], y: [emcChart.options.scales.y.min, emcChart.options.scales.y.max] })`));

  // ---- 8. Delete rows by tap; empty state returns ----
  await tap('#windows-table .win-remove-btn');
  check('tapping Delete removes that window row',
    await page.eval(`zoomWindows.length === 1 && document.querySelectorAll('#windows-table tbody tr').length === 1`));
  await tap('#windows-table .win-remove-btn');
  check('deleting the last window restores the empty state without overflow',
    await page.eval(`zoomWindows.length === 0 && /No isolated sub-viewports/.test(document.querySelector('#windows-table tbody').innerText)`)
    && (await pageOverflow()) <= 1);
  check('Capture remains finger-sized after the rows are gone',
    (await boxesOf('#btn-capture-window')).every(b => b.w >= 200 && b.h >= 32));

  // ---- 9. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}
if (failures > 0) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log('all checks passed');
