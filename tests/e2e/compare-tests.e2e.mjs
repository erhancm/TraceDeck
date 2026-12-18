// End-to-end check of the Coverage compare tray and the comparison page.
//
//   node tests/e2e/compare-tests.e2e.mjs
//   PORT=8807 CDP_PORT=9407 node tests/e2e/compare-tests.e2e.mjs
//
// The project is built through the real model helpers (LDV.addEut/addTest/addRun and
// createGraphShape), then every assertion reads the DOM, the project the app persists, or
// the Chart.js instance the app itself created. No fixture markup is injected.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8807);
const CDP_PORT = Number(process.env.CDP_PORT || 9407);
const WIDTH = Number(process.env.WIDTH || 1500);
const HEIGHT = Number(process.env.HEIGHT || 1000);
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

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  const ids = await page.eval(`(() => {
    function makeGraph(id, name, testId, color, peakFreq, peakAmp, offset) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 800; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 800);
        let a = 28 + 6 * Math.sin(i / 17) + offset;
        if (Math.abs(Math.log10(f / peakFreq)) < 0.004) a = peakAmp;
        freqs.push(f);
        amps.push(a);
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: color, hidden: false, freqs, amps }];
      // The key is one the peak detector knows (CISPR 11 Class B, 40 dBµV up to 230 MHz),
      // so the automated exceedance layer has a real answer to compute.
      g.limits = { 'limit-cispr11-b-3m': {
        label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
        defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
      } };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
      // One view with a flagged point and one with a captured window, so the overlay layers
      // have something to draw and a way to be told apart.
      if (id === 'h1') g.markers = [{ trace: name + ' emission', freq: peakFreq, amp: peakAmp }];
      if (id === 'h2') g.zoomWindows = [{ name: 'Low band', xMin: 30, xMax: 500, yMin: 20, yMax: 60, visible: true, enabled: true }];
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Compare demo', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eutA = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const modeA = LDV.addMode(p, eutA.id, { name: 'Small Load' });
    const eutB = LDV.addEut(p, { name: 'EUT B', serial: 'B1' });
    const modeB = LDV.addMode(p, eutB.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'Without Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'With Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, notes: 'C12 100 nF added across R57' });
    const t3 = LDV.addTest(p, { eutId: eutB.id, modeId: modeB.id, name: 'Full Load run', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    makeGraph('h1', 'H1', t1.id, '#2563eb', 120, 52, 0);
    makeGraph('h2', 'H2', t2.id, '#10b981', 300, 58, 2);
    makeGraph('h3', 'H3', t3.id, '#8b5cf6', 80, 48, -1);
    LDV.addRun(p, t1.id, { views: { horizontal: 'h1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'h2' }, date: '2026-10-28T09:00:00.000Z' });
    LDV.addRun(p, t3.id, { views: { horizontal: 'h3' }, date: '2026-10-29T09:00:00.000Z' });
    p.currentGraphId = 'h1';
    tgResetForProject();
    loadGraphIntoUI('h1');
    // A judged band narrower than the sweep: the comparison must open on this viewport
    // (50–800 MHz / 5–70 dBµV) instead of stretching to the data's padded 28–1073 MHz fit.
    p.graphs.h1.defaultViewport = LDV.sanitizeViewport({ xMin: 50, xMax: 800, yMin: 5, yMax: 70 });
    syncDefaultViewportInputs();
    renderTabBar();
    tgRender();
    return { t1: t1.id, t2: t2.id, t3: t3.id };
  })()`);

  check('the range card is called Viewport Range', await page.eval(`(() => {
    const card = document.querySelector('[data-resize-key="viewport-range"]');
    const title = card && card.querySelector('h3');
    return !!title && title.textContent.trim() === 'Viewport Range';
  })()`), await page.eval(`(document.querySelector('[data-resize-key="viewport-range"] h3') || {}).textContent`));

  await page.click('#tg-coverage-open');
  await sleep(250);
  check('Coverage opens with the comparison control', await page.eval(
    '!!document.getElementById("tg-compare-mode") && document.getElementById("tg-compare-tray").hidden',
  ), 'the tray shares its visibility with Compare mode / picks');
  check('two tests in one mode are two rows, each with its own cells', await page.eval(
    'document.querySelectorAll("#tg-matrix .tg-cell").length === 6'
    + ' && document.querySelectorAll("#tg-matrix tr.tg-rowtest").length === 3'
    + ' && document.querySelectorAll("#tg-matrix tr.tg-modehead").length === 2',
  ), await page.eval('document.querySelectorAll("#tg-matrix .tg-cell").length + " cells / "'
    + ' + document.querySelectorAll("#tg-matrix tr.tg-rowtest").length + " test rows"'));
  check('the variant row carries its change note', await page.eval(
    '[...document.querySelectorAll("#tg-matrix tr.tg-rowtest")].some(el => /With Variac/.test(el.innerText) && /C12 100 nF added/.test(el.innerText))',
  ));
  check('coverage counts every test in the shared mode, not just the first',
    await page.eval('/3 tests · 6 planned measurements/.test(document.getElementById("tg-cov-lede").innerText)'
      + ' && /3\\/6\\s+measured/.test(document.querySelector("#tg-coverage-summary .tg-stat").innerText)'),
    await page.eval('document.getElementById("tg-cov-lede").innerText + " | " + document.querySelector("#tg-coverage-summary .tg-stat").innerText'));

  await page.eval(`document.querySelector('[data-tg-cell="${ids.t1}"][data-tg-cell-view="horizontal"]').click()`);
  check('clicking a cell opens its detail', /Without Variac/.test(await page.eval('document.getElementById("tg-cell-detail").innerText')));
  check('the detail names the other test in the same cell', /1 more test/.test(await page.eval('document.getElementById("tg-cell-detail").innerText')));
  check('the other test has compare buttons', await page.eval(
    `document.querySelectorAll('[data-tg-compare-mini][data-test="${ids.t2}"]').length === 2`,
  ));
  await page.eval(`document.querySelector('[data-tg-compare-mini][data-test="${ids.t2}"][data-view="horizontal"]').click()`);
  check('adding the hidden test fills the tray', await page.eval(
    'document.querySelectorAll("#tg-compare-chips .tg-compare-chip").length === 1',
  ));
  check('the tray names the one category and its unit', await page.eval(
    'document.querySelectorAll("#tg-compare-chips .tg-compare-kind").length === 1'
    + ' && /Radiated/.test(document.querySelector("#tg-compare-chips .tg-compare-kind").innerText)'
    + ' && /dBµV\\/m/.test(document.querySelector("#tg-compare-chips .tg-compare-kind").innerText)',
  ));
  check('the tray button waits for a second pick', await page.eval('document.getElementById("tg-compare-run").disabled'));

  await page.click('#tg-compare-mode');
  check('Compare mode says so in the header and hint', await page.eval(
    '/Compare mode/.test(document.getElementById("tg-compare-mode").textContent)'
    + ' && /click a role cell \\(H\\/V or L\\/N\\)/.test(document.getElementById("tg-compare-hint").textContent)',
  ));
  // Picked out of alphabetical order on purpose: the tray has to sort them.
  await page.eval(`document.querySelector('[data-tg-cell="${ids.t3}"][data-tg-cell-view="horizontal"]').click()`);
  await page.eval(`document.querySelector('[data-tg-cell="${ids.t1}"][data-tg-cell-view="horizontal"]').click()`);
  check('three cells are picked and marked', await page.eval(
    'document.querySelectorAll("#tg-compare-chips .tg-compare-chip").length === 3'
    + ' && document.querySelectorAll("#tg-matrix .tg-cell.tg-compare-picked").length === 3',
  ));
  check('the Compare button is ready', await page.eval(
    '!document.getElementById("tg-compare-run").disabled'
    + ' && /Compare 3/.test(document.getElementById("tg-compare-run").textContent)',
  ));

  if (process.env.DARK) await page.eval('applyTheme("dark")');
  await page.click('#tg-compare-run');
  await page.waitFor('!!document.getElementById("tg-compare-chart") && !!tgUi.compareChart', { timeoutMs: 8000 });
  await sleep(300);

  // The sidebar switch leads the overlay. It starts unchecked, so the comparison opens with
  // no automated markers — the bug was that the triangles were drawn regardless of it.
  const autoPeakDefaults = await page.eval(`(() => ({
    sidebar: document.getElementById('show-auto-peak-markers').checked,
    layer: tgUi.compareLayers.peaks,
    peaks: tgUi.compareChart.data.datasets.filter(d => /^Auto peak · /.test(d.label)).length,
    points: tgUi.compareChart.data.datasets.filter(d => /^User point · /.test(d.label)).length,
  }))()`);
  check('automated exceedance markers start off in the comparison, led by the sidebar checkbox',
    autoPeakDefaults.sidebar === false && autoPeakDefaults.layer === false
    && autoPeakDefaults.peaks === 0 && autoPeakDefaults.points === 1,
    JSON.stringify(autoPeakDefaults));

  // Ticking it draws them in the open comparison too — no close/reopen.
  await page.eval(`(() => {
    const cb = document.getElementById('show-auto-peak-markers');
    cb.checked = true;
    cb.dispatchEvent(new Event('change'));
  })()`);
  await sleep(250);
  const autoPeakEnabled = await page.eval(`(() => ({
    sidebar: document.getElementById('show-auto-peak-markers').checked,
    layer: tgUi.compareLayers.peaks,
    peaks: tgUi.compareChart.data.datasets.filter(d => /^Auto peak · /.test(d.label)).length,
    points: tgUi.compareChart.data.datasets.filter(d => /^User point · /.test(d.label)).length,
  }))()`);
  check('ticking Show Auto Exceedance Markers adds the peak layer to the open comparison',
    autoPeakEnabled.sidebar === true && autoPeakEnabled.layer === true
    && autoPeakEnabled.peaks === 3 && autoPeakEnabled.points === 1,
    JSON.stringify(autoPeakEnabled));

  const compare = await page.eval(`(() => {
    const chart = tgUi.compareChart;
    const annotations = chart.options.plugins.annotation.annotations || {};
    return {
      coverageVisible: !document.getElementById('tg-coverage-card').hidden,
      compareVisible: !document.getElementById('tg-compare-card').hidden,
      datasets: chart.data.datasets.map(d => d.label),
      baseDatasets: chart.data.datasets.filter(d => !d.tgCompareOverlay).map(d => d.label),
      overlayDatasets: chart.data.datasets.filter(d => d.tgCompareOverlay).map(d => d.label),
      annotations: Object.keys(annotations).map(k => ({
        key: k, xMin: annotations[k].xMin, xMax: annotations[k].xMax,
        yMin: annotations[k].yMin, yMax: annotations[k].yMax, color: annotations[k].borderColor,
      })),
      layerCounts: tgUi.compareLayerCounts,
      xMin: chart.options.scales.x.min,
      xMax: chart.options.scales.x.max,
      yMin: chart.options.scales.y.min,
      yMax: chart.options.scales.y.max,
      inputs: {
        xMin: Number(document.getElementById('xmin').value),
        xMax: Number(document.getElementById('xmax').value),
        yMin: Number(document.getElementById('ymin').value),
        yMax: Number(document.getElementById('ymax').value),
      },
      rows: document.querySelectorAll('#tg-compare-table-wrap .tg-compare-table tbody tr').length,
      summary: document.getElementById('tg-compare-summary').innerText,
      table: document.getElementById('tg-compare-table-wrap').innerText,
      selected: tgUi.compare.length,
    };
  })()`);
  if (process.env.SHOT) await page.screenshot(process.env.SHOT);
  check('Compare replaces Coverage with the comparison page', compare.compareVisible && !compare.coverageVisible);
  check('one dataset per selected trace plus the checked limit', compare.baseDatasets.length === 4, JSON.stringify(compare.baseDatasets));
  check('the legend names each test and the limit', compare.datasets.some((d) => /Without Variac/.test(d))
    && compare.datasets.some((d) => /With Variac/.test(d))
    && compare.datasets.some((d) => /Full Load run/.test(d))
    && compare.datasets.some((d) => /Limit · CISPR 11 Class B/.test(d)), JSON.stringify(compare.datasets));
  check('the comparison opens on the active view\'s viewport range, not the data fit',
    Math.abs(compare.xMin - 50) < 1e-9 && Math.abs(compare.xMax - 800) < 1e-9
    && Math.abs(compare.yMin - 5) < 1e-9 && Math.abs(compare.yMax - 70) < 1e-9,
    JSON.stringify({ xMin: compare.xMin, xMax: compare.xMax, yMin: compare.yMin, yMax: compare.yMax }));
  check('the sidebar Viewport Range shows the frame the comparison is looking through',
    compare.inputs.xMin === 50 && compare.inputs.xMax === 800
    && compare.inputs.yMin === 5 && compare.inputs.yMax === 70,
    JSON.stringify(compare.inputs));
  check('the table has one row per measurement', compare.rows === 3, String(compare.rows));
  check('the table carries the status, peak and margin',
    /Fail/.test(compare.table) && /\d+\.\d dB over/.test(compare.table)
    && /52\.0 dBµV\/m @ 119\.3 MHz/.test(compare.table)
    && /58\.0 dBµV\/m @ 298\.3 MHz/.test(compare.table), compare.table.slice(0, 400));
  check('the summary counts the overlay', /3\s+measurements/.test(compare.summary) && /3\s+traces/.test(compare.summary), compare.summary);
  check('the comparison carries the three overlay layers', compare.overlayDatasets.length === 4
    && compare.overlayDatasets.filter(l => /^Auto peak · /.test(l)).length === 3
    && compare.overlayDatasets.filter(l => /^User point · /.test(l)).length === 1,
  JSON.stringify(compare.overlayDatasets));
  check('the zoom window from one measurement is drawn as a box', compare.annotations.length === 1
    && compare.annotations[0].xMin === 30 && compare.annotations[0].xMax === 500
    && compare.annotations[0].yMin === 20 && compare.annotations[0].yMax === 60,
  JSON.stringify(compare.annotations));
  check('the menu counts know what each layer holds', compare.layerCounts.windows === 1
    && compare.layerCounts.peaks === 3 && compare.layerCounts.points === 1,
  JSON.stringify(compare.layerCounts));

  // --- one alphabetical order, and the palette runs in step with it ----------------------
  const order = await page.eval(`(() => {
    const chart = tgUi.compareChart;
    const series = chart.data.datasets.filter(d => !d.tgCompareOverlay && !/^Limit · /.test(d.label));
    return {
      labels: [...document.querySelectorAll('#tg-compare-chips .tg-compare-chip-label')].map(el => el.textContent),
      dots: [...document.querySelectorAll('#tg-compare-chips .tg-compare-dot')].map(el => getComputedStyle(el).backgroundColor),
      swatches: [...document.querySelectorAll('#tg-compare-table-wrap .tg-compare-swatch')].map(el => getComputedStyle(el).backgroundColor),
      seriesLabels: series.map(d => d.label),
      seriesColors: series.map(d => d.borderColor),
    };
  })()`);
  const alphabetical = [...order.labels].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  check('the tray lists the picks alphabetically, whatever order they were picked in',
    JSON.stringify(order.labels) === JSON.stringify(alphabetical)
    && /With Variac/.test(order.labels[0]) && /Without Variac/.test(order.labels[1])
    && /Full Load run/.test(order.labels[2]), JSON.stringify(order.labels));
  check('the table and the chart follow the tray order',
    JSON.stringify(order.seriesLabels) === JSON.stringify(order.labels)
    && JSON.stringify(order.swatches) === JSON.stringify(order.dots), JSON.stringify(order));
  check('the colours run in the palette order, first name first',
    JSON.stringify(order.dots) === JSON.stringify(['rgb(37, 99, 235)', 'rgb(16, 185, 129)', 'rgb(139, 92, 246)'])
    && JSON.stringify(order.seriesColors) === JSON.stringify(['#2563eb', '#10b981', '#8b5cf6']),
  JSON.stringify({ dots: order.dots, series: order.seriesColors }));

  // --- the overlay is a graph like any other: wheel, drag, box, reset ---------------------
  const compareChartState = () => page.eval(`(() => {
    const chart = tgUi.compareChart;
    if (!chart) return null;
    const a = chart.chartArea;
    const sx = chart.scales.x;
    const sy = chart.scales.y;
    const r = chart.canvas.getBoundingClientRect();
    return {
      xMin: sx.min, xMax: sx.max, yMin: sy.min, yMax: sy.max,
      anchorX: sx.getValueForPixel(a.left + a.width * 0.35),
      anchorY: sy.getValueForPixel(a.top + a.height * 0.5),
      plotWidth: a.width, plotHeight: a.height,
    };
  })()`);
  const wheelCompare = (deltaY, { ctrl = false, xFrac = 0.35, yFrac = 0.5 } = {}) => page.eval(`(() => {
    const chart = tgUi.compareChart;
    const a = chart.chartArea;
    const r = chart.canvas.getBoundingClientRect();
    chart.canvas.dispatchEvent(new WheelEvent('wheel', {
      deltaY: ${deltaY},
      clientX: r.left + a.left + a.width * ${xFrac},
      clientY: r.top + a.top + a.height * ${yFrac},
      ctrlKey: ${ctrl},
      bubbles: true, cancelable: true,
    }));
  })()`);
  const dragCompare = ({ fromX = 0.5, fromY = 0.5, dx = 60, dy = 30, alt = false } = {}) => page.eval(`(() => {
    const chart = tgUi.compareChart;
    const a = chart.chartArea;
    const r = chart.canvas.getBoundingClientRect();
    const startX = r.left + a.left + a.width * ${fromX};
    const startY = r.top + a.top + a.height * ${fromY};
    chart.canvas.dispatchEvent(new MouseEvent('mousedown', {
      button: 0, altKey: ${alt}, clientX: startX, clientY: startY, bubbles: true, cancelable: true,
    }));
    window.dispatchEvent(new MouseEvent('mousemove', {
      clientX: startX + ${dx}, clientY: startY + ${dy}, bubbles: true,
    }));
    window.dispatchEvent(new MouseEvent('mouseup', {
      clientX: startX + ${dx}, clientY: startY + ${dy}, bubbles: true,
    }));
  })()`);

  check('the chart carries the same gesture hint as the main graph and a Reset view', await page.eval(
    '!document.getElementById("tg-compare-chart-hint").hidden'
    + ' && /Drag to pan/.test(document.getElementById("tg-compare-chart-hint").textContent)'
    + ' && /Ctrl\\+scroll: amplitude/.test(document.getElementById("tg-compare-chart-hint").textContent)'
    + ' && !document.getElementById("tg-compare-reset-view").hidden',
  ));

  // The sidebar's Viewport Range edits the chart on screen; while Compare is open that is
  // the comparison, and its frame never overwrites the tab's own saved viewport.
  const savedViewport = await page.eval(`(() => {
    const g = projectState.project.graphs[projectState.project.currentGraphId];
    return { xMin: g.defaultViewport.xMin, xMax: g.defaultViewport.xMax, yMin: g.defaultViewport.yMin, yMax: g.defaultViewport.yMax };
  })()`);
  await page.eval(`(() => {
    document.getElementById('xmin').value = '100';
    document.getElementById('xmax').value = '400';
    document.getElementById('ymin').value = '10';
    document.getElementById('ymax').value = '60';
  })()`);
  await page.click('#apply-limits');
  await sleep(250);
  const typed = await compareChartState();
  check('Apply Bounds frames the comparison with the typed range',
    Math.abs(typed.xMin - 100) < 1e-9 && Math.abs(typed.xMax - 400) < 1e-9
    && Math.abs(typed.yMin - 10) < 1e-9 && Math.abs(typed.yMax - 60) < 1e-9,
    JSON.stringify({ x: [typed.xMin, typed.xMax], y: [typed.yMin, typed.yMax] }));
  const savedAfter = await page.eval(`(() => {
    const g = projectState.project.graphs[projectState.project.currentGraphId];
    return { xMin: g.defaultViewport.xMin, xMax: g.defaultViewport.xMax, yMin: g.defaultViewport.yMin, yMax: g.defaultViewport.yMax };
  })()`);
  check('the comparison frame leaves the active view\'s saved viewport untouched',
    JSON.stringify(savedAfter) === JSON.stringify(savedViewport)
    && Math.abs(savedViewport.xMin - 50) < 1e-9 && Math.abs(savedViewport.xMax - 800) < 1e-9,
    JSON.stringify({ savedViewport, savedAfter }));
  await page.click('#tg-compare-reset-view');
  await sleep(250);
  const afterRangeReset = await compareChartState();
  const rangeInputs = await page.eval(`({
    xMin: Number(document.getElementById('xmin').value), xMax: Number(document.getElementById('xmax').value),
    yMin: Number(document.getElementById('ymin').value), yMax: Number(document.getElementById('ymax').value),
  })`);
  check('Reset view returns to the viewport frame and puts it back in the sidebar',
    Math.abs(afterRangeReset.xMin - 50) < 1e-9 && Math.abs(afterRangeReset.xMax - 800) < 1e-9
    && Math.abs(afterRangeReset.yMin - 5) < 1e-9 && Math.abs(afterRangeReset.yMax - 70) < 1e-9
    && JSON.stringify(rangeInputs) === JSON.stringify({ xMin: 50, xMax: 800, yMin: 5, yMax: 70 }),
    JSON.stringify({ chart: afterRangeReset, inputs: rangeInputs }));

  const fit = await compareChartState();
  await wheelCompare(-120);
  await sleep(250);
  const zoomed = await compareChartState();
  check('the wheel zooms frequency only', zoomed.xMax / zoomed.xMin < fit.xMax / fit.xMin * 0.999
    && Math.abs(zoomed.yMin - fit.yMin) < 1e-9 && Math.abs(zoomed.yMax - fit.yMax) < 1e-9,
  JSON.stringify({ fitX: fit.xMax / fit.xMin, zoomedX: zoomed.xMax / zoomed.xMin, fitY: [fit.yMin, fit.yMax], zoomedY: [zoomed.yMin, zoomed.yMax] }));
  check('the wheel holds the frequency under the cursor', Math.abs(zoomed.anchorX / fit.anchorX - 1) < 0.002,
    JSON.stringify({ before: fit.anchorX, after: zoomed.anchorX }));

  await wheelCompare(-120, { ctrl: true });
  await sleep(250);
  const ampZoomed = await compareChartState();
  check('Ctrl+wheel zooms amplitude only and holds its value',
    Math.abs(ampZoomed.xMin - zoomed.xMin) < 1e-9 && Math.abs(ampZoomed.xMax - zoomed.xMax) < 1e-9
    && (ampZoomed.yMax - ampZoomed.yMin) < (zoomed.yMax - zoomed.yMin) * 0.999
    && Math.abs(ampZoomed.anchorY - zoomed.anchorY) < 0.01,
    JSON.stringify({ x: [ampZoomed.xMin, ampZoomed.xMax], y: [ampZoomed.yMin, ampZoomed.yMax], anchor: [zoomed.anchorY, ampZoomed.anchorY] }));

  await dragCompare({ dx: 70, dy: 40 });
  await sleep(250);
  const panned = await compareChartState();
  check('dragging pans both axes and keeps their spans',
    Math.abs(Math.log10(panned.xMax / panned.xMin) - Math.log10(ampZoomed.xMax / ampZoomed.xMin)) < 0.002
    && Math.abs((panned.yMax - panned.yMin) - (ampZoomed.yMax - ampZoomed.yMin)) < 0.05
    && panned.xMin < ampZoomed.xMin && panned.yMin > ampZoomed.yMin,
    JSON.stringify({ before: [ampZoomed.xMin, ampZoomed.yMin], after: [panned.xMin, panned.yMin] }));

  await dragCompare({ fromX: 0.3, fromY: 0.7, dx: panned.plotWidth * 0.4, dy: -panned.plotHeight * 0.4, alt: true });
  await sleep(250);
  const boxed = await compareChartState();
  const boxX = Math.log10(boxed.xMax / boxed.xMin) / Math.log10(panned.xMax / panned.xMin);
  const boxY = (boxed.yMax - boxed.yMin) / (panned.yMax - panned.yMin);
  check('Alt+drag box-zooms to the dragged area', Math.abs(boxX - 0.4) < 0.03 && Math.abs(boxY - 0.4) < 0.03,
    JSON.stringify({ boxX, boxY, boxed: [boxed.xMin, boxed.xMax, boxed.yMin, boxed.yMax] }));

  const beforeTheme = await compareChartState();
  await page.eval('applyTheme("dark")');
  await sleep(250);
  const afterTheme = await compareChartState();
  check('a theme switch repaints the comparison chart without losing the view', await page.eval(
    'document.documentElement.getAttribute("data-theme") === "dark"'
    + ' && tgUi.compareChart.options.scales.x.ticks.color === "#94a3b8"',
  ) && Math.abs(afterTheme.xMin - beforeTheme.xMin) < 1e-9
    && Math.abs(afterTheme.xMax - beforeTheme.xMax) < 1e-9
    && Math.abs(afterTheme.yMin - beforeTheme.yMin) < 1e-9
    && Math.abs(afterTheme.yMax - beforeTheme.yMax) < 1e-9,
  JSON.stringify({ before: beforeTheme, after: afterTheme }));

  await page.click('#tg-compare-reset-view');
  await sleep(250);
  const reset = await compareChartState();
  check('Reset view returns to the viewport frame again', Math.abs(reset.xMin - fit.xMin) < 1e-6
    && Math.abs(reset.xMax - fit.xMax) < 1e-6
    && Math.abs(reset.yMin - fit.yMin) < 1e-6
    && Math.abs(reset.yMax - fit.yMax) < 1e-6,
  JSON.stringify({ frame: [fit.xMin, fit.xMax, fit.yMin, fit.yMax], reset: [reset.xMin, reset.xMax, reset.yMin, reset.yMax] }));

  // --- right-click: the main chart's menu surface, plus the three overlay layers ----------
  const openCompareMenu = () => page.eval(`(() => {
    const chart = tgUi.compareChart;
    const a = chart.chartArea;
    const r = chart.canvas.getBoundingClientRect();
    chart.canvas.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + a.left + a.width / 2, clientY: r.top + a.top + a.height / 2,
    }));
    const menu = document.getElementById('compare-context-menu');
    return {
      open: menu.style.display === 'block',
      reset: !!menu.querySelector('[data-compare-action="reset"]'),
      save: !!menu.querySelector('[data-compare-action="save"]'),
      items: [...menu.querySelectorAll('[data-compare-layer]')].map(el => ({
        layer: el.dataset.compareLayer,
        checked: el.getAttribute('aria-checked'),
        count: el.querySelector('[data-compare-count]').textContent,
      })),
    };
  })()`);

  const menu = await openCompareMenu();
  check('right-click opens the comparison menu with every layer and its count',
    menu.open && menu.reset && menu.save
    && menu.items.length === 3
    && menu.items[0].layer === 'windows' && menu.items[0].count === '1'
    && menu.items[1].layer === 'peaks' && menu.items[1].count === '3'
    && menu.items[2].layer === 'points' && menu.items[2].count === '1'
    && menu.items.every(item => item.checked === 'true'),
    JSON.stringify(menu));

  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="windows"]').click()`);
  await sleep(200);
  check('turning zoom windows off removes the box and keeps the menu open', await page.eval(
    'document.getElementById("compare-context-menu").style.display === "block"'
    + ' && document.querySelector(\'#compare-context-menu [data-compare-layer="windows"]\').getAttribute("aria-checked") === "false"'
    + ' && Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length === 0',
  ));
  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="windows"]').click()`);
  await sleep(200);
  check('turning zoom windows back on draws the box again', await page.eval(
    'Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length === 1',
  ));

  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="peaks"]').click()`);
  await sleep(200);
  check('the comparison menu turns auto peaks off with the sidebar switch, keeping user points',
    await page.eval(
      '!tgUi.compareChart.data.datasets.some(d => /^Auto peak · /.test(d.label))'
      + ' && tgUi.compareChart.data.datasets.some(d => /^User point · /.test(d.label))'
      + ' && !document.getElementById("show-auto-peak-markers").checked'
      + ' && tgUi.compareLayers.peaks === false',
    ),
    await page.eval('JSON.stringify({ sidebar: document.getElementById("show-auto-peak-markers").checked, layer: tgUi.compareLayers.peaks })'));
  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="peaks"]').click()`);
  await sleep(200);
  check('turning auto peaks back on checks the switch and redraws them', await page.eval(
    'tgUi.compareChart.data.datasets.some(d => /^Auto peak · /.test(d.label))'
    + ' && document.getElementById("show-auto-peak-markers").checked'
    + ' && tgUi.compareLayers.peaks === true',
  ));

  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="points"]').click()`);
  await sleep(200);
  check('turning user points off removes only that layer', await page.eval(
    '!tgUi.compareChart.data.datasets.some(d => /^User point · /.test(d.label))'
    + ' && tgUi.compareChart.data.datasets.some(d => /^Auto peak · /.test(d.label))',
  ));
  await page.eval(`document.querySelector('#compare-context-menu [data-compare-layer="points"]').click()`);
  await sleep(200);

  await page.eval('document.body.click()');
  check('clicking away closes the menu', await page.eval(
    'document.getElementById("compare-context-menu").style.display === "none"',
  ));

  await wheelCompare(-120);
  await sleep(200);
  await openCompareMenu();
  await page.eval(`document.querySelector('#compare-context-menu [data-compare-action="reset"]').click()`);
  await sleep(250);
  const menuReset = await compareChartState();
  check('right-click Reset view returns to the viewport frame', Math.abs(menuReset.xMin - fit.xMin) < 1e-6
    && Math.abs(menuReset.xMax - fit.xMax) < 1e-6
    && Math.abs(menuReset.yMax - fit.yMax) < 1e-6,
  JSON.stringify({ frame: [fit.xMin, fit.xMax], reset: [menuReset.xMin, menuReset.xMax] }));

  const download = await page.eval(`(async () => {
    const captured = [];
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      captured.push({ href: String(this.href).slice(0, 22), download: this.download });
    };
    const chart = tgUi.compareChart;
    const a = chart.chartArea;
    const r = chart.canvas.getBoundingClientRect();
    chart.canvas.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: r.left + a.left + a.width / 2, clientY: r.top + a.top + a.height / 2,
    }));
    document.querySelector('#compare-context-menu [data-compare-action="save"]').click();
    const submenuOpen = !document.getElementById('compare-save-submenu').hidden;
    document.querySelector('#compare-context-menu [data-compare-format="png"]').click();
    await new Promise(resolve => setTimeout(resolve, 900));
    HTMLAnchorElement.prototype.click = original;
    return { captured, submenuOpen, theme: document.documentElement.getAttribute('data-theme') };
  })()`);
  check('the menu saves the comparison as a PNG and puts the theme back',
    download.submenuOpen && download.captured.length === 1
    && download.captured[0].download === 'emc-comparison-chart.png'
    && download.captured[0].href === 'data:image/png;base64,'
    && download.theme === 'dark',
    JSON.stringify(download));

  // --- the three management panels the main page carries -------------------
  const panels = await page.eval(`(() => {
    const rows = id => [...document.querySelectorAll('#' + id + ' tbody tr')]
      .map(tr => tr.innerText.replace(/\\s+/g, ' ').trim());
    return {
      titles: [...document.querySelectorAll('#tg-compare-panels h4')].map(el => el.textContent.trim()),
      notes: [...document.querySelectorAll('#tg-compare-panels .tg-compare-panel-note')].map(el => el.textContent.trim()),
      windows: rows('tg-compare-windows-table'),
      peaks: rows('tg-compare-peaks-table'),
      points: rows('tg-compare-points-table'),
    };
  })()`);
  check('Compare carries the three management panels', JSON.stringify(panels.titles) === JSON.stringify([
    'Report Zoom Windows', 'Automated Limit Exceedance Peaks', 'User Selected Points',
  ]), JSON.stringify(panels.titles));
  check('the zoom window panel lists the captured window with its ranges', panels.windows.length === 1
    && /Low band/.test(panels.windows[0]) && /30 – 500/.test(panels.windows[0]) && /20 – 60/.test(panels.windows[0])
    && /With Variac/.test(panels.windows[0]) && /Focus view/.test(panels.windows[0]),
  JSON.stringify(panels.windows));
  check('the peaks panel lists all three exceedances, worst first', panels.peaks.length === 3
    && /Without Variac/.test(panels.peaks[0]) && /52\.00/.test(panels.peaks[0]) && /\+12\.00 dB/.test(panels.peaks[0])
    && /With Variac/.test(panels.peaks[1]) && /58\.00/.test(panels.peaks[1]) && /\+11\.00 dB/.test(panels.peaks[1]),
  JSON.stringify(panels.peaks));
  check('the points panel lists the flagged point with its target and margin', panels.points.length === 1
    && /Without Variac/.test(panels.points[0]) && /H1 emission/.test(panels.points[0])
    && /52\.00/.test(panels.points[0]) && /CISPR 11 Class B/.test(panels.points[0]) && /\+12\.00 dB/.test(panels.points[0])
    && /Delete/.test(panels.points[0]),
  JSON.stringify(panels.points));

  await page.eval(`(() => {
    const input = document.querySelector('#tg-compare-windows-table [data-compare-window-visible]');
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(250);
  check('Box in the window panel hides the drawn window and unchecks its row', await page.eval(
    'projectState.project.graphs.h2.zoomWindows[0].visible === false'
    + ' && Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length === 0'
    + ' && !document.querySelector("#tg-compare-windows-table [data-compare-window-visible]").checked',
  ));
  await page.eval(`(() => {
    const input = document.querySelector('#tg-compare-windows-table [data-compare-window-visible]');
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(250);
  check('ticking Box again brings the window back', await page.eval(
    'projectState.project.graphs.h2.zoomWindows[0].visible === true'
    + ' && Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length === 1',
  ));

  await page.eval(`document.querySelector('#tg-compare-windows-table [data-compare-window-focus]').click()`);
  await sleep(250);
  const focused = await compareChartState();
  check('Focus view points the comparison chart at the window', Math.abs(focused.xMin - 30) < 1e-6
    && Math.abs(focused.xMax - 500) < 1e-6 && Math.abs(focused.yMin - 20) < 1e-6 && Math.abs(focused.yMax - 60) < 1e-6,
  JSON.stringify({ x: [focused.xMin, focused.xMax], y: [focused.yMin, focused.yMax] }));

  // --- capturing the comparison's own current view ---------------------------------------
  await page.eval('tgCompareApplyView(100, 300, 10, 50)');
  await sleep(250);
  const captured = await page.eval(`(() => {
    document.getElementById('tg-compare-capture').click();
    return {
      h1: projectState.project.graphs.h1.zoomWindows.map(w => [w.name, w.xMin, w.xMax, w.yMin, w.yMax]),
      h2: projectState.project.graphs.h2.zoomWindows.length,
      h3: projectState.project.graphs.h3.zoomWindows.length,
      rows: [...document.querySelectorAll('#tg-compare-windows-table tbody tr')]
        .map(tr => tr.innerText.replace(/\\s+/g, ' ').trim()),
    };
  })()`);
  check('Capture current view writes the frame onto every compared view',
    captured.h1.length === 1 && captured.h2 === 2 && captured.h3 === 1
    && JSON.stringify(captured.h1[0].slice(1)) === JSON.stringify([100, 300, 10, 50]),
  JSON.stringify(captured));
  check('the windows panel lists the captured frame once per view', captured.rows.length === 4
    && captured.rows.filter(r => /100 – 300/.test(r) && /10 – 50/.test(r)).length === 3,
  JSON.stringify(captured.rows));

  const capturedAgain = await page.eval(`(() => {
    document.getElementById('tg-compare-capture').click();
    return projectState.project.graphs.h1.zoomWindows.length + projectState.project.graphs.h2.zoomWindows.length
      + projectState.project.graphs.h3.zoomWindows.length;
  })()`);
  check('capturing the same frame again adds no duplicates', capturedAgain === 4, String(capturedAgain));

  await page.eval(`document.querySelector('#tg-compare-points-table [data-compare-point-delete]').click()`);
  await sleep(250);
  check('Delete in the points panel removes the flag from its graph', await page.eval(
    'projectState.project.graphs.h1.markers.length === 0'
    + ' && /No user selected points/.test(document.querySelector("#tg-compare-points-table").innerText)',
  ));

  await page.click('#tg-compare-back');
  check('Back returns to Coverage', await page.eval(
    '!document.getElementById("tg-coverage-card").hidden'
    + ' && document.getElementById("tg-compare-card").hidden'
    + ' && !tgUi.compareChart',
  ));
  check('the picks survive the round trip', await page.eval(
    'document.querySelectorAll("#tg-compare-chips .tg-compare-chip").length === 3',
  ));

  await page.click('#tg-compare-mode');
  check('turning Compare mode off keeps the picks', await page.eval(
    'document.getElementById("tg-compare-mode").getAttribute("aria-pressed") === "false"'
    + ' && document.querySelectorAll("#tg-compare-chips .tg-compare-chip").length === 3',
  ));

  await page.click('#tg-compare-clear');
  check('Clear empties the tray', await page.eval(
    'tgUi.compare.length === 0'
    + ' && document.getElementById("tg-compare-run").disabled'
    + ' && document.querySelectorAll("#tg-compare-chips .tg-compare-chip").length === 0',
  ));

  // The page must not have leaked a chart or a mode class after leaving Coverage.
  await page.click('#tg-coverage-back');
  check('leaving Coverage removes both workspace modes', await page.eval(
    '!document.querySelector(".main-panel").classList.contains("tg-coverage-mode")'
    + ' && !document.querySelector(".main-panel").classList.contains("tg-compare-mode")'
    + ' && !tgUi.compareChart',
  ));
  check('the Viewport Range panel goes back to the active view after Compare', await page.eval(
    'Number(document.getElementById("xmin").value) === 50'
    + ' && Number(document.getElementById("xmax").value) === 800'
    + ' && Number(document.getElementById("ymin").value) === 5'
    + ' && Number(document.getElementById("ymax").value) === 70',
  ), await page.eval('["xmin","xmax","ymin","ymax"].map(id => document.getElementById(id).value).join(",")'));

  // The comparison menu must not have taken the main chart's menu with it.
  await page.eval(`(() => {
    const canvas = document.getElementById('emcChart');
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true,
      clientX: rect.left + 80, clientY: rect.top + 80,
    }));
  })()`);
  check('the main chart menu still opens and the comparison menu stays away', await page.eval(
    'document.getElementById("chart-context-menu").style.display === "block"'
    + ' && document.getElementById("compare-context-menu").style.display === "none"',
  ));
  await page.eval('document.body.click()');
} catch (err) {
  console.error('ERR', err && err.stack || err);
  failures++;
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nall compare checks passed' : `\n${failures} compare check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
