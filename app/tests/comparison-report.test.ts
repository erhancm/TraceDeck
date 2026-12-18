import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import type { Project, Graph, Trace } from '../src/types/project';
import type { ImportedLimitDef } from '../src/types/chart';
import { normalizeViewMode } from '../src/chart/view-mode';
import {
  COMPARE_PALETTE,
  comparisonAppendixFrames,
  comparisonColor,
  comparisonDecimate,
  comparisonExceedancePeaks,
  comparisonFitRange,
  comparisonViewportRange,
  comparisonLimitDatasets,
  comparisonPickName,
  comparisonPointRows,
  comparisonSummary,
  comparisonTraceDatasets,
  comparisonWindowAnnotations,
  orderedComparisonMeasurements,
  sortComparisonPicks,
  type ComparisonPick,
} from '../src/compare/model';
import {
  buildComparisonPrintPayload,
  buildComparisonReportSpec,
} from '../src/report/comparison';
import { buildGraphReportSpec } from '../src/report/graph-report';

function trace(id: string, freqs: number[], amps: number[]): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

function sweep(maxAmp: number, peakFreq: number, count = 401): { freqs: number[]; amps: number[] } {
  const freqs: number[] = [];
  const amps: number[] = [];
  for (let i = 0; i < count; i++) {
    const f = 30 * Math.pow(1000 / 30, i / (count - 1));
    freqs.push(f);
    amps.push(30 + 5 * Math.sin(i / 13) + (Math.abs(Math.log10(f / peakFreq)) < 0.01 ? maxAmp : 0));
  }
  return { freqs, amps };
}

function makeLimit(label: string, color: string, y: number, defaultChecked = true): ImportedLimitDef {
  return {
    label,
    color,
    defaultChecked,
    data: [{ x: 30, y }, { x: 1000, y }],
  };
}

function fixture(): { project: Project; picks: ComparisonPick[]; ids: Record<string, string> } {
  const project = normalizeProjectShape(new ProjectState().project);
  project.name = 'Compare demo';
  const eutA = addEut(project, { name: 'EUT A', serial: 'A1' })!;
  const modeA = addMode(project, eutA.id, { name: 'Small Load' })!;
  const eutB = addEut(project, { name: 'EUT B', serial: 'B1' })!;
  const modeB = addMode(project, eutB.id, { name: 'Full Load' })!;
  const t2 = addTest(project, { eutId: eutA.id, modeId: modeA.id, name: 'Test 2', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 })!;
  const t10 = addTest(project, { eutId: eutA.id, modeId: modeA.id, name: 'Test 10', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 })!;
  const tB = addTest(project, { eutId: eutB.id, modeId: modeB.id, name: 'Full Load run', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 })!;

  function graph(id: string, name: string, testId: string, peakAmp: number, peakFreq: number, offset: number): Graph {
    const g = createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.testId = testId;
    g.viewKind = 'horizontal';
    const data = sweep(peakAmp + offset, peakFreq);
    g.traces = [trace(id + '-t', data.freqs, data.amps)];
    g.limits = {
      'limit-cispr11-b-3m': makeLimit('CISPR 11 Class B', '#f97316', 40),
      'limit-wide': makeLimit('Wide limit', '#111827', 110, false),
    } as unknown as Record<string, unknown>;
    g.limitCheckedStates = { 'limit-cispr11-b-3m': true, 'limit-wide': false };
    project.graphs[id] = g;
    return g;
  }

  const g2 = graph('g2', 'H2', t2.id, 52, 120, 0);
  const g10 = graph('g10', 'H10', t10.id, 58, 300, 2);
  const gB = graph('gB', 'HB', tB.id, 48, 80, -1);
  // A marker with a target and delta on the first view; a captured frame on all three.
  g2.markers = [{ freq: 120, amp: 52, trace: 'g2-t' } as never];
  g10.markers = [{ freq: 300, amp: 58, trace: 'g10-t' } as never];
  [g2, g10, gB].forEach((graphItem) => {
    graphItem.zoomWindows = [{
      name: 'Zoom Area Profile 1', xMin: 100, xMax: 300, yMin: 10, yMax: 50,
      visible: true, enabled: true,
    }];
  });
  // A view that is not compared: the package must never include it.
  const unrelated = createGraphShape('other', 'Unrelated H', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
  unrelated.traces = [trace('other-t', [30, 1000], [10, 20])];
  project.graphs.other = unrelated;

  addRun(project, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-26T10:11:08.000Z' });
  addRun(project, t10.id, { views: { horizontal: 'g10' }, date: '2026-10-28T09:00:00.000Z' });
  addRun(project, tB.id, { views: { horizontal: 'gB' }, date: '2026-10-29T09:00:00.000Z' });
  project.currentGraphId = 'g2';

  return {
    project,
    picks: [
      { testId: t10.id, view: 'horizontal' },
      { testId: t2.id, view: 'horizontal' },
      { testId: tB.id, view: 'horizontal' },
    ],
    ids: { t2: t2.id, t10: t10.id, tB: tB.id },
  };
}

const OPTIONS = {
  includePeaks: true,
  includeMarkers: true,
  layers: { windows: true, peaks: true, points: true },
  generatedAt: '30 October 2026',
};

describe('comparison model', () => {
  test('orders numerically by EUT/mode/test/view, not by pick order', () => {
    const { project, picks, ids } = fixture();
    const sorted = sortComparisonPicks(project, picks.slice());
    expect(sorted.map((pick) => pick.testId)).toEqual([ids.t2, ids.t10, ids.tB]);
    expect(comparisonPickName(project, sorted[0])).toBe('EUT A · Small Load · Test 2 · H');
  });

  test('the palette is index-stable and wraps at ten', () => {
    expect(comparisonColor(0)).toBe(COMPARE_PALETTE[0]);
    expect(comparisonColor(9)).toBe(COMPARE_PALETTE[9]);
    expect(comparisonColor(10)).toBe(COMPARE_PALETTE[0]);
  });

  test('the fit includes every visible trace and every checked limit, never the screen view', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const fit = comparisonFitRange(measurements);
    expect(fit.xMin).toBeLessThan(30);
    expect(fit.xMax).toBeGreaterThan(1000);
    expect(fit.yMin).toBe(0);
    expect(fit.yMax).toBeGreaterThanOrEqual(80);
    // The unchecked 110 dB limit must not pull the amplitude range up to 110.
    expect(fit.yMax).toBeLessThan(110);
    // Tick it: now the checked limit widens the fit.
    measurements[0].graph!.limitCheckedStates['limit-wide'] = true;
    expect(comparisonFitRange(measurements).yMax).toBeGreaterThanOrEqual(110);
  });

  test('the comparison frame follows the active viewport, else the union of viewports', () => {
    const { project, picks } = fixture();
    project.graphs.g2.defaultViewport = { xMin: 50, xMax: 800, yMin: 5, yMax: 70 };
    project.graphs.g10.defaultViewport = { xMin: 10, xMax: 1200, yMin: -10, yMax: 90 };
    const measurements = orderedComparisonMeasurements(project, picks);
    // The active view is one of the compared views: its own frame wins.
    expect(comparisonViewportRange(measurements, 'g2'))
      .toEqual({ xMin: 50, xMax: 800, yMin: 5, yMax: 70 });
    // A comparison opened while some other tab is active: no selected band is cut off.
    expect(comparisonViewportRange(measurements, 'other'))
      .toEqual({ xMin: 10, xMax: 1200, yMin: -10, yMax: 90 });
    expect(comparisonViewportRange([])).toBeNull();
  });

  test('checked limits become dashed datasets, deduped by label', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const datasets = comparisonLimitDatasets(measurements, 30, 1000);
    expect(datasets).toHaveLength(1);
    expect(datasets[0].label).toBe('Limit · CISPR 11 Class B');
    expect(datasets[0].borderDash).toEqual([5, 5]);
  });

  test('peaks are computed from raw samples, worst first across the overlay', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const peaks = comparisonExceedancePeaks(measurements);
    expect(peaks).toHaveLength(3);
    expect(peaks[1][0].amp).toBeGreaterThan(50);
  });

  test('points carry target and delta', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const rows = comparisonPointRows(measurements);
    expect(rows).toHaveLength(2);
    expect(rows[0].target.target).toBe('CISPR 11 Class B');
    expect(rows[0].target.delta).toBeCloseTo(12, 5);
  });

  test('summary counts measurements, traces and statuses', () => {
    const { project, picks } = fixture();
    const summary = comparisonSummary(orderedComparisonMeasurements(project, picks));
    expect(summary).toMatchObject({ measurements: 3, traces: 3, fail: 3, pass: 0, pending: 0 });
    expect(summary.rangeMin).toBe(30);
    expect(summary.rangeMax).toBe(1000);
  });

  test('visible drives boxes and enabled drives the appendix, independently', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    measurements[0].graph!.zoomWindows = [{
      name: 'Box only', xMin: 100, xMax: 200, yMin: 10, yMax: 30, visible: true, enabled: false,
    }];
    measurements[1].graph!.zoomWindows = [{
      name: 'Print only', xMin: 300, xMax: 400, yMin: 10, yMax: 30, visible: false, enabled: true,
    }];
    const boxes = comparisonWindowAnnotations(measurements);
    expect(Object.values(boxes).map((box: any) => box.label.content)).toContain('Box only · Test 2 H');
    expect(Object.values(boxes).map((box: any) => box.label.content)).not.toContain('Print only · Test 10 H');
    const frames = comparisonAppendixFrames(measurements);
    expect(frames.map((frame) => frame.name)).toEqual(['Print only', 'Zoom Area Profile 1']);
    expect(frames[0].holderIndexes).toEqual([1]);
  });

  test('the fit falls back to 30–1000 MHz / 0–80 dBµV with no data', () => {
    expect(comparisonFitRange([])).toEqual({ xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
  });

  test('captured identical frames group into one appendix page with all holders', () => {
    const { project, picks } = fixture();
    const frames = comparisonAppendixFrames(orderedComparisonMeasurements(project, picks));
    expect(frames).toHaveLength(1);
    expect(frames[0].holderIndexes).toEqual([0, 1, 2]);
    expect(frames[0].holders).toHaveLength(3);
  });

  test('trace datasets use the measurement colour, lighter for a second trace', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    measurements[0].traces.push({
      id: 'second', label: 'Second', borderColor: '#000', hidden: false,
      freqs: [30, 1000], amps: [10, 20],
    });
    const datasets = comparisonTraceDatasets(measurements);
    expect(datasets[0].borderColor).toBe(COMPARE_PALETTE[0]);
    expect(datasets[1].borderColor).toBe(COMPARE_PALETTE[0] + '99');
  });

  test('envelope mode keeps one min/max band per compared graph', () => {
    const { project, picks } = fixture();
    project.graphs.g2.viewMode = normalizeViewMode({ mode: 'envelope' });
    project.graphs.g2.traces.push(trace('g2-extra', [30, 1000], [200, 200]));
    const payload = buildComparisonPrintPayload(project, picks, OPTIONS);
    const traces = payload.series.traces as Array<Record<string, unknown> & { data: Array<{ y: number }> }>;
    expect(traces).toHaveLength(6);
    expect(traces.map((ds) => ds.label)).toEqual([
      'Envelope · EUT A · Small Load · Test 2 · H',
      'Envelope · EUT A · Small Load · Test 2 · H',
      'Envelope · EUT A · Small Load · Test 10 · H',
      'Envelope · EUT A · Small Load · Test 10 · H',
      'Envelope · EUT B · Full Load · Full Load run · H',
      'Envelope · EUT B · Full Load · Full Load run · H',
    ]);
    expect([0, 2, 4].map((i) => traces[i].borderColor)).toEqual([
      COMPARE_PALETTE[0], COMPARE_PALETTE[1], COMPARE_PALETTE[2],
    ]);
    expect([1, 3, 5].map((i) => traces[i].fill)).toEqual(['-1', '-1', '-1']);
    // g2's band includes its second trace (200); the other graphs' bands stay in their own range.
    expect(Math.max(...traces[0].data.map((point) => point.y))).toBe(200);
    expect(Math.max(...traces[2].data.map((point) => point.y))).toBeLessThan(100);
    expect(Math.max(...traces[4].data.map((point) => point.y))).toBeLessThan(100);
    const spec = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: false,
      showManualMarkers: true,
    });
    const chart = spec.sections[0].pages[0].charts[0];
    expect((chart.datasets as unknown[]).filter((ds) => /^Envelope/.test(String((ds as { label?: string }).label)))).toHaveLength(6);
  });

  test('decimation keeps both the lowest and the highest sample of every log bucket', () => {
    const freqs: number[] = [];
    const amps: number[] = [];
    for (let i = 0; i < 20000; i++) {
      freqs.push(0.15 + (30 - 0.15) * (i / 19999));
      amps.push(i % 2 ? 12 : 38);
    }
    const points = comparisonDecimate(freqs, amps, 400);
    expect(points.length).toBeGreaterThan(200);
    expect(points.length).toBeLessThanOrEqual(406);
    const high = points.filter((point) => point.x > 10);
    expect(high.some((point) => point.y === 12)).toBe(true);
    expect(high.some((point) => point.y === 38)).toBe(true);
  });

  test('trace datasets resample the visible window with both extremes', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const freqs: number[] = [];
    const amps: number[] = [];
    for (let i = 0; i < 20000; i++) {
      freqs.push(0.15 + (30 - 0.15) * (i / 19999));
      amps.push(i % 2 ? 12 : 38);
    }
    measurements[0].traces = [trace('dense', freqs, amps)];
    const full = comparisonTraceDatasets([measurements[0]], 400)[0].data;
    const zoomed = comparisonTraceDatasets([measurements[0]], 400, { xMin: 5, xMax: 10 })[0].data;
    expect(full.length).toBeGreaterThan(200);
    expect(zoomed.length).toBeGreaterThan(200);
    expect(Math.min(...zoomed.map((point) => point.x))).toBeGreaterThanOrEqual(4.9);
    expect(Math.max(...zoomed.map((point) => point.x))).toBeLessThanOrEqual(10.1);
    expect(zoomed.some((point) => point.y === 12)).toBe(true);
    expect(zoomed.some((point) => point.y === 38)).toBe(true);
  });
});

describe('comparison print payload and pages', () => {
  test('the payload fits all compared data and carries the screen table values', () => {
    const { project, picks } = fixture();
    const payload = buildComparisonPrintPayload(project, picks, OPTIONS);
    expect(payload.measurements.map((row) => row.test)).toEqual(['Test 2', 'Test 10', 'Full Load run']);
    expect(payload.measurements.map((row) => row.color)).toEqual([
      COMPARE_PALETTE[0], COMPARE_PALETTE[1], COMPARE_PALETTE[2],
    ]);
    expect(payload.range.xMax).toBeGreaterThan(1000);
    expect(payload.peaks).toHaveLength(3);
    expect(payload.points).toHaveLength(2);
    expect(payload.tablesHtml.measurements).toContain('dB over');
  });

  test('table HTML escapes user-controlled strings', () => {
    const { project, picks } = fixture();
    project.tests![picks[0].testId].name = '<b>Bad</b> </script>';
    const payload = buildComparisonPrintPayload(project, picks, OPTIONS);
    expect(payload.tablesHtml.measurements).toContain('&lt;b&gt;Bad&lt;/b&gt; &lt;/script&gt;');
    expect(payload.tablesHtml.measurements).not.toContain('<b>Bad</b>');
  });

  test('comparison-only report has one section, a fitted figure and a grouped appendix', () => {
    const { project, picks } = fixture();
    const spec = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: false,
      showManualMarkers: true,
    });
    expect(spec.sections).toHaveLength(1);
    expect(spec.sections[0].key).toBe('comparison');
    const headings = spec.sections[0].pages.map((page) => page.heading);
    expect(headings[0]).toBe('Measurement Comparison');
    expect(headings.filter((heading) => /^Appendix — /.test(heading))).toHaveLength(1);
    const overview = spec.sections[0].pages[0].charts[0];
    expect(overview.datasets.length).toBe(3 + 1 + 3 + 2); // traces + limit + peaks + points
  });

  test('the package adds exactly one section per compared view, in tray order, with no zoom pages', () => {
    const { project, picks } = fixture();
    const spec = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: true,
      showManualMarkers: true,
    });
    expect(spec.sections.map((section) => section.key)).toEqual([
      'comparison', 'graph:g2', 'graph:g10', 'graph:gB',
    ]);
    expect(spec.sections.map((section) => section.label)).toEqual([
      'Measurement Comparison',
      'View 1 of 3 — EUT A · Small Load · Test 2 · H',
      'View 2 of 3 — EUT A · Small Load · Test 10 · H',
      'View 3 of 3 — EUT B · Full Load · Full Load run · H',
    ]);
    // The appendix already prints the shared frame once; no per-view graph section repeats it.
    const viewPages = spec.sections.slice(1).flatMap((section) => section.pages);
    expect(viewPages.some((page) => page.bodyHtml.includes('zoom-grid'))).toBe(false);
    // And the unrelated project view never appears.
    expect(JSON.stringify(spec)).not.toContain('Unrelated H');
  });

  test('Print Selected is the same package restricted to the checked picks', () => {
    const { project, picks } = fixture();
    const spec = buildComparisonReportSpec(project, picks.slice(0, 2), {
      ...OPTIONS,
      includeIndividual: true,
      showManualMarkers: true,
    });
    expect(spec.sections.map((section) => section.key)).toEqual(['comparison', 'graph:g2', 'graph:g10']);
    expect(spec.sections[0].pages[0].charts[0].datasets).toHaveLength(2 + 1 + 2 + 2);
  });

  test('long tables paginate with a stated cap instead of being clipped silently', () => {
    const { project, picks } = fixture();
    const target = project.graphs.g2;
    const many: Array<{ freq: number; amp: number }> = [];
    for (let i = 0; i < 60; i++) many.push({ freq: 40 + i, amp: 60 + i });
    target.markers = many;
    const payload = buildComparisonPrintPayload(project, picks, OPTIONS);
    expect(payload.points).toHaveLength(61);
    const spec = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: false,
      showManualMarkers: true,
    });
    const tablePages = spec.sections[0].pages.filter((page) => /User Selected Points/.test(page.heading));
    expect(tablePages.length).toBeGreaterThan(1);
    expect(tablePages[0].bodyHtml).toContain('points');
    expect(tablePages[0].bodyHtml).toContain('points');
  });

  test('with no limits, windows or points the tables page says so', () => {
    const { project, picks } = fixture();
    ['g2', 'g10', 'gB'].forEach((id) => {
      const graphItem = project.graphs[id];
      graphItem.zoomWindows = [];
      graphItem.markers = [];
      graphItem.limitCheckedStates = {
        'limit-cispr11-b-3m': false,
        'limit-imported-high': false,
        'limit-imported-unchecked': false,
      };
    });
    const spec = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: false,
      showManualMarkers: true,
    });
    const tablePage = spec.sections[0].pages.find((page) => page.heading === 'Comparison Tables');
    expect(tablePage).toBeTruthy();
    expect(tablePage!.bodyHtml).toContain('No windows, exceedances or user points');
    expect(tablePage!.bodyHtml).toContain('No checked limit lines are active');
  });

  test('a measurement with no graph keeps its table row but contributes no section', () => {
    const { project, picks } = fixture();
    const eut = Object.values(project.euts!)[0];
    const mode = Object.values(project.modes!)[0];
    const planned = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Planned test', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000,
    })!;
    const spec = buildComparisonReportSpec(project, picks.concat([{ testId: planned.id, view: 'horizontal' }]), {
      ...OPTIONS,
      includeIndividual: true,
      showManualMarkers: true,
    });
    expect(spec.sections[0].pages[0].bodyHtml).toContain('Planned test');
    expect(spec.sections.map((section) => section.key)).toEqual(['comparison', 'graph:g2', 'graph:g10', 'graph:gB']);
  });

  test('a graph report remains the standalone per-view report', () => {
    const { project, ids } = fixture();
    const spec = buildGraphReportSpec(project, ['g2'], {
      includePeaks: true,
      includeMarkers: true,
      showManualMarkers: true,
      generatedAt: '30 October 2026',
    });
    expect(spec.sections).toHaveLength(1);
    expect(spec.sections[0].pages[0].heading).toContain('Test 2');
    expect(spec.sections[0].pages[0].bodyHtml).toContain('Spectral Sweep Overview');
    expect(JSON.stringify(spec)).not.toContain('Measurement Comparison');
    void ids;
  });
});

describe('report templates and the viewer CSP style-src-attr', () => {
  test('generated report pages carry no inline style attributes', () => {
    const { project, picks } = fixture();
    const comparison = buildComparisonReportSpec(project, picks, {
      ...OPTIONS,
      includeIndividual: true,
      showManualMarkers: true,
    });
    const graph = buildGraphReportSpec(project, ['g2'], {
      includePeaks: true,
      includeMarkers: true,
      showManualMarkers: true,
      generatedAt: '30 October 2026',
    });
    expect(JSON.stringify(comparison)).not.toMatch(/\bstyle=/);
    expect(JSON.stringify(graph)).not.toMatch(/\bstyle=/);
  });
});
