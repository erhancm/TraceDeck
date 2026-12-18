// Mobile touch walkthrough of the main Spectrum chart options menu at 390px: a touch
// Options button in the Spectrum header opens the same menu as right-click, its rows and
// save formats offer finger-sized targets (WCAG 2.5.8), Reset Viewport works from the
// menu and focus returns to the button, tapping outside closes it, and the menu stays on
// screen.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-chart-options.e2e.mjs
//   PORT=8864 CDP_PORT=9464 node tests/e2e/mobile-chart-options.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8864);
const CDP_PORT = Number(process.env.CDP_PORT || 9464);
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
      name: 'Mobile chart options', currentGraphId: 'g1', graphs: {},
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
    document.getElementById('tg-chart-options').scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(1400);

  const touch = (type, pts) => page.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id ?? i })),
  });
  const centerOf = (sel) => page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const tap = async (sel) => {
    const c = await centerOf(sel);
    if (!c) throw new Error('no element ' + sel);
    await sleep(120);
    await touch('touchStart', [{ x: c.x, y: c.y }]);
    await touch('touchEnd', []);
    await sleep(320);
  };
  const press = async (key, code, keyCode) => {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    await sleep(180);
  };
  const box = (sel) => page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom };
  })()`);
  const menuOpen = () => page.eval(`(() => {
    const m = document.getElementById('chart-context-menu');
    return !!m && m.style.display === 'block';
  })()`);
  const activeId = () => page.eval(`document.activeElement && document.activeElement.id || ''`);
  const viewport = () => page.eval(`(() => ({
    xMin: emcChart.scales.x.min, xMax: emcChart.scales.x.max,
    yMin: emcChart.scales.y.min, yMax: emcChart.scales.y.max,
  }))()`);

  // ---- 1. Header button exists, is visible and finger-sized ----
  check('the phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no horizontal overflow at 390px', (await page.eval(`document.documentElement.scrollWidth - innerWidth`)) <= 0);
  const btn = await box('#tg-chart-options');
  check('the Spectrum header shows an Options button', !!btn && btn.w > 0 && btn.h > 0, JSON.stringify(btn));
  check('Options is labelled as a menu trigger', await page.eval(`(() => {
    const b = document.getElementById('tg-chart-options');
    return !!b && /Options/.test(b.textContent) && b.getAttribute('aria-haspopup') === 'menu'
      && b.getAttribute('aria-expanded') === 'false' && b.getAttribute('aria-controls') === null;
  })()`));
  check('the Options button meets the 24×24 minimum and 32px coarse target height',
    btn && btn.h >= 32 && btn.w >= 24, btn ? btn.w.toFixed(0) + '×' + btn.h.toFixed(0) : 'missing');
  check('the Options button sits inside the Spectrum card', await page.eval(`(() => {
    const card = document.getElementById('tg-chart-options').closest('.chart-container-card');
    return !!card;
  })()`));

  // ---- 2. Tap opens the same menu as right-click ----
  await tap('#tg-chart-options');
  check('tapping Options opens the Spectrum chart menu', await menuOpen());
  check('Options reports its menu as expanded', await page.eval(`document.getElementById('tg-chart-options').getAttribute('aria-expanded') === 'true'`));
  check('the opened menu is labelled and focused on its first item', await page.eval(`(() => {
    const m = document.getElementById('chart-context-menu');
    return m.getAttribute('role') === 'menu' && m.getAttribute('aria-label') === 'Spectrum chart options'
      && document.activeElement && document.activeElement.id === 'ctx-reset-viewport';
  })()`));
  check('the menu fits inside the 390px viewport', await page.eval(`(() => {
    const r = document.getElementById('chart-context-menu').getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
  })()`));

  // ---- 3. Menu rows and save formats are finger-sized ----
  const resetRow = await box('#ctx-reset-viewport');
  const saveRow = await box('#ctx-save-image');
  check('Reset Viewport row is at least 36px tall', resetRow && resetRow.h >= 36, resetRow ? resetRow.h.toFixed(1) : 'missing');
  check('Save Chart row is at least 36px tall', saveRow && saveRow.h >= 36, saveRow ? saveRow.h.toFixed(1) : 'missing');
  await tap('#ctx-save-image');
  check('tapping Save reveals the PNG/JPEG/SVG rows', await page.eval(`!document.getElementById('ctx-save-submenu').hidden && document.getElementById('ctx-save-image').getAttribute('aria-expanded') === 'true'`));
  const fmtBoxes = await page.eval(`Array.from(document.querySelectorAll('.ctx-save-fmt')).map(el => {
    const r = el.getBoundingClientRect();
    return { fmt: el.dataset.fmt, w: r.width, h: r.height };
  })`);
  check('each save format row is at least 32px tall and 24px wide',
    fmtBoxes.length === 3 && fmtBoxes.every(b => b.h >= 32 && b.w >= 24),
    JSON.stringify(fmtBoxes));
  check('format rows carry the format names', fmtBoxes.map(b => b.fmt).join(',') === 'png,jpg,svg');

  // ---- 4. Reset Viewport from the menu works and focus returns to Options ----
  await page.eval(`(() => {
    emcChart.options.scales.x.min = 100; emcChart.options.scales.x.max = 400;
    emcChart.options.scales.y.min = 5; emcChart.options.scales.y.max = 60;
    emcChart.update('none'); refreshAllChartObjects();
    return true;
  })()`);
  await sleep(400);
  const shifted = await viewport();
  check('the test shifted the chart away from its configured viewport', shifted.xMin > 50 && shifted.xMax < 500, JSON.stringify(shifted));
  await tap('#ctx-reset-viewport');
  check('tapping Reset Viewport closes the menu', !(await menuOpen()));
  check('Reset Viewport restores the configured range', await page.eval(`(() => {
    const x = emcChart.scales.x, y = emcChart.scales.y;
    return Math.abs(x.min - 30) < 1 && Math.abs(x.max - 1000) < 1 && Math.abs(y.min - 0) < 1 && Math.abs(y.max - 80) < 1;
  })()`));
  check('closing the menu returns focus to the Options button', (await activeId()) === 'tg-chart-options');

  // ---- 5. The button toggles the menu; tapping outside closes it ----
  await tap('#tg-chart-options');
  check('tapping Options again reopens the menu', await menuOpen());
  await tap('#tg-chart-options');
  check('tapping Options while open closes the menu', !(await menuOpen()));
  check('the closed menu resets aria-expanded', await page.eval(`document.getElementById('tg-chart-options').getAttribute('aria-expanded') === 'false'`));
  await tap('#tg-chart-options');
  await tap('.chart-title-row');
  check('tapping outside the menu closes it', !(await menuOpen()));
  check('outside-close resets aria-expanded on the button and canvas', await page.eval(`document.getElementById('tg-chart-options').getAttribute('aria-expanded') === 'false' && document.getElementById('emcChart').getAttribute('aria-expanded') === 'false'`));

  // ---- 6. Escape from a button-opened menu returns focus to the button ----
  await tap('#tg-chart-options');
  check('menu reopens for the keyboard check', await menuOpen());
  await press('Escape', 'Escape', 27);
  check('Escape closes the menu', !(await menuOpen()));
  check('Escape returns focus to the Options button', (await activeId()) === 'tg-chart-options');

  // ---- 7. Choosing a save format closes the menu back to Options ----
  await tap('#tg-chart-options');
  await tap('#ctx-save-image');
  const formatsBefore = await page.eval(`document.downloads = 0; true`);
  await tap('.ctx-save-fmt[data-fmt="svg"]');
  check('choosing SVG closes the menu', !(await menuOpen()));
  check('after saving, focus is back on the Options button', (await activeId()) === 'tg-chart-options', await activeId());

  // ---- 8. No console exceptions during the walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
