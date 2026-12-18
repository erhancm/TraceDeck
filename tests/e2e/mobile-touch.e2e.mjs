// Mobile touch walkthrough of the Active Layer Order card: a tablet/phone has no HTML5
// drag-and-drop and no keyboard, so the layer list must reorder from a finger drag on its
// handle, its row controls must be finger-sized (>= 24px), and a swipe on the rest of the
// row must still scroll the page.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-touch.e2e.mjs
//   PORT=8887 CDP_PORT=9487 node tests/e2e/mobile-touch.e2e.mjs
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
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Mobile touch walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 60; i++) { freqs.push(30 * Math.pow(1000/30, i/60)); amps.push(35 + 4*Math.sin(i/9)); }
    g.traces = [
      { id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 't2', label: 'Second trace', borderColor: '#10b981', hidden: false, freqs, amps: amps.map(a => a + 4) },
      { id: 't3', label: 'Third trace', borderColor: '#f59e0b', hidden: false, freqs, amps: amps.map(a => a - 4) },
    ];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(800);

  const touch = (type, pts) => page.cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map((p, i) => ({ x: Math.round(p.x), y: Math.round(p.y), id: p.id ?? i })),
  });
  const drag = async (from, to, steps = 10) => {
    await touch('touchStart', [{ x: from.x, y: from.y }]);
    for (let i = 1; i <= steps; i++) {
      await touch('touchMove', [{ x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }]);
      await sleep(25);
    }
    await touch('touchEnd', []);
    await sleep(350);
  };
  const labels = () => page.eval(`Array.from(document.querySelectorAll('#active-files .trace-rename-input')).map(i => i.value)`);
  const centerOf = (sel) => page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  const boxOf = (sel) => page.eval(`(() => {
    const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })()`);

  // ---- 1. Emulation and coarse-pointer viewport checks ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  const overflow = await page.eval(`document.documentElement.scrollWidth - innerWidth`);
  check('the page has no horizontal overflow at 390px', overflow <= 0, `overflow=${overflow}`);

  // ---- 2. Row controls are finger-sized and the handle owns touch-action ----
  const handleStyle = await page.eval(`getComputedStyle(document.querySelector('#active-files .trace-drag-handle')).touchAction`);
  check('the drag handle disables browser scrolling (touch-action: none)', handleStyle === 'none', handleStyle);
  const sizes = {
    handle: await boxOf('#active-files .trace-drag-handle'),
    visibility: await boxOf('#active-files .trace-visibility-cb'),
    swatch: await boxOf('#active-files .trace-color-swatch'),
    remove: await boxOf('#active-files .remove-btn'),
    row: await boxOf('#active-files .file-item'),
  };
  check('the drag handle is at least 24x32 on a coarse pointer', sizes.handle.w >= 24 && sizes.handle.h >= 32, JSON.stringify(sizes.handle));
  check('the visibility checkbox is at least 24x24', sizes.visibility.w >= 24 && sizes.visibility.h >= 24, JSON.stringify(sizes.visibility));
  check('the colour swatch is at least 24x24', sizes.swatch.w >= 24 && sizes.swatch.h >= 24, JSON.stringify(sizes.swatch));
  check('the remove button is at least 24x24', sizes.remove.w >= 24 && sizes.remove.h >= 24, JSON.stringify(sizes.remove));
  check('the layer row is tall enough for those controls', sizes.row.h >= 38, JSON.stringify(sizes.row));

  // ---- 3. Finger drag on the handle reorders without scrolling the page ----
  await page.eval(`document.getElementById('active-files').scrollIntoView({ block: 'center' }); true`);
  await sleep(250);
  check('initial layer order', JSON.stringify(await labels()) === JSON.stringify(['First trace', 'Second trace', 'Third trace']), JSON.stringify(await labels()));

  const scrollBefore = await page.eval('scrollY');
  const h1 = await centerOf('#active-files .file-item:nth-child(1) .trace-drag-handle');
  const lastRow = await page.eval(`(() => { const r = document.querySelector('#active-files .file-item:nth-child(3)').getBoundingClientRect(); return { y: r.bottom - 4 }; })()`);
  await drag(h1, { x: h1.x, y: lastRow.y });
  const orderAfterDown = await labels();
  const scrollAfter = await page.eval('scrollY');
  check('dragging the first handle below the last row moves it to the end',
    JSON.stringify(orderAfterDown) === JSON.stringify(['Second trace', 'Third trace', 'First trace']), JSON.stringify(orderAfterDown));
  check('the handle drag does not scroll the page', Math.abs(scrollAfter - scrollBefore) <= 1, `${scrollBefore} -> ${scrollAfter}`);
  await sleep(80);
  const noteAfterDown = await page.eval(`document.getElementById('active-files-status').textContent`);
  check('the move is announced to screen readers', noteAfterDown === 'Moved First trace to position 3 of 3.', JSON.stringify(noteAfterDown));

  // ---- 4. Dragging the last handle back to the top restores the order ----
  const hLast = await centerOf('#active-files .file-item:nth-child(3) .trace-drag-handle');
  const firstTop = await page.eval(`(() => { const r = document.querySelector('#active-files .file-item:nth-child(1)').getBoundingClientRect(); return { y: r.top + 2 }; })()`);
  await drag(hLast, { x: hLast.x, y: firstTop.y });
  const orderBack = await labels();
  check('dragging the last handle above the first row moves it back to the top',
    JSON.stringify(orderBack) === JSON.stringify(['First trace', 'Second trace', 'Third trace']), JSON.stringify(orderBack));
  await sleep(80);
  const noteBack = await page.eval(`document.getElementById('active-files-status').textContent`);
  check('the upward move is announced too', noteBack === 'Moved First trace to position 1 of 3.', JSON.stringify(noteBack));

  // ---- 5. A swipe on the rename field still scrolls the page ----
  const field = await centerOf('#active-files .file-item:nth-child(2) .trace-rename-input');
  const yBeforeSwipe = await page.eval('scrollY');
  await drag(field, { x: field.x, y: field.y - 140 });
  const yAfterSwipe = await page.eval('scrollY');
  check('a vertical swipe on the row text scrolls the page', yAfterSwipe - yBeforeSwipe > 30, `${yBeforeSwipe} -> ${yAfterSwipe}`);
  check('the swipe does not reorder the rows', JSON.stringify(await labels()) === JSON.stringify(['First trace', 'Second trace', 'Third trace']), JSON.stringify(await labels()));

  // ---- 6. A finger tap still toggles visibility ----
  const cb = await centerOf('#active-files .file-item:nth-child(1) .trace-visibility-cb');
  const wasChecked = await page.eval(`document.querySelector('#active-files .trace-visibility-cb').checked`);
  await touch('touchStart', [{ x: cb.x, y: cb.y }]);
  await touch('touchEnd', []);
  await sleep(250);
  const nowChecked = await page.eval(`document.querySelector('#active-files .trace-visibility-cb').checked`);
  check('tapping the visibility checkbox toggles it', nowChecked === !wasChecked, `${wasChecked} -> ${nowChecked}`);

  // ---- 7. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
