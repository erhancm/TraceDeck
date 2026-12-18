// End-to-end check of the per-view View Mode card: the sidebar control, the main chart,
// switching tabs, the comparison overlay, and the model/report reading the same setting.
//
//   node tests/e2e/view-mode.e2e.mjs
//   PORT=8811 CDP_PORT=9417 node tests/e2e/view-mode.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8811);
const CDP_PORT = Number(process.env.CDP_PORT || 9417);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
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
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  const ids = await page.eval(`(() => {
    function makeSweep(offset, bumpFreq, bumpAmp, count) {
      const freqs = []; const amps = [];
      for (let i = 0; i < count; i++) {
        const f = 30 * Math.pow(1000 / 30, i / (count - 1));
        let a = 28 + 4 * Math.sin(i / 13) + offset;
        if (Math.abs(Math.log10(f / bumpFreq)) < 0.01) a = bumpAmp;
        freqs.push(f); amps.push(a);
      }
      return { freqs, amps };
    }
    function makeGraph(id, name, testId, mode) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId; g.viewKind = 'horizontal';
      const a = makeSweep(0, 120, 52, 401);
      const b = makeSweep(3, 300, 58, 401);
      g.traces = [
        { id: id + '-ref', label: 'Reference sweep', borderColor: '#2563eb', hidden: false, freqs: a.freqs, amps: a.amps },
        { id: id + '-other', label: 'Other sweep', borderColor: '#10b981', hidden: false, freqs: b.freqs, amps: b.amps },
      ];
      g.limits = { 'limit-cispr11-b-3m': {
        label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
        defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
      } };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
      g.markers = [{ trace: 'Reference sweep', freq: 120, amp: 52 }];
      if (mode) g.viewMode = LDV.normalizeViewMode(mode);
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'View mode demo', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test 1', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test 2', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    makeGraph('g1', 'Graph 1', t1.id, null);
    makeGraph('g2', 'Graph 2', t2.id, null);
    LDV.addRun(p, t1.id, { views: { horizontal: 'g1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-28T09:00:00.000Z' });
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    return { t1: t1.id, t2: t2.id };
  })()`);

  await page.waitFor(`(() => {
    const ds = emcChart && emcChart.data.datasets.filter(d => d.traceId);
    return ds && ds.length === 2 && ds.every(d => d.data && d.data.length > 1);
  })()`, { timeoutMs: 8000 });
  await sleep(200);

  check('the sidebar has a View Mode card with every display mode', await page.eval(`(() => {
    const card = document.getElementById('tg-view-mode-card');
    const select = document.getElementById('view-mode-mode');
    if (!card || !select) return false;
    const values = Array.from(select.options).map(o => o.value);
    return JSON.stringify(values) === JSON.stringify(['overlay','focus','envelope','delta','exceedance'])
      && document.getElementById('view-mode-mode').value === 'overlay';
  })()`));

  const setMode = async (mode, extra = '') => {
    await page.eval(`(() => {
      const select = document.getElementById('view-mode-mode');
      select.value = ${JSON.stringify(mode)};
      select.dispatchEvent(new Event('change'));
      ${extra}
    })()`);
    await sleep(350);
  };

  // ---- Focus ---------------------------------------------------------------
  await setMode('focus');
  await page.waitFor(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    return ds.length === 2 && ds[0].borderColor === '#2563eb' && /^rgba/.test(ds[1].borderColor);
  })()`, { timeoutMs: 6000 });
  check('Focus ghosts unfocused traces and keeps the focused one full', await page.eval(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    return ds[0].traceId === 'g1-ref' && ds[0].borderColor === '#2563eb'
      && /^rgba\\(/.test(ds[1].borderColor) && ds[0].borderWidth > ds[1].borderWidth;
  })()`));
  // Choose the second trace as the focused one.
  await page.eval(`(() => {
    const sel = document.getElementById('view-mode-focus-trace');
    sel.value = 'g1-other';
    sel.dispatchEvent(new Event('change'));
  })()`);
  await sleep(300);
  await page.waitFor(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    return ds.length === 2 && ds[0].borderColor !== '#2563eb' && ds[1].borderColor === '#10b981';
  })()`, { timeoutMs: 6000 });
  check('the focused trace picker switches the full-ink trace and saves its id', await page.eval(
    `projectState.currentGraph.viewMode.mode === 'focus' && projectState.currentGraph.viewMode.focusTraceId === 'g1-other'`,
  ));

  // ---- Saved per graph -----------------------------------------------------
  await page.eval(`switchToGraph('g2')`);
  await sleep(350);
  check('a different graph has its own untouched Overlay mode', await page.eval(
    `document.getElementById('view-mode-mode').value === 'overlay' && !document.getElementById('view-mode-focus-row').offsetParent`,
  ));
  await page.eval(`switchToGraph('g1')`);
  await sleep(350);
  await page.waitFor(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    return ds.length === 2 && ds[0].borderColor !== '#2563eb' && ds[1].borderColor === '#10b981';
  })()`, { timeoutMs: 6000 });
  check('switching back restores the graph own focus mode', await page.eval(
    `document.getElementById('view-mode-mode').value === 'focus' && document.getElementById('view-mode-focus-trace').value === 'g1-other'`,
  ));

  // ---- Envelope ------------------------------------------------------------
  await setMode('envelope');
  await page.waitFor(`emcChart.data.datasets.some(d => /^Envelope/.test(d.label))`, { timeoutMs: 6000 });
  check('Envelope draws one min/max band and hides the individual trace datasets', await page.eval(`(() => {
    const env = emcChart.data.datasets.filter(d => /^Envelope/.test(d.label));
    const traces = emcChart.data.datasets.filter(d => d.traceId);
    const limits = emcChart.data.datasets.filter(d => /CISPR/.test(d.label));
    return env.length === 2 && traces.length === 0 && limits.length >= 1
      && env[0].legendHidden !== true && env[1].legendHidden === true && env[1].fill === '-1'
      && env[0].data.length > 1 && env[1].data.length > 1;
  })()`), await page.eval('emcChart.data.datasets.map(d => d.label).join(" | ")'));
  check('Envelope shows its appearance controls with the defaults', await page.eval(`(() => {
    const box = document.getElementById('view-mode-envelope-options');
    return !!box && box.offsetParent !== null
      && document.getElementById('view-mode-envelope-fill-opacity').value === '16'
      && document.getElementById('view-mode-envelope-edge-opacity').value === '100'
      && document.getElementById('view-mode-envelope-edge-width').value === '1.8'
      && document.getElementById('view-mode-envelope-fill').checked
      && document.getElementById('view-mode-envelope-upper').checked
      && document.getElementById('view-mode-envelope-lower').checked
      && document.getElementById('view-mode-envelope-fill-opacity-value').textContent === '16%'
      && document.getElementById('view-mode-envelope-edge-opacity-value').textContent === '100%'
      && document.getElementById('view-mode-envelope-edge-width-value').textContent === '1.8 px';
  })()`));
  await page.eval(`(() => {
    const setRange = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setRange('view-mode-envelope-fill-opacity', '40');
    setRange('view-mode-envelope-edge-opacity', '50');
    setRange('view-mode-envelope-edge-width', '3');
    const upper = document.getElementById('view-mode-envelope-upper');
    upper.checked = false;
    upper.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(350);
  await page.waitFor(`(() => {
    const env = emcChart.data.datasets.filter(d => /^Envelope/.test(d.label));
    return env.length === 2 && env[0].backgroundColor === 'rgba(37, 99, 235, 0.400)'
      && env[0].borderWidth === 0;
  })()`, { timeoutMs: 6000 });
  check('the envelope appearance controls restyle the live band and save on the view', await page.eval(`(() => {
    const env = emcChart.data.datasets.filter(d => /^Envelope/.test(d.label));
    const vm = projectState.currentGraph.viewMode;
    return env.length === 2
      && env[0].backgroundColor === 'rgba(37, 99, 235, 0.400)'
      && env[0].borderColor === 'rgba(37, 99, 235, 0.500)'
      && env[0].borderWidth === 0
      && Math.abs(env[1].borderWidth - 1.8) < 1e-9
      && env[1].fill === '-1'
      && vm.envelopeFillOpacity === 0.4 && vm.envelopeEdgeOpacity === 0.5
      && vm.envelopeEdgeWidth === 3 && vm.envelopeUpperEdge === false && vm.envelopeLowerEdge === true
      && document.getElementById('view-mode-envelope-fill-opacity-value').textContent === '40%'
      && document.getElementById('view-mode-envelope-edge-opacity-value').textContent === '50%'
      && document.getElementById('view-mode-envelope-edge-width-value').textContent === '3.0 px';
  })()`), await page.eval('JSON.stringify(projectState.currentGraph.viewMode)'));
  // Put the defaults back so the later comparison checks start from the documented style.
  await page.eval(`(() => {
    const setRange = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setRange('view-mode-envelope-fill-opacity', '16');
    setRange('view-mode-envelope-edge-opacity', '100');
    setRange('view-mode-envelope-edge-width', '1.8');
    ['view-mode-envelope-fill', 'view-mode-envelope-upper', 'view-mode-envelope-lower'].forEach((id) => {
      const cb = document.getElementById(id);
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
  })()`);
  await sleep(350);
  await page.waitFor(`(() => {
    const env = emcChart.data.datasets.filter(d => /^Envelope/.test(d.label));
    return env.length === 2 && env[0].borderColor === '#2563eb' && env[0].backgroundColor === 'rgba(37, 99, 235, 0.160)';
  })()`, { timeoutMs: 6000 });

  // ---- Delta ---------------------------------------------------------------
  await setMode('delta');
  check('the envelope appearance controls hide outside Envelope', await page.eval(
    `!document.getElementById('view-mode-envelope-options').offsetParent`,
  ));
  await page.waitFor(`(() => {
    const y = emcChart.options.scales.y;
    return y && y.title && y.title.text === 'Δ Amplitude (dB)' && y.min < 0 && y.max > 0;
  })()`, { timeoutMs: 6000 });
  check('Delta plots relative amplitudes, hides limits, and gives a symmetric delta axis', await page.eval(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    const limits = emcChart.data.datasets.filter(d => /CISPR/.test(d.label));
    const ref = ds.find(d => d.traceId === 'g1-ref');
    const other = ds.find(d => d.traceId === 'g1-other');
    const y = emcChart.options.scales.y;
    return ds.length === 2 && limits.length === 0
      && ref.data.every(p => Math.abs(p.y) < 1e-9)
      && other.data.some(p => Math.abs(p.y) > 1)
      && Math.abs(y.min + y.max) < 1e-9;
  })()`), await page.eval('JSON.stringify({ y: emcChart.options.scales.y.title.text, range: [emcChart.options.scales.y.min, emcChart.options.scales.y.max], labels: emcChart.data.datasets.map(d => d.label) })'));
  check('the sidebar still shows the raw viewport range while delta is active', await page.eval(
    `document.getElementById('ymin').value === '0' && document.getElementById('ymax').value === '80'`,
  ));
  await setMode('overlay');
  await page.waitFor(`(() => {
    const y = emcChart.options.scales.y;
    return y && y.title && /^Amplitude/.test(y.title.text) && emcChart.data.datasets.some(d => /CISPR/.test(d.label));
  })()`, { timeoutMs: 6000 });
  check('leaving Delta restores the raw amplitude axis and limit lines', await page.eval(`(() => {
    const y = emcChart.options.scales.y;
    return y.min === 0 && y.max === 80 && emcChart.data.datasets.filter(d => d.traceId).length === 2;
  })()`), await page.eval('JSON.stringify([emcChart.options.scales.y.min, emcChart.options.scales.y.max])'));

  // ---- Exceedance-only -----------------------------------------------------
  await setMode('exceedance');
  await page.waitFor(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    return ds.length === 2 && ds.every(d => d.segment && typeof d.segment.borderColor === 'function');
  })()`, { timeoutMs: 6000 });
  check('Exceedance-only styles each trace segment against the checked limit', await page.eval(`(() => {
    const ds = emcChart.data.datasets.filter(d => d.traceId);
    const seg = ds[0].segment;
    const over = seg.borderColor({ p0: { parsed: { x: 120, y: 52 } }, p1: { parsed: { x: 130, y: 50 } } });
    const under = seg.borderColor({ p0: { parsed: { x: 400, y: 25 } }, p1: { parsed: { x: 420, y: 26 } } });
    const limits = emcChart.data.datasets.filter(d => /CISPR/.test(d.label));
    return over === '#2563eb' && under !== '#2563eb' && limits.length >= 1;
  })()`));

  // ---- Comparison overlay uses the owning graph's mode ----------------------
  const cmp = await page.eval(`(() => {
    tgUi.compare = [{ testId: ${JSON.stringify(ids.t1)}, view: 'horizontal' }, { testId: ${JSON.stringify(ids.t2)}, view: 'horizontal' }];
    tgOpenCompare();
    return { open: !!tgUi.compareOpen, owner: projectState.currentGraphId };
  })()`);
  await page.waitFor(`!!tgUi.compareChart && tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace).length >= 3`, { timeoutMs: 8000 });
  await sleep(250);
  check('the comparison opens using the active graph saved view mode', await page.eval(`(() => {
    const ds = tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace);
    return tgUi.compareChart.data.datasets.some(d => d.traceId && d.traceId.startsWith('g1-'))
      && document.getElementById('view-mode-mode').value === 'exceedance'
      && ds.every(d => d.segment && typeof d.segment.borderColor === 'function');
  })()`), await page.eval('document.getElementById("view-mode-help").textContent'));
  await page.eval(`(() => {
    const select = document.getElementById('view-mode-mode');
    select.value = 'delta';
    select.dispatchEvent(new Event('change'));
  })()`);
  await sleep(350);
  await page.waitFor(`tgUi.compareChart && tgUi.compareChart.options.scales.y.title.text === 'Δ Amplitude (dB)'`, { timeoutMs: 6000 });
  check('switching the comparison to Delta transforms its traces and drops limits', await page.eval(`(() => {
    const chart = tgUi.compareChart;
    const traces = chart.data.datasets.filter(d => d.tgCompareTrace);
    const limits = chart.data.datasets.filter(d => /^Limit/.test(d.label));
    return limits.length === 0 && traces.length >= 3
      && traces.some(d => d.data.some(p => Math.abs(p.y) > 1))
      && projectState.project.graphs.g1.viewMode.mode === 'delta'
      && projectState.project.graphs.g2.viewMode.mode === 'overlay';
  })()`));
  check('the printed comparison follows the same saved delta mode', await page.eval(`(() => {
    const payload = LDV.buildComparisonPrintPayload(projectState.project, tgUi.compare, {
      includePeaks: true, includeMarkers: true, layers: { windows: true, peaks: false, points: true },
    });
    const spec = LDV.buildComparisonReportSpec(projectState.project, tgUi.compare, {
      includePeaks: true, includeMarkers: true, layers: { windows: true, peaks: false, points: true },
      includeIndividual: false, showManualMarkers: true, generatedAt: 'now',
    });
    const chart = spec.sections[0].pages[0].charts[0];
    const yTitle = chart.options.scales.y.title.text;
    return payload.viewMode.mode === 'delta' && payload.range.yMin < 0
      && payload.series.limits.length === 0 && yTitle === 'Δ Amplitude (dB)';
  })()`));
  check('the printed single-graph report follows that graph own mode', await page.eval(`(() => {
    const payload = LDV.buildGraphPrintPayload(projectState.project.graphs.g1, projectState.project.graphs.g1.defaultViewport, true);
    const spec = LDV.buildGraphReportSpec(projectState.project, ['g1'], {
      includePeaks: true, includeMarkers: true, showManualMarkers: true, generatedAt: 'now',
    });
    const chart = spec.sections[0].pages[0].charts[0];
    return payload.viewMode.mode === 'delta' && chart.options.scales.y.title.text === 'Δ Amplitude (dB)';
  })()`));

  // ---- Envelope: one band per compared graph, not one band for all of them ------
  await page.eval(`(() => {
    const select = document.getElementById('view-mode-mode');
    select.value = 'envelope';
    select.dispatchEvent(new Event('change'));
  })()`);
  await sleep(350);
  await page.waitFor(`(() => {
    const ds = tgUi.compareChart && tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace);
    return ds && ds.length === 4 && new Set(ds.map(d => d.label)).size === 2;
  })()`, { timeoutMs: 6000 });
  check('the comparison Envelope draws one min/max band per compared graph in its own colour', await page.eval(`(() => {
    const ds = tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace);
    const labels = new Set(ds.map(d => d.label));
    const colors = ds.map(d => d.borderColor);
    return ds.length === 4 && labels.size === 2
      && Array.from(labels).every(l => /^Envelope · /.test(l))
      && colors[0] === '#2563eb' && colors[1] === '#2563eb'
      && colors[2] === '#10b981' && colors[3] === '#10b981'
      && ds.every(d => d.data.length > 1)
      && ds[0].fill === false && ds[1].fill === '-1'
      && ds[2].fill === false && ds[3].fill === '-1';
  })()`), await page.eval('tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace).map(d => d.label + ":" + d.borderColor).join(" | ")'));
  check('the printed comparison renders the same per-graph envelope bands', await page.eval(`(() => {
    const payload = LDV.buildComparisonPrintPayload(projectState.project, tgUi.compare, {
      includePeaks: true, includeMarkers: true, layers: { windows: true, peaks: false, points: true },
    });
    const traces = payload.series.traces;
    return payload.viewMode.mode === 'envelope'
      && traces.length === 4
      && new Set(traces.map(d => d.label)).size === 2
      && traces[0].borderColor === '#2563eb' && traces[2].borderColor === '#10b981'
      && traces[1].fill === '-1' && traces[3].fill === '-1';
  })()`));
  await page.eval(`(() => {
    const setRange = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setRange('view-mode-envelope-fill-opacity', '30');
    setRange('view-mode-envelope-edge-opacity', '60');
    setRange('view-mode-envelope-edge-width', '2');
    const lower = document.getElementById('view-mode-envelope-lower');
    lower.checked = false;
    lower.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(350);
  await page.waitFor(`(() => {
    const ds = tgUi.compareChart && tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace);
    return ds && ds.length === 4 && ds[0].backgroundColor === 'rgba(37, 99, 235, 0.300)';
  })()`, { timeoutMs: 6000 });
  check('the envelope appearance controls style every compared band and its printed copy', await page.eval(`(() => {
    const ds = tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace);
    const payload = LDV.buildComparisonPrintPayload(projectState.project, tgUi.compare, {
      includePeaks: true, includeMarkers: true, layers: { windows: true, peaks: false, points: true },
    });
    const traces = payload.series.traces;
    const vm = projectState.project.graphs.g1.viewMode;
    return ds.length === 4
      && ds[0].backgroundColor === 'rgba(37, 99, 235, 0.300)'
      && ds[2].backgroundColor === 'rgba(16, 185, 129, 0.300)'
      && ds[0].borderColor === 'rgba(37, 99, 235, 0.600)'
      && ds[2].borderColor === 'rgba(16, 185, 129, 0.600)'
      && Math.abs(ds[0].borderWidth - 2) < 1e-9
      && ds[1].borderWidth === 0 && ds[3].borderWidth === 0
      && ds[1].fill === '-1' && ds[3].fill === '-1'
      && vm.envelopeFillOpacity === 0.3 && vm.envelopeEdgeOpacity === 0.6
      && vm.envelopeEdgeWidth === 2 && vm.envelopeLowerEdge === false
      && payload.viewMode.envelopeFillOpacity === 0.3
      && traces[0].backgroundColor === 'rgba(37, 99, 235, 0.300)'
      && traces[2].backgroundColor === 'rgba(16, 185, 129, 0.300)'
      && traces[0].borderColor === 'rgba(37, 99, 235, 0.600)'
      && traces[2].borderColor === 'rgba(16, 185, 129, 0.600)'
      && traces[1].borderWidth === 0 && traces[3].borderWidth === 0
      && traces[1].fill === '-1' && traces[3].fill === '-1';
  })()`), await page.eval('JSON.stringify({ vm: projectState.project.graphs.g1.viewMode, bands: tgUi.compareChart.data.datasets.filter(d => d.tgCompareTrace).map(d => [d.borderColor, d.backgroundColor, d.borderWidth, d.fill]) })'));

  const errors = page.errors ? page.errors.slice() : [];
  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} view-mode check(s) failed` : '\nall view-mode checks passed');
process.exit(failures ? 1 : 0);
