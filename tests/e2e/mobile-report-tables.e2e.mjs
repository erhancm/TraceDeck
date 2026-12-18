// Mobile touch walkthrough of the Report Automated Limit Exceedance Peaks and
// User Selected Points cards at 390px: on a coarse pointer each row becomes a
// stacked card with visible field labels, the long trace name wraps inside the
// card, and the Clear All / Delete controls are finger-sized (WCAG 2.5.8
// minimum 24px), without any sideways scrolling; finger taps must delete a
// point, clear all points and show the empty states.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-report-tables.e2e.mjs
//   PORT=8894 CDP_PORT=9494 node tests/e2e/mobile-report-tables.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8894);
const CDP_PORT = Number(process.env.CDP_PORT || 9494);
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

  const longTrace = 'cal_detailscan_pk_H_long_transmitter_identifier';
  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Mobile report tables walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 400; i++) {
      const f = 30 * Math.pow(1000 / 30, i / 400);
      let a = 28 + 6 * Math.sin(i / 17);
      if (Math.abs(Math.log10(f / 120)) < 0.004) a = 62;
      if (Math.abs(Math.log10(f / 640)) < 0.004) a = 58;
      if (Math.abs(Math.log10(f / 830)) < 0.004) a = 51;
      freqs.push(f); amps.push(a);
    }
    g.traces = [
      { id: 't1', label: ${JSON.stringify(longTrace)}, borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 't2', label: 'cal_quickscan_pk_V', borderColor: '#10b981', hidden: false, freqs: freqs.slice(), amps: amps.map(a => a - 9) },
    ];
    g.limits = { 'limit-cispr11-b-3m': {
      label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed', defaultChecked: true,
      data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
    } };
    g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
    g.markers = [
      { trace: ${JSON.stringify(longTrace)}, freq: 120, amp: 62 },
      { trace: 'cal_quickscan_pk_V', freq: 640, amp: 58 },
      { trace: 'cal_quickscan_pk_V', freq: 830, amp: 51 },
    ];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1'); renderTabBar(); updateProjectDisplay(); tgRender();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#auto-peaks-table tbody th[scope="row"]').length > 0
    && document.querySelectorAll('#marker-table [data-marker-delete]').length === 3`, { timeoutMs: 12000 });
  await sleep(500);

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
    await sleep(360);
  };
  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height),
      text: (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 44) };
  })`);
  const smallText = (list) => list.filter((b) => b.w < 24 || b.h < 24).map((b) => `${b.text || '?'}=${b.w}x${b.h}`).join(', ') || `${list.length} ok`;
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const withinViewport = (list) => list.every((b) => b.x >= 0 && b.right <= 390);

  const tableLayout = (key, id) => page.eval(`(() => {
    const card = document.querySelector('.card[data-resize-key="${key}"]');
    card.scrollIntoView({ block: 'start' });
    const wrap = card.querySelector('.table-wrapper');
    const table = document.getElementById('${id}');
    const thead = table.querySelector('thead');
    const cr = card.getBoundingClientRect(), wr = wrap.getBoundingClientRect(), tr = table.getBoundingClientRect();
    const cols = Array.from(table.querySelectorAll('tbody tr:first-child > th, tbody tr:first-child > td')).map(el => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, cls: el.className, x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
    });
    const labels = Array.from(table.querySelectorAll('tbody tr:first-child > th, tbody tr:first-child > td')).map(el => {
      const cs = getComputedStyle(el, '::before');
      const raw = cs.content || '';
      const text = raw && raw !== 'none' && raw !== 'normal' ? raw.replace(/^"|"$/g, '') : '';
      const r = el.getBoundingClientRect();
      return { text, shown: text.length > 0 && cs.display !== 'none' && r.height > 0 };
    }).filter(l => l.text.length > 0);
    return {
      cardRight: Math.round(cr.right), cardLeft: Math.round(cr.left),
      wrapLeft: Math.round(wr.left), wrapRight: Math.round(wr.right), wrapWidth: wr.width,
      wrapScrollWidth: wrap.scrollWidth, wrapClientWidth: wrap.clientWidth, overflowX: getComputedStyle(wrap).overflowX,
      tableWidth: tr.width, tableLeft: Math.round(tr.left), tableRight: Math.round(tr.right),
      theadHeight: thead.getBoundingClientRect().height,
      headCells: Array.from(table.querySelectorAll('tbody tr:first-child th.tbl-row-head')).map(el => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), scrollW: el.scrollWidth, clientW: el.clientWidth };
      }),
      labels, cols,
    };
  })()`);

  // ---- 1. Phone emulation and page-level overflow ----
  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  // ---- 2. Automated Limit Exceedance Peaks card ----
  const peaks = await tableLayout('auto-peaks', 'auto-peaks-table');
  check('peaks rows are stacked: the table fits the card with no hidden header or scroll',
    peaks.tableWidth <= peaks.wrapWidth + 1 && peaks.wrapScrollWidth <= peaks.wrapClientWidth + 1
      && peaks.tableRight <= peaks.cardRight + 1 && peaks.theadHeight <= 2 && peaks.overflowX !== 'auto',
    `table=${Math.round(peaks.tableWidth)} wrapper=${Math.round(peaks.wrapWidth)} theadH=${Math.round(peaks.theadHeight)} overflow=${peaks.overflowX}`);
  check('each peaks row carries visible field labels on a phone',
    peaks.labels.length === 5 && peaks.labels.every(l => l.shown) &&
    peaks.labels.map(l => l.text).join(' | ') === 'Trace origin | Frequency (MHz) | Peak value | Strictest limit | Overshoot',
    peaks.labels.map(l => `${l.text}:${l.shown}`).join(', '));
  check('the peaks trace name spans the row and wraps inside the card',
    peaks.headCells.length === 1 && peaks.headCells[0].w >= peaks.wrapWidth - 2 && peaks.headCells[0].scrollW <= peaks.headCells[0].clientW + 1,
    JSON.stringify(peaks.headCells));
  check('every peaks cell sits inside the card',
    peaks.cols.every(c => c.x >= peaks.wrapLeft - 1 && c.right <= peaks.wrapRight + 1),
    JSON.stringify(peaks.cols));
  await page.eval(`document.querySelector('.card[data-resize-key="auto-peaks"] table').scrollIntoView({ block: 'center' }); true`);
  await sleep(150);
  check('the peaks table shows every exceedance peak and the worst overshoot first',
    await page.eval(`(() => {
      const rows = Array.from(document.querySelectorAll('#auto-peaks-table tbody tr'));
      const first = rows[0] && rows[0].textContent;
      return rows.length >= 2 && /cal_detailscan_pk_H_long_transmitter_identifier/.test(first) && /\\+22\\.00 dB/.test(first);
    })()`),
    await page.eval(`document.querySelector('#auto-peaks-table tbody tr').textContent.replace(/\\s+/g, ' ').trim()`));
  const emptyPeaks = await page.eval(`(() => {
    projectState.project.graphs.g1.limitCheckedStates['limit-cispr11-b-3m'] = false;
    refreshAllChartObjects();
    return true;
  })()`);
  await page.waitFor(`/No peaks exceed limits/.test(document.querySelector('#auto-peaks-table tbody').innerText)`, { timeoutMs: 8000 });
  await sleep(250);
  const peaksEmpty = await tableLayout('auto-peaks', 'auto-peaks-table');
  check('the peaks empty state fits the card without sideways scrolling',
    emptyPeaks && /Compliance Verified/.test(await page.eval(`document.querySelector('#auto-peaks-table tbody').innerText`))
      && peaksEmpty.tableWidth <= peaksEmpty.wrapWidth + 1 && (await pageOverflow()) <= 1,
    `table=${Math.round(peaksEmpty.tableWidth)} wrapper=${Math.round(peaksEmpty.wrapWidth)}`);
  await page.eval(`projectState.project.graphs.g1.limitCheckedStates['limit-cispr11-b-3m'] = true; refreshAllChartObjects(); true`);
  await page.waitFor(`document.querySelectorAll('#auto-peaks-table tbody th[scope="row"]').length > 0`, { timeoutMs: 8000 });
  await sleep(250);

  // ---- 3. User Selected Points card: layout and labels ----
  const points = await tableLayout('marker-table', 'marker-table');
  check('point rows are stacked: the table fits the card with no hidden header or scroll',
    points.tableWidth <= points.wrapWidth + 1 && points.wrapScrollWidth <= points.wrapClientWidth + 1
      && points.tableRight <= points.cardRight + 1 && points.theadHeight <= 2 && points.overflowX !== 'auto',
    `table=${Math.round(points.tableWidth)} wrapper=${Math.round(points.wrapWidth)} theadH=${Math.round(points.theadHeight)} overflow=${points.overflowX}`);
  check('each point row carries visible field labels on a phone',
    points.labels.length === 5 && points.labels.every(l => l.shown) &&
    points.labels.map(l => l.text).join(' | ') === 'Trace origin | Frequency (MHz) | Amplitude | Reference target | Delta margin',
    points.labels.map(l => `${l.text}:${l.shown}`).join(', '));
  check('the point trace name spans the row and wraps inside the card',
    points.headCells.length === 1 && points.headCells[0].w >= points.wrapWidth - 2 && points.headCells[0].scrollW <= points.headCells[0].clientW + 1,
    JSON.stringify(points.headCells));
  check('every point cell sits inside the card',
    points.cols.every(c => c.x >= points.wrapLeft - 1 && c.right <= points.wrapRight + 1),
    JSON.stringify(points.cols));
  check('point rows show the frequency, amplitude, target and delta margin',
    /120\.0000/.test(await page.eval(`document.querySelectorAll('#marker-table tbody tr')[0].textContent`))
      && /62\.00/.test(await page.eval(`document.querySelectorAll('#marker-table tbody tr')[0].textContent`))
      && /CISPR 11 Class B/.test(await page.eval(`document.querySelectorAll('#marker-table tbody tr')[0].textContent`))
      && /\+22\.00 dB/.test(await page.eval(`document.querySelectorAll('#marker-table tbody tr')[0].textContent`)),
    await page.eval(`document.querySelector('#marker-table tbody tr').textContent.replace(/\\s+/g, ' ').trim()`));

  // ---- 4. Finger-sized actions ----
  const clearBtn = await boxesOf('#clear-markers');
  check('Clear All is a finger-sized button inside the card and viewport',
    clearBtn.length === 1 && clearBtn[0].w >= 80 && clearBtn[0].h >= 32 && withinViewport(clearBtn)
      && clearBtn[0].right <= points.cardRight,
    JSON.stringify(clearBtn));
  const delBtns = await boxesOf('#marker-table [data-marker-delete]');
  check('Delete buttons are at least 24x24, full-row and on screen',
    allBig(delBtns) && delBtns.length === 3 && delBtns.every(b => b.w >= 200 && b.h >= 32) && withinViewport(delBtns),
    smallText(delBtns) + ' ' + JSON.stringify(delBtns.map(b => `${b.w}x${b.h}`)));

  // ---- 5. Finger tap deletes one point ----
  await tap('#marker-table [data-marker-delete]');
  check('tapping Delete removes that point row',
    await page.eval(`recordedMarkers.length === 2 && document.querySelectorAll('#marker-table [data-marker-delete]').length === 2`));
  const afterDelete = await boxesOf('#marker-table [data-marker-delete]');
  check('remaining Delete buttons stay finger-sized after the rebuild',
    allBig(afterDelete) && afterDelete.every(b => b.w >= 200 && b.h >= 32) && withinViewport(afterDelete), smallText(afterDelete));

  // ---- 6. Finger tap on Clear All empties the table ----
  await tap('#clear-markers');
  check('tapping Clear All removes every point and shows the empty state',
    await page.eval(`recordedMarkers.length === 0 && /No manual coordinates flagged yet/.test(document.querySelector('#marker-table tbody').innerText)`));
  await sleep(200);
  const emptyPoints = await tableLayout('marker-table', 'marker-table');
  check('the points empty state fits the card and the page still has no sideways overflow',
    emptyPoints.tableWidth <= emptyPoints.wrapWidth + 1 && (await pageOverflow()) <= 1,
    `table=${Math.round(emptyPoints.tableWidth)} wrapper=${Math.round(emptyPoints.wrapWidth)}`);
  const clearAfter = await boxesOf('#clear-markers');
  check('Clear All remains finger-sized after the rows are gone',
    clearAfter.length === 1 && clearAfter[0].w >= 80 && clearAfter[0].h >= 32 && withinViewport(clearAfter),
    JSON.stringify(clearAfter));

  // ---- 7. No console exceptions during the touch walkthrough ----
  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}
if (failures > 0) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log('all checks passed');
