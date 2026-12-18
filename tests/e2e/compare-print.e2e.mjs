// End-to-end check of the comparison's printable report.
//
//   node tests/e2e/compare-print.e2e.mjs
//   PORT=8811 CDP_PORT=9411 node tests/e2e/compare-print.e2e.mjs
//
// The project is built through the real model helpers, Compare is opened through the app's
// own entry point, and every assertion reads the report window the app actually opened: its
// pages, tables, Chart.js instances and document title. Nothing is stubbed except
// window.open, so the test can capture the popup it would otherwise open.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8811);
const CDP_PORT = Number(process.env.CDP_PORT || 9411);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.til': 'application/octet-stream',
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
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1400 });

  const ids = await page.eval(`(() => {
    function sweep(peakFreq, peakAmp, offset) {
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 600; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 600);
        let a = 30 + 5 * Math.sin(i / 19) + offset;
        if (Math.abs(Math.log10(f / peakFreq)) < 0.006) a = peakAmp;
        freqs.push(f);
        amps.push(a);
      }
      return { freqs, amps };
    }
    function makeGraph(id, name, testId, peakFreq, peakAmp, offset) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      const data = sweep(peakFreq, peakAmp, offset);
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false,
        freqs: data.freqs, amps: data.amps }];
      g.limits = {
        'limit-cispr11-b-3m': {
          label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
          defaultChecked: true,
          data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
        },
        'limit-imported-high': {
          label: 'In-house 90 dB', color: '#111827', thickness: 1, dashType: 'dashed',
          defaultChecked: true,
          data: [{ x: 30, y: 90 }, { x: 1000, y: 90 }],
        },
        'limit-imported-unchecked': {
          label: 'Unchecked 150 dB', color: '#9ca3af', thickness: 1, dashType: 'dashed',
          defaultChecked: false,
          data: [{ x: 30, y: 150 }, { x: 1000, y: 150 }],
        },
      };
      g.limitCheckedStates = {
        'limit-cispr11-b-3m': true,
        'limit-imported-high': true,
        'limit-imported-unchecked': false,
      };
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Compare print demo', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eutA = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const modeA = LDV.addMode(p, eutA.id, { name: 'Small Load' });
    const eutB = LDV.addEut(p, { name: 'EUT B', serial: 'B1' });
    const modeB = LDV.addMode(p, eutB.id, { name: 'Full Load' });
    const t2 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'Test 2', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t10 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'Test 10', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const tB = LDV.addTest(p, { eutId: eutB.id, modeId: modeB.id, name: 'Full Load run', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const g2 = makeGraph('g2', 'H2', t2.id, 120, 52, 0);
    const g10 = makeGraph('g10', 'H10', t10.id, 300, 58, 2);
    const gB = makeGraph('gB', 'HB', tB.id, 80, 48, -1);
    // The comparison has two traces on one view, so the lighter second colour is exercised.
    const second = sweep(600, 45, 1);
    g10.traces.push({ id: 'g10-t2', label: 'H10 second sweep', borderColor: '#10b981', hidden: false,
      freqs: second.freqs, amps: second.amps });
    g2.markers = [{ freq: 120, amp: 52, trace: 'g2-t' }];
    g10.markers = [{ freq: 300, amp: 58, trace: 'g10-t' }];
    [g2, g10, gB].forEach((g) => {
      g.zoomWindows = [{ name: 'Zoom Area Profile 1', xMin: 100, xMax: 300, yMin: 10, yMax: 50, visible: true, enabled: true }];
    });
    g2.zoomWindows.push({ name: 'Hidden frame', xMin: 400, xMax: 500, yMin: 20, yMax: 40, visible: false, enabled: false });
    LDV.addRun(p, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t10.id, { views: { horizontal: 'g10' }, date: '2026-10-28T09:00:00.000Z' });
    LDV.addRun(p, tB.id, { views: { horizontal: 'gB' }, date: '2026-10-29T09:00:00.000Z' });
    // A view outside the comparison: it must never appear in the package.
    const other = LDV.createGraphShape('other', 'Unrelated H', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    other.traces = [{ id: 'other-t', label: 'other', borderColor: '#000', hidden: false, freqs: [30, 1000], amps: [10, 20] }];
    p.graphs.other = other;
    p.currentGraphId = 'g2';
    tgResetForProject();
    loadGraphIntoUI('g2');
    renderTabBar();
    tgRender();
    // Picks arrive out of order; the comparison must sort them.
    tgUi.compare = [
      { testId: tB.id, view: 'horizontal' },
      { testId: t10.id, view: 'horizontal' },
      { testId: t2.id, view: 'horizontal' },
    ];
    // Auto exceedance markers are opt-in and the sidebar checkbox leads them; this report is
    // about the overlay layers, so switch them on before opening the comparison.
    const autoPeaks = document.getElementById('show-auto-peak-markers');
    autoPeaks.checked = true;
    autoPeaks.dispatchEvent(new Event('change'));
    tgOpenCompare();
    return { t2: t2.id, t10: t10.id, tB: tB.id };
  })()`);
  await sleep(500);

  // Capture the report window without changing where it goes.
  await page.eval(`(() => {
    window.__reportWin = null;
    window.__reportOpenCalls = 0;
    const orig = window.open;
    window.open = function () {
      window.__reportOpenCalls += 1;
      const w = orig.apply(this, arguments);
      window.__reportWin = w;
      return w;
    };
  })()`);

  const waitForReport = () => page.waitFor(`(() => {
    const w = window.__reportWin;
    if (!w || w.closed) return false;
    const btn = w.document.getElementById('report-print');
    return !!btn && btn.disabled === false && w.document.querySelectorAll('.a4-page').length > 0;
  })()`, { timeoutMs: 25000 });

  // ---- comparison-only report (Print Current / header button) ---------------------------
  await page.eval('tgCompareApplyView(60, 400, 20, 70)');
  await sleep(150);
  await page.click('#tg-compare-print');
  await waitForReport();

  const only = await page.eval(`(() => {
    const w = window.__reportWin;
    const d = w.document;
    const pages = [...d.querySelectorAll('.a4-page')];
    const headings = pages.map(p => (p.querySelector('.header-block h2') || {}).textContent || '');
    const canvases = [...d.querySelectorAll('canvas')];
    const charts = canvases.map(c => {
      const chart = w.Chart.getChart(c);
      return chart ? {
        datasets: chart.data.datasets.map(ds => ({ label: ds.label, color: ds.borderColor, dash: ds.borderDash, data: ds.data.length, overlay: !!ds.reportOverlay })),
        scales: { xMin: chart.scales.x.min, xMax: chart.scales.x.max, yMin: chart.scales.y.min, yMax: chart.scales.y.max },
        annotations: Object.keys((chart.options.plugins.annotation || {}).annotations || {}),
      } : null;
    }).filter(Boolean);
    const measurementRows = [...d.querySelectorAll('.measurement-table tbody tr')].map(tr => tr.innerText.replace(/\\s+/g, ' ').trim());
    const tables = [...d.querySelectorAll('table')].map(t => ({ id: t.className, rows: t.querySelectorAll('tbody tr').length }));
    return {
      reportCalls: window.__reportOpenCalls,
      title: d.title,
      pages: pages.length,
      headings,
      rows: measurementRows,
      tables,
      charts,
      swatches: [...d.querySelectorAll('.measurement-table .compare-swatch')].map(s => getComputedStyle(s).backgroundColor),
      reportTables: [...d.querySelectorAll('table')].map(t => ({
        header: (t.querySelector('thead') || {}).textContent || '',
        rows: [...t.querySelectorAll('tbody tr')].map(tr => (tr.textContent || '').replace(/\\s+/g, ' ').trim()),
      })),
      footer: (pages[0].querySelector('.report-footer') || {}).textContent,
    };
  })()`);

  check('Print comparison opens one report window', only.reportCalls === 1, JSON.stringify({ calls: only.reportCalls }));
  check('the report is titled as an EMC report with a measurement-comparison first page',
    only.title === 'EMC Compliance Evaluation Report' && only.headings[0] === 'Measurement Comparison',
    JSON.stringify({ title: only.title, first: only.headings[0] }));
  check('the measurement table has every pick, sorted, with the palette swatches',
    only.rows.length === 3
      && /Test 2/.test(only.rows[0]) && /Test 10/.test(only.rows[1]) && /Full Load run/.test(only.rows[2])
      && JSON.stringify(only.swatches) === JSON.stringify(['rgb(37, 99, 235)', 'rgb(16, 185, 129)', 'rgb(139, 92, 246)']),
    JSON.stringify({ rows: only.rows, swatches: only.swatches }));

  const overview = only.charts[0];
  check('the overlay has one dataset per trace, one per checked limit, and the two overlay layers',
    !!overview && overview.datasets.filter(d => !d.overlay && !/^Limit · /.test(d.label)).length === 4
      && overview.datasets.filter(d => /^Limit · /.test(d.label)).length === 2
      && overview.datasets.filter(d => /^Auto peak · /.test(d.label)).length === 3
      && overview.datasets.filter(d => /^User point · /.test(d.label)).length === 2,
    JSON.stringify(overview && overview.datasets.map(d => d.label)));

  const expectedFit = await page.eval(`(() => {
    const measurements = LDV.comparisonMeasurements(projectState.project, tgUi.compare);
    return LDV.comparisonFitRange(measurements);
  })()`);
  check('the figure is fitted to all traces and checked limits, not the zoomed screen',
    !!overview
      && Math.abs(overview.scales.xMin - expectedFit.xMin) < 1e-6
      && Math.abs(overview.scales.xMax - expectedFit.xMax) < 1e-6
      && Math.abs(overview.scales.yMin - expectedFit.yMin) < 1e-6
      && Math.abs(overview.scales.yMax - expectedFit.yMax) < 1e-6
      && overview.scales.xMin < 60 && overview.scales.xMax > 400,
    JSON.stringify({ chart: overview && overview.scales, fit: expectedFit }));

  check('the checked 90 dB limit is inside the fitted axes and the unchecked 150 dB one is not',
    overview.scales.yMax >= 90 && overview.scales.yMax < 150,
    JSON.stringify({ yMax: overview.scales.yMax }));

  check('window boxes are drawn for visible windows only', !!overview && overview.annotations.length === 3,
    JSON.stringify(overview && overview.annotations));

  check('the aggregate tables are present with rows',
    only.tables.some(t => t.rows === 3) && only.tables.some(t => t.rows === 3)
      && /Report Zoom Windows/.test(only.headings.join(' '))
      && /Limit Exceedance Peaks/.test(only.headings.join(' '))
      && /User Selected Points/.test(only.headings.join(' ')),
    JSON.stringify(only.headings));

  const peaksTable = only.reportTables.find(t => /Strictest limit/.test(t.header));
  check('the peaks table is worst first with the strictest limit and overshoot',
    !!peaksTable && peaksTable.rows.length === 3
      && /\+12\.00 dB/.test(peaksTable.rows[0]) && /\+11\.00 dB/.test(peaksTable.rows[1])
      && /\+8\.00 dB/.test(peaksTable.rows[2]) && /40\.00/.test(peaksTable.rows[0]),
    JSON.stringify(peaksTable && peaksTable.rows));

  const pointsTable = only.reportTables.find(t => /Reference target/.test(t.header));
  check('the points table carries its target and delta margin',
    !!pointsTable && pointsTable.rows.length === 2
      && /CISPR 11 Class B/.test(pointsTable.rows[0]) && /\+12\.00 dB/.test(pointsTable.rows[0])
      && /CISPR 11 Class B/.test(pointsTable.rows[1]) && /\+11\.00 dB/.test(pointsTable.rows[1]),
    JSON.stringify(pointsTable && pointsTable.rows));

  check('the enabled frames group into one appendix page', only.headings.filter(h => /^Appendix — /.test(h)).length === 1,
    JSON.stringify(only.headings));

  check('the sidebar print controls say what they print while Compare is open',
    await page.eval(`/Print comparison/.test(document.getElementById('btn-print-current').textContent)
      && /Print all compared/.test(document.getElementById('btn-print-all').textContent)
      && !document.getElementById('tg-compare-print').disabled`));

  // ---- the package (Print All) -----------------------------------------------------------
  await page.eval('window.__reportWin = null; document.getElementById("btn-print-all").click()');
  await waitForReport();
  const pack = await page.eval(`(() => {
    const w = window.__reportWin;
    const d = w.document;
    const headings = [...d.querySelectorAll('.a4-page .header-block h2')].map(h => h.textContent);
    const pages = [...d.querySelectorAll('.a4-page')];
    return {
      headings,
      pages: pages.length,
      volumeSections: headings.filter(h => /^View \\d+ of 3 — /.test(h)),
      appendix: headings.filter(h => /^Appendix — /.test(h)),
      overviewCanvases: [...d.querySelectorAll('canvas')].length,
      zoomGrids: [...d.querySelectorAll('.zoom-grid')].length,
      unrelated: headings.some(h => /Unrelated H/.test(h)),
      comparison: headings.some(h => h === 'Measurement Comparison'),
    };
  })()`);
  check('Print All in Compare is the comparison plus exactly one section per compared view',
    pack.comparison && pack.volumeSections.length === 3 && !pack.unrelated,
    JSON.stringify({ comparison: pack.comparison, views: pack.volumeSections, unrelated: pack.unrelated }));
  check('the package does not reprint the grouped zoom frames inside per-view sections',
    pack.appendix.length === 1 && pack.zoomGrids === 0,
    JSON.stringify({ appendix: pack.appendix, zoomGrids: pack.zoomGrids }));

  // ---- Print Selected restricted to two measurements ------------------------------------
  await page.click('#btn-print-selected');
  await page.waitFor(`(() => {
    const panel = document.getElementById('print-select-panel');
    return panel && getComputedStyle(panel).display !== 'none' && document.querySelectorAll('.print-select-cb').length === 3;
  })()`, { timeoutMs: 5000 });
  await page.eval(`(() => {
    const boxes = [...document.querySelectorAll('.print-select-cb')];
    boxes[1].checked = false;
    window.__reportWin = null;
    document.getElementById('btn-print-selected-go').click();
  })()`);
  await waitForReport();
  const selected = await page.eval(`(() => {
    const d = window.__reportWin.document;
    return [...d.querySelectorAll('.a4-page .header-block h2')].map(h => h.textContent);
  })()`);
  const selectedViews = selected.filter(h => /^View \d+ of 2 — /.test(h));
  check('Print Selected is the same package for the checked subset only',
    selectedViews.length === 2 && !selected.some(h => /Unrelated H/.test(h)),
    JSON.stringify({ views: selectedViews }));

  // Below two measurements the picker refuses rather than printing a one-series comparison.
  await page.click('#btn-print-selected');
  await page.waitFor("getComputedStyle(document.getElementById('print-select-panel')).display !== 'none'", { timeoutMs: 5000 });
  const refused = await page.eval(`(() => {
    const boxes = [...document.querySelectorAll('.print-select-cb')];
    boxes.forEach((box, index) => { box.checked = index === 0; });
    window.__reportWin = null;
    document.getElementById('btn-print-selected-go').click();
    return {
      toast: document.getElementById('tg-toast-text').textContent,
      win: !!window.__reportWin,
      panelOpen: getComputedStyle(document.getElementById('print-select-panel')).display !== 'none',
    };
  })()`);
  check('Print Selected refuses fewer than two measurements',
    /at least two/i.test(refused.toast) && !refused.win && refused.panelOpen,
    JSON.stringify(refused));
  await page.eval("document.getElementById('print-select-panel').style.display = 'none'");

  // ---- escaping and app state ------------------------------------------------------------
  await page.eval(`(() => {
    projectState.project.tests['${ids.t2}'].name = '<b>Bad</b> </script>';
    tgRenderCompare();
  })()`);
  await page.eval('window.__reportWin = null');
  await page.click('#tg-compare-print');
  await waitForReport();
  const escaped = await page.eval(`(() => {
    const d = window.__reportWin.document;
    const text = [...d.querySelectorAll('.measurement-table tbody tr')].map(tr => tr.innerText).join('\\n');
    return {
      text,
      literalBold: d.querySelectorAll('.measurement-table b').length,
      appState: {
        compareOpen: tgUi.compareOpen,
        chart: !!tgUi.compareChart,
        zoom: tgUi.compareView && { xMin: tgUi.compareView.xMin, xMax: tgUi.compareView.xMax },
        dirty: projectState.isDirty(),
      },
      errors: [],
    };
  })()`);
  check('user-controlled names are printed as text, never as markup',
    /<b>Bad<\/b>/.test(escaped.text) && escaped.literalBold === 0,
    JSON.stringify({ text: escaped.text.slice(0, 200), bold: escaped.literalBold }));
  check('printing leaves Compare open, its chart alive and the project undirtied',
    escaped.appState.compareOpen && escaped.appState.chart && !escaped.appState.dirty
      && Math.abs(escaped.appState.zoom.xMin - 60) < 1e-6 && Math.abs(escaped.appState.zoom.xMax - 400) < 1e-6,
    JSON.stringify(escaped.appState));

  // ---- outside Compare, Print All is still the project report ---------------------------
  check('the labels return to the project meanings once Compare closes', await page.eval(`(() => {
    tgCloseCompare();
    return /Print Current/.test(document.getElementById('btn-print-current').textContent)
      && /Print All/.test(document.getElementById('btn-print-all').textContent);
  })()`));
  await sleep(150);
  await page.eval('window.__reportWin = null; document.getElementById("btn-print-all").click()');
  await waitForReport();
  const projectReport = await page.eval(`(() => {
    const d = window.__reportWin.document;
    const headings = [...d.querySelectorAll('.a4-page .header-block h2')].map(h => h.textContent);
    return { headings, comparison: headings.some(h => /Measurement Comparison/.test(h)), unrelated: headings.some(h => /Unrelated H/.test(h)) };
  })()`);
  check('Print All outside Compare still prints the project report',
    projectReport.unrelated && !projectReport.comparison,
    JSON.stringify(projectReport));

  // ---- popup blocked ---------------------------------------------------------------------
  const blocked = await page.eval(`(() => {
    const orig = window.open;
    window.open = function () { return null; };
    document.getElementById('btn-print-current').click();
    window.open = orig;
    const toast = document.getElementById('tg-toast-text');
    return { toast: toast ? toast.textContent : '', open: !!window.__reportWin };
  })()`);
  check('a blocked pop-up is reported instead of throwing',
    /pop-up|pop-ups/i.test(blocked.toast) || /blocked/i.test(blocked.toast),
    JSON.stringify(blocked));

  // ---- memory saver ----------------------------------------------------------------------
  await page.eval(`(() => {
    tgOpenCompare();
    LDV.restoreAllGraphTracesFromCache(projectState.project.graphs, projectState.project.currentGraphId);
    LDV.graphDataCache.clear();
    ['g2', 'g10', 'gB'].forEach(id => {
      projectState.project.graphs[id].traces.forEach(t => LDV.unloadSingleTraceData(t));
    });
  })()`);
  await page.eval('window.__reportWin = null');
  await page.click('#tg-compare-print');
  await waitForReport();
  const memory = await page.eval(`(() => {
    const d = window.__reportWin.document;
    const canvases = [...d.querySelectorAll('canvas')];
    const chart = canvases.length ? window.__reportWin.Chart.getChart(canvases[0]) : null;
    const rows = d.querySelectorAll('.measurement-table tbody tr').length;
    return { datasets: chart ? chart.data.datasets.length : 0, rows,
      tracePoints: chart ? chart.data.datasets.reduce((n, ds) => n + (ds.data ? ds.data.length : 0), 0) : 0 };
  })()`);
  check('memory-saver-unloaded traces are restored before the report is built',
    memory.rows === 3 && memory.datasets > 0 && memory.tracePoints > 0,
    JSON.stringify(memory));

  check('the page raised no errors', page.errors.length === 0, JSON.stringify(page.errors.slice(0, 3)));
} catch (err) {
  console.error('TEST ERROR:', (err && err.stack) || err);
  failures++;
} finally {
  await browser.close();
  await new Promise((ok) => server.close(ok));
  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
