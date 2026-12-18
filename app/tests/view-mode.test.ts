import { describe, expect, test } from 'vitest';
import {
  applyDeltaToPoints,
  applyViewModeToDatasets,
  combineEnvelope,
  createLimitLookup,
  colorWithAlpha,
  deltaYRange,
  ghostColor,
  interpolateSeriesValue,
  normalizeViewMode,
  viewModeAxisTitle,
  viewModeTooltipUnit,
  type ViewModeInputDataset,
} from '../src/chart/view-mode';
import { ProjectState, createGraphShape, normalizeGraphShape, normalizeProjectShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { buildGraphPrintPayload, type PrintableGraph } from '../src/report/payload';
import { buildGraphReportSpec } from '../src/report/graph-report';
import { buildComparisonPrintPayload } from '../src/report/comparison';
import { comparisonViewMode, comparisonViewModeOwner, orderedComparisonMeasurements } from '../src/compare/model';
import type { Graph, Trace } from '../src/types/project';
import type { ImportedLimitDef } from '../src/types/chart';

function trace(id: string, freqs: number[], amps: number[], color = '#111'): Trace {
  return { id, label: id, borderColor: color, hidden: false, freqs, amps };
}

function lineDataset(id: string, points: Array<{ x: number; y: number }>, color = '#2563eb'): ViewModeInputDataset {
  return { label: id, traceId: id, data: points, borderColor: color, borderWidth: 1.2 };
}

const DEFAULT_VIEW_MODE = {
  mode: 'overlay',
  focusTraceId: null,
  referenceTraceId: null,
  envelopeFill: true,
  envelopeFillOpacity: 0.16,
  envelopeEdgeOpacity: 1,
  envelopeEdgeWidth: 1.8,
  envelopeUpperEdge: true,
  envelopeLowerEdge: true,
};

describe('view mode normalization and model shape', () => {
  test('defaults to overlay and rejects unknown modes', () => {
    expect(normalizeViewMode(null)).toEqual(DEFAULT_VIEW_MODE);
    expect(normalizeViewMode({ mode: 'bogus', focusTraceId: 't1', referenceTraceId: 9 }))
      .toEqual({ ...DEFAULT_VIEW_MODE, focusTraceId: 't1' });
  });

  test('normalizes envelope appearance and clamps bad values', () => {
    expect(normalizeViewMode({
      mode: 'envelope',
      envelopeFill: false,
      envelopeFillOpacity: 2,
      envelopeEdgeOpacity: '0.5',
      envelopeEdgeWidth: 99,
      envelopeUpperEdge: false,
      envelopeLowerEdge: 'no',
    })).toMatchObject({
      mode: 'envelope',
      envelopeFill: false,
      envelopeFillOpacity: 1,
      envelopeEdgeOpacity: 0.5,
      envelopeEdgeWidth: 6,
      envelopeUpperEdge: false,
      envelopeLowerEdge: true,
    });
    expect(normalizeViewMode({
      mode: 'envelope',
      envelopeFillOpacity: -1,
      envelopeEdgeOpacity: 'nonsense',
      envelopeEdgeWidth: Number.NaN,
    })).toMatchObject({
      envelopeFillOpacity: 0,
      envelopeEdgeOpacity: 1,
      envelopeEdgeWidth: 1.8,
    });
  });

  test('is saved per graph and backfilled on old projects', () => {
    const project = normalizeProjectShape(new ProjectState().project);
    expect(project.graphs.default.viewMode).toEqual(DEFAULT_VIEW_MODE);
    const legacy = { id: 'a', name: 'A' } as unknown as Graph;
    normalizeGraphShape(legacy, 'a');
    expect(legacy.viewMode).toEqual(DEFAULT_VIEW_MODE);
    const filtered = createGraphShape('b', 'B');
    filtered.viewMode = normalizeViewMode({ mode: 'delta', referenceTraceId: 'trace-1' });
    expect(JSON.parse(JSON.stringify(project.graphs.default)).viewMode.mode).toBe('overlay');
    expect(filtered.viewMode && filtered.viewMode.referenceTraceId).toBe('trace-1');
  });

  test('axis title and tooltip unit follow delta mode', () => {
    const delta = { mode: 'delta', focusTraceId: null, referenceTraceId: null };
    expect(viewModeAxisTitle(delta, 'dBµV/m')).toBe('Δ Amplitude (dB)');
    expect(viewModeTooltipUnit(delta, 'dBµV/m')).toBe('dB');
    expect(viewModeAxisTitle({ mode: 'focus' }, 'dBµV/m')).toBe('Amplitude (dBµV/m)');
  });
});

describe('view mode transforms', () => {
  test('focus keeps the chosen trace full ink and ghosts the rest', () => {
    const result = applyViewModeToDatasets(
      [
        lineDataset('t1', [{ x: 30, y: 10 }, { x: 100, y: 20 }], '#ff0000'),
        lineDataset('t2', [{ x: 30, y: 15 }, { x: 100, y: 25 }], '#00ff00'),
      ],
      { mode: 'focus', focusTraceId: 't2' },
    );
    expect(result.focusId).toBe('t2');
    expect(result.datasets[0].borderColor).toBe(ghostColor('#ff0000', 0.16));
    expect(result.datasets[1].borderColor).toBe('#00ff00');
    expect(result.datasets[1].borderWidth).toBeGreaterThan(result.datasets[0].borderWidth);
  });

  test('focus falls back to the first visible trace when the saved id is missing', () => {
    const result = applyViewModeToDatasets(
      [lineDataset('t1', [{ x: 30, y: 10 }]), lineDataset('t2', [{ x: 30, y: 15 }])],
      { mode: 'focus', focusTraceId: 'missing' },
    );
    expect(result.focusId).toBe('t1');
  });

  test('envelope collapses all traces into one min/max band', () => {
    const band = combineEnvelope([
      [{ x: 30, y: 10 }, { x: 100, y: 20 }],
      [{ x: 30, y: 5 }, { x: 100, y: 30 }],
    ], 64);
    expect(band).not.toBeNull();
    expect(band!.count).toBe(2);
    expect(Math.min(...band!.lower.map((p) => p.y))).toBe(5);
    expect(Math.max(...band!.upper.map((p) => p.y))).toBe(30);
    const result = applyViewModeToDatasets(
      [lineDataset('t1', [{ x: 30, y: 10 }, { x: 100, y: 20 }]),
        lineDataset('t2', [{ x: 30, y: 5 }, { x: 100, y: 30 }])],
      { mode: 'envelope' },
    );
    expect(result.datasets).toHaveLength(2);
    expect(result.datasets[0].borderColor).toBe('#2563eb');
    expect(result.datasets[0].backgroundColor).toBe(colorWithAlpha('#2563eb', 0.16));
    expect(result.datasets[0].borderWidth).toBe(1.8);
    expect(result.datasets[0].legendHidden).toBe(false);
    expect(result.datasets[1].legendHidden).toBe(true);
    expect(result.datasets[1].fill).toBe('-1');
  });

  test('envelope appearance controls fill opacity, edge opacity, width and visibility', () => {
    const traces = [
      lineDataset('t1', [{ x: 30, y: 10 }, { x: 100, y: 20 }], '#ff0000'),
      lineDataset('t2', [{ x: 30, y: 5 }, { x: 100, y: 30 }], '#00ff00'),
    ];
    const tuned = applyViewModeToDatasets(traces, {
      mode: 'envelope',
      envelopeFill: true,
      envelopeFillOpacity: 0.4,
      envelopeEdgeOpacity: 0.5,
      envelopeEdgeWidth: 3,
      envelopeUpperEdge: false,
      envelopeLowerEdge: true,
    });
    expect(tuned.datasets[0].backgroundColor).toBe(colorWithAlpha('#2563eb', 0.4));
    expect(tuned.datasets[0].borderColor).toBe(colorWithAlpha('#2563eb', 0.5));
    expect(tuned.datasets[0].borderWidth).toBe(0);
    expect(tuned.datasets[1].borderWidth).toBeCloseTo(1.8, 6);
    expect(tuned.datasets[1].fill).toBe('-1');
    const unfilled = applyViewModeToDatasets(traces, {
      mode: 'envelope',
      envelopeFill: false,
      envelopeEdgeWidth: 2,
      envelopeLowerEdge: false,
    });
    expect(unfilled.datasets[0].borderColor).toBe('#2563eb');
    expect(unfilled.datasets[0].borderWidth).toBe(2);
    expect(unfilled.datasets[1].borderWidth).toBe(0);
    expect(unfilled.datasets[1].fill).toBe(false);
    expect(unfilled.datasets[0].backgroundColor).toBe('rgba(0, 0, 0, 0)');
    const ghost = applyViewModeToDatasets(traces, { mode: 'envelope', envelopeEdgeOpacity: 0 });
    expect(ghost.datasets[0].borderWidth).toBe(0);
    expect(ghost.datasets[1].borderWidth).toBe(0);
  });

  test('grouped envelope makes one min/max band per group in that group\'s colour', () => {
    const grouped = (
      id: string,
      points: Array<{ x: number; y: number }>,
      color: string,
      group: string,
      label: string,
    ): ViewModeInputDataset => ({
      ...lineDataset(id, points, color),
      envelopeGroup: group,
      envelopeGroupLabel: label,
      envelopeGroupColor: color,
    });
    const result = applyViewModeToDatasets(
      [
        grouped('a1', [{ x: 30, y: 10 }, { x: 100, y: 20 }], '#ff0000', 'a', 'Envelope · A'),
        grouped('a2', [{ x: 30, y: 5 }, { x: 100, y: 25 }], '#ff000060', 'a', 'Envelope · A'),
        grouped('b1', [{ x: 30, y: 40 }, { x: 100, y: 50 }], '#00ff00', 'b', 'Envelope · B'),
      ],
      { mode: 'envelope' },
      { buckets: 64 },
    );
    expect(result.datasets).toHaveLength(4);
    expect(result.datasets[0].label).toBe('Envelope · A');
    expect(result.datasets[0].borderColor).toBe('#ff0000');
    expect(result.datasets[1].fill).toBe('-1');
    expect(result.datasets[2].label).toBe('Envelope · B');
    expect(result.datasets[2].borderColor).toBe('#00ff00');
    expect(result.datasets[3].fill).toBe('-1');
    const styled = applyViewModeToDatasets(
      [
        grouped('a1', [{ x: 30, y: 10 }, { x: 100, y: 20 }], '#ff0000', 'a', 'Envelope · A'),
        grouped('b1', [{ x: 30, y: 40 }, { x: 100, y: 50 }], '#00ff00', 'b', 'Envelope · B'),
      ],
      { mode: 'envelope', envelopeFillOpacity: 0.5, envelopeEdgeOpacity: 0.25, envelopeEdgeWidth: 2.5 },
      { buckets: 64 },
    );
    expect(styled.datasets[0].backgroundColor).toBe(colorWithAlpha('#ff0000', 0.5));
    expect(styled.datasets[0].borderColor).toBe(colorWithAlpha('#ff0000', 0.25));
    expect(styled.datasets[0].borderWidth).toBe(2.5);
    expect(styled.datasets[2].backgroundColor).toBe(colorWithAlpha('#00ff00', 0.5));
    const aUpper = result.datasets[0].data.map((point) => point.y);
    const aLower = result.datasets[1].data.map((point) => point.y);
    expect(Math.max(...aUpper)).toBe(25);
    expect(Math.min(...aLower)).toBe(5);
  });

  test('delta subtracts the interpolated reference and gives a symmetric y range', () => {
    const ref = [{ x: 30, y: 20 }, { x: 100, y: 40 }];
    expect(interpolateSeriesValue(ref, 30)).toBe(20);
    expect(interpolateSeriesValue(ref, 100)).toBe(40);
    expect(interpolateSeriesValue(ref, 10)).toBeNull();
    const delta = applyDeltaToPoints([{ x: 30, y: 25 }, { x: 100, y: 55 }], ref);
    expect(delta[0]).toEqual({ x: 30, y: 5 });
    expect(delta[1].y).toBeCloseTo(15, 9);
    expect(deltaYRange([{ data: delta }])).toEqual({ yMin: -20, yMax: 20 });
    const result = applyViewModeToDatasets(
      [lineDataset('ref', ref), lineDataset('t2', [{ x: 30, y: 25 }, { x: 100, y: 55 }])],
      { mode: 'delta', referenceTraceId: 'ref' },
    );
    expect(result.referenceId).toBe('ref');
    expect(result.hideLimits).toBe(true);
    expect(result.hideWindowAnnotations).toBe(true);
    expect(result.datasets[0].data.every((p) => p.y === 0)).toBe(true);
    expect(result.datasets[1].data[1].y).toBeCloseTo(15, 9);
  });

  test('exceedance styling keeps over-limit segments full and dims below-limit ones', () => {
    const defs: Record<string, ImportedLimitDef> = {
      'limit-imported-a': { label: 'L', data: [{ x: 30, y: 20 }, { x: 100, y: 20 }] },
    };
    const limitAt = createLimitLookup(['limit-imported-a'], defs);
    expect(limitAt(50)).toBe(20);
    const result = applyViewModeToDatasets(
      [lineDataset('t1', [{ x: 30, y: 25 }, { x: 100, y: 15 }], '#ff0000')],
      { mode: 'exceedance' },
      { limitAt },
    );
    const segment = result.datasets[0].segment as { borderColor: (ctx: unknown) => string };
    const over = { p0: { parsed: { x: 30, y: 25 } }, p1: { parsed: { x: 50, y: 24 } } };
    const under = { p0: { parsed: { x: 60, y: 15 } }, p1: { parsed: { x: 100, y: 15 } } };
    expect(segment.borderColor(over)).toBe('#ff0000');
    expect(segment.borderColor(under)).toBe(ghostColor('#ff0000', 0.16));
  });

  test('without a limit lookup exceedance leaves the trace as overlay', () => {
    const result = applyViewModeToDatasets(
      [lineDataset('t1', [{ x: 30, y: 25 }])],
      { mode: 'exceedance' },
      {},
    );
    expect(result.datasets[0].segment).toBeUndefined();
  });
});

function makeGraph(id: string, mode: unknown): Graph & PrintableGraph {
  const g = createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
  g.traces = [
    trace('ref', [30, 100, 1000], [20, 30, 40], '#111'),
    trace('other', [30, 100, 1000], [25, 38, 42], '#00f'),
  ];
  g.limits = {
    'limit-imported-a': { label: 'L', color: '#f00', defaultChecked: true, data: [{ x: 30, y: 30 }, { x: 1000, y: 30 }] },
  };
  g.limitCheckedStates = { 'limit-imported-a': true };
  g.viewMode = normalizeViewMode(mode);
  return g as Graph & PrintableGraph;
}

describe('printed reports follow each graph view mode', () => {
  test('graph payload and report figure apply delta and hide raw limits', () => {
    const graph = makeGraph('g', { mode: 'delta', referenceTraceId: 'ref' });
    const payload = buildGraphPrintPayload(graph, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    expect(payload.viewMode.mode).toBe('delta');
    expect(payload.range.yMin).toBe(-10);
    expect(payload.range.yMax).toBe(10);
    expect(payload.traces[1].data[0].y).toBeCloseTo(5, 9);
    expect(payload.zoomWindows).toEqual([]);
    const project = normalizeProjectShape(new ProjectState().project);
    project.graphs.g = graph;
    const spec = buildGraphReportSpec(project, ['g'], {
      includePeaks: true, includeMarkers: true, showManualMarkers: true, generatedAt: 'now',
    });
    const chart = spec.sections[0].pages[0].charts[0];
    const options = chart.options as { scales: { y: { title: { text: string } } } };
    expect(options.scales.y.title.text).toBe('Δ Amplitude (dB)');
    expect((chart.datasets as Array<Record<string, unknown>>).some((ds) => ds.label === 'L')).toBe(false);
  });

  test('graph payload applies envelope, focus and exceedance styling', () => {
    const envelope = buildGraphPrintPayload(makeGraph('e', { mode: 'envelope' }), null);
    expect(envelope.traces).toHaveLength(2);
    expect(envelope.traces[1].fill).toBe('-1');
    const styledEnvelope = buildGraphPrintPayload(makeGraph('e2', {
      mode: 'envelope',
      envelopeFillOpacity: 0.35,
      envelopeEdgeOpacity: 0.6,
      envelopeEdgeWidth: 2.5,
      envelopeLowerEdge: false,
    }), null);
    expect(styledEnvelope.traces[0].backgroundColor).toBe(colorWithAlpha('#2563eb', 0.35));
    expect(styledEnvelope.traces[0].borderColor).toBe(colorWithAlpha('#2563eb', 0.6));
    expect(styledEnvelope.traces[0].borderWidth).toBe(2.5);
    expect(styledEnvelope.traces[1].borderWidth).toBe(0);
    const focus = buildGraphPrintPayload(makeGraph('f', { mode: 'focus', focusTraceId: 'other' }), null);
    expect(focus.traces[0].borderColor).toBe(ghostColor('#111', 0.16));
    expect(focus.traces[1].borderColor).toBe('#00f');
    const exceedance = buildGraphPrintPayload(makeGraph('x', { mode: 'exceedance' }), null);
    expect(exceedance.traces[0].segment).toBeTruthy();
  });

  test('a comparison uses its owning graph view mode and per-view sections keep their own', () => {
    const project = normalizeProjectShape(new ProjectState().project);
    const eut = addEut(project, { name: 'EUT', serial: '1' })!;
    const mode = addMode(project, eut.id, { name: 'Mode' })!;
    const t1 = addTest(project, { eutId: eut.id, modeId: mode.id, name: 'T1', rangeMin: 30, rangeMax: 1000 })!;
    const t2 = addTest(project, { eutId: eut.id, modeId: mode.id, name: 'T2', rangeMin: 30, rangeMax: 1000 })!;
    const g1 = makeGraph('g1', { mode: 'delta', referenceTraceId: 'ref' });
    const g2 = makeGraph('g2', { mode: 'focus', focusTraceId: 'other' });
    g1.testId = t1.id; g1.viewKind = 'horizontal';
    g2.testId = t2.id; g2.viewKind = 'horizontal';
    project.graphs = { g1, g2 };
    addRun(project, t1.id, { views: { horizontal: 'g1' }, date: '2026-01-01T00:00:00Z' });
    addRun(project, t2.id, { views: { horizontal: 'g2' }, date: '2026-01-02T00:00:00Z' });
    project.currentGraphId = 'g1';
    const picks = [{ testId: t1.id, view: 'horizontal' as const }, { testId: t2.id, view: 'horizontal' as const }];
    const measurements = orderedComparisonMeasurements(project, picks);
    expect(comparisonViewModeOwner(project, measurements)).toBe(g1);
    expect(comparisonViewMode(project, measurements).mode).toBe('delta');
    const payload = buildComparisonPrintPayload(project, picks, {
      includePeaks: true, includeMarkers: true, layers: { windows: true, peaks: true, points: true },
    });
    expect(payload.viewMode.mode).toBe('delta');
    expect(payload.range.yMin).toBeLessThan(0);
    expect(payload.series.limits).toEqual([]);
    expect(payload.windows.appendix).toEqual([]);
    // Each graph still owns its own saved mode for its standalone report.
    expect(g1.viewMode!.mode).toBe('delta');
    expect(g2.viewMode!.mode).toBe('focus');
  });
});
