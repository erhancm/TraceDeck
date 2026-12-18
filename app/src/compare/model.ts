// The comparison's shared model: one ordered, coloured, fitted derivation used by the
// screen (Compare mode in graph_viewer.html) and by the printed comparison report.
//
// Nothing here touches the DOM or project state: the caller hands over a project and the
// ordered picks, and every surface reads the same values. That is what keeps the printed
// report from drifting from the screen — the order, palette, active limits, window flags,
// point targets and fit range all have exactly one implementation.

import type { EmissionCategory, Graph, GraphViewMode, Marker, Project, Trace, ViewKind, ZoomWindow } from '../types/project';
import type { AxisRange, ImportedLimitDef, Peak } from '../types/chart';
import { VIEW_SHORT, scopeForTest } from '../state/organizer';
import {
  comparisonMeasurements,
  comparisonPickKey,
  type ComparisonMeasurement,
  type ComparisonPick,
} from '../state/organizer-compare';
import { categoryUnit } from '../core/emission';
import { buildActiveChartLimitDatasets } from '../chart/limits';
import { calculatePeaksForTrace } from '../core/peaks';
import {
  applyViewModeToDatasets,
  createLimitLookup,
  normalizeViewMode,
  type ViewModeDatasetResult,
  type ViewModeInputDataset,
} from '../chart/view-mode';
import { getLimitAtFreq } from '../core/limits';
import {
  buildTraceEnvelope,
  getEnvelopeSample,
  getViewportSample,
  type TraceEnvelope,
} from '../core/signal';

export type { ComparisonMeasurement, ComparisonPick };

/**
 * The comparison's palette. Its order is part of the contract: the first name in the
 * alphabetical list always takes the first colour, so the same set of measurements always
 * reads the same, whichever order they were picked in.
 */
export const COMPARE_PALETTE: readonly string[] = [
  '#2563eb', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4',
  '#ec4899', '#f43f5e', '#84cc16', '#0ea5e9', '#a855f7',
];

export function comparisonColor(index: number): string {
  return COMPARE_PALETTE[index % COMPARE_PALETTE.length];
}

/** CSS class (in the report stylesheet) carrying the same colour as comparisonColor. */
export function comparisonColorClass(index: number): string {
  return 'cp-' + (index % COMPARE_PALETTE.length);
}

export function comparisonViewLabel(view: ViewKind): string {
  return VIEW_SHORT[view] || 'A';
}

/** The name the tray shows and the order sorts by: EUT · mode · test · H/V. */
export function comparisonPickName(project: Project, pick: ComparisonPick): string {
  const test = (project.tests || {})[pick.testId];
  if (!test) return 'Removed test';
  const scope = scopeForTest(project, test);
  return [
    scope.eut ? scope.eut.name : '',
    scope.mode ? scope.mode.name : '',
    test.name,
    comparisonViewLabel(pick.view),
  ].filter(Boolean).join(' · ');
}

/**
 * One order for the whole comparison, alphabetical by the name the tray shows. Numbers
 * compare as numbers, so "Test 2" sits before "Test 10", and a tie falls back to the pick
 * key so the order is never arbitrary. Sorts in place and returns the same array.
 */
export function sortComparisonPicks(project: Project, picks: ComparisonPick[]): ComparisonPick[] {
  if (!Array.isArray(picks)) return picks;
  picks.sort((a, b) => {
    const left = comparisonPickName(project, a);
    const right = comparisonPickName(project, b);
    return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
      || comparisonPickKey(a.testId, a.view).localeCompare(comparisonPickKey(b.testId, b.view));
  });
  return picks;
}

/** Resolve picks in the comparison's canonical order. */
export function orderedComparisonMeasurements(
  project: Project,
  picks: ComparisonPick[],
): ComparisonMeasurement[] {
  return comparisonMeasurements(project, sortComparisonPicks(project, (picks || []).slice()));
}

export function comparisonMeasureName(m: ComparisonMeasurement): string {
  return [m.eutName, m.modeName, m.test.name, comparisonViewLabel(m.view)]
    .filter(Boolean).join(' · ');
}

/**
 * The one category a comparison can hold. Radiated figures are dBµV/m and conducted
 * ones dBµV, so a chart may not mix them; every surface reads the first pick's category
 * and the pickers refuse a second one.
 */
export function comparisonCategory(measurements: ComparisonMeasurement[]): EmissionCategory | null {
  return measurements.length ? measurements[0].category : null;
}

export function comparisonUnit(measurements: ComparisonMeasurement[]): string {
  return categoryUnit(comparisonCategory(measurements) || 'radiated');
}

/** The limits the graph itself draws: the same selection the main chart's peaks use. */
export function activeComparisonLimits(graph: Graph | null | undefined): {
  keys: string[];
  custom: Record<string, Array<{ f: number; v: number }>>;
} {
  const defs = ((graph && graph.limits) || {}) as Record<string, ImportedLimitDef>;
  const states = (graph && graph.limitCheckedStates) || {};
  const keys = Object.keys(defs).filter((key) => (
    Object.prototype.hasOwnProperty.call(states, key)
      ? states[key] === true
      : !!(defs[key] && defs[key].defaultChecked === true)
  ));
  const custom: Record<string, Array<{ f: number; v: number }>> = {};
  keys.forEach((key) => {
    // Only imported lines need their polyline handed to the detector; the built-in
    // standards are looked up from the detector's own tables, as on the main chart.
    if (key.indexOf('limit-imported-') !== 0) return;
    const points = defs[key] && defs[key].data;
    if (!Array.isArray(points) || points.length < 2) return;
    custom[key] = points.map((point) => ({ f: point.x, v: point.y }));
  });
  return { keys, custom };
}

/**
 * The exceedance peaks of every measurement, from the same detector the main graph's
 * worker runs. One list per measurement, in measurement order.
 */
export function comparisonExceedancePeaks(measurements: ComparisonMeasurement[]): Peak[][] {
  return measurements.map((m) => {
    const limits = activeComparisonLimits(m.graph);
    const peaks: Peak[] = [];
    if (!limits.keys.length) return peaks;
    (m.traces || []).forEach((trace) => {
      if (!trace.freqs || !trace.amps) return;
      calculatePeaksForTrace(
        { id: trace.id, freqs: trace.freqs, amps: trace.amps },
        limits.keys,
        limits.custom,
      ).forEach((peak) => peaks.push(peak));
    });
    return peaks;
  });
}

/** A key for the peak cache: the picks, their checked limits and their trace lengths. */
export function comparisonPeakCacheKey(measurements: ComparisonMeasurement[]): string {
  return measurements.map((m) => {
    const limits = activeComparisonLimits(m.graph);
    return m.key + '|' + limits.keys.join(',') + '|'
      + (m.traces || []).map((trace) => trace.id + ':' + (trace.freqs ? trace.freqs.length : 0)).join(',');
  }).join('||');
}

/** Every zoom window on a measurement's graph that has a usable frame. */
export function comparisonWindows(graph: Graph | null | undefined): ZoomWindow[] {
  return (((graph && graph.zoomWindows) || []) as ZoomWindow[]).filter((win) => !!win
    && Number(win.xMax) > Number(win.xMin)
    && Number(win.yMax) > Number(win.yMin));
}

/** The windows the chart draws boxes for: only ones whose Visible box is ticked. */
export function comparisonVisibleWindows(graph: Graph | null | undefined): ZoomWindow[] {
  return comparisonWindows(graph).filter((win) => !!win.visible);
}

/** One row per window across every measurement, in measurement/window order. */
export interface ComparisonWindowRow {
  measurement: ComparisonMeasurement;
  index: number;
  win: ZoomWindow;
  winIndex: number;
  key: string;
}

export function comparisonWindowRows(measurements: ComparisonMeasurement[]): ComparisonWindowRow[] {
  const rows: ComparisonWindowRow[] = [];
  measurements.forEach((m, index) => {
    comparisonWindows(m.graph).forEach((win, winIndex) => {
      rows.push({ measurement: m, index, win, winIndex, key: index + ':' + winIndex });
    });
  });
  return rows;
}

/** The strictest checked limit at a marker's frequency, as the main marker table reports it. */
export function comparisonMarkerTarget(
  graph: Graph | null | undefined,
  marker: Marker,
): { target: string; delta: number | null } {
  const defs = ((graph && graph.limits) || {}) as Record<string, ImportedLimitDef>;
  let strictest = Infinity;
  let target = 'None';
  activeComparisonLimits(graph).keys.forEach((key) => {
    const value = getLimitAtFreq(key, marker.freq, defs);
    if (value < strictest) {
      strictest = value;
      target = (defs[key] && defs[key].label) || key;
    }
  });
  return {
    target,
    delta: Number.isFinite(strictest) ? marker.amp - strictest : null,
  };
}

export interface ComparisonPointRow {
  measurement: ComparisonMeasurement;
  index: number;
  marker: Marker;
  markerIndex: number;
  target: { target: string; delta: number | null };
}

export function comparisonPointRows(measurements: ComparisonMeasurement[]): ComparisonPointRow[] {
  const rows: ComparisonPointRow[] = [];
  measurements.forEach((m, index) => {
    const markers = ((m.graph && m.graph.markers) || []) as Marker[];
    markers.forEach((marker, markerIndex) => {
      rows.push({
        measurement: m,
        index,
        marker,
        markerIndex,
        target: comparisonMarkerTarget(m.graph, marker),
      });
    });
  });
  return rows;
}

export interface ComparisonSummary {
  measurements: number;
  traces: number;
  pass: number;
  fail: number;
  pending: number;
  notRun: number;
  rangeMin: number;
  rangeMax: number;
  /** The shared category of the picks, or null when there are none. */
  category: EmissionCategory | null;
  /** The shared amplitude unit the summary and tables print. */
  unit: string;
}

export function comparisonSummary(measurements: ComparisonMeasurement[]): ComparisonSummary {
  const count = (status: string) => measurements.filter((m) => m.status.status === status).length;
  const rangeMin = measurements.length
    ? Math.min.apply(null, measurements.map((m) => m.rangeMin))
    : 30;
  const rangeMax = measurements.length
    ? Math.max.apply(null, measurements.map((m) => m.rangeMax))
    : 1000;
  return {
    measurements: measurements.length,
    traces: measurements.reduce((sum, m) => sum + m.traces.length, 0),
    pass: count('pass'),
    fail: count('fail'),
    pending: count('pending'),
    notRun: count('notRun'),
    rangeMin,
    rangeMax,
    category: comparisonCategory(measurements),
    unit: comparisonUnit(measurements),
  };
}

/**
 * The frame the comparison opens in, and the one Reset view returns to.
 *
 * The active view's own viewport wins when that view is one of the compared measurements:
 * the sidebar's Viewport Range then edits exactly the range the comparison is looking
 * through. A comparison opened while some other tab is active starts on the union of the
 * compared views' viewports, so no selected view's judged band is cut off. `null` means no
 * measurement carries a usable viewport and the caller should fall back to the data fit.
 *
 * This is the screen's frame only; the printed comparison keeps its documented fit of all
 * compared data (`comparisonFitRange`), which is independent of gestures and of the screen.
 */
export function comparisonViewportRange(
  measurements: ComparisonMeasurement[],
  activeGraphId?: string | null,
): AxisRange | null {
  const usable = (vp: AxisRange | null | undefined): vp is AxisRange => !!vp
    && Number.isFinite(vp.xMin) && Number.isFinite(vp.xMax)
    && Number.isFinite(vp.yMin) && Number.isFinite(vp.yMax)
    && vp.xMin > 0 && vp.xMax > vp.xMin && vp.yMax > vp.yMin;

  if (activeGraphId) {
    const active = measurements.find((m) => m.graphId === activeGraphId && usable(m.viewport));
    if (active) {
      const vp = active.viewport;
      return { xMin: vp.xMin, xMax: vp.xMax, yMin: vp.yMin, yMax: vp.yMax };
    }
  }

  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  let found = false;
  measurements.forEach((m) => {
    if (!usable(m.viewport)) return;
    found = true;
    xMin = Math.min(xMin, m.viewport.xMin);
    xMax = Math.max(xMax, m.viewport.xMax);
    yMin = Math.min(yMin, m.viewport.yMin);
    yMax = Math.max(yMax, m.viewport.yMax);
  });
  if (!found) return null;
  return { xMin, xMax, yMin, yMax };
}

/**
 * The printed figure's range (decision D1): every visible trace and every checked limit of
 * every compared measurement, fitted at click time — never the on-screen zoom/pan. The
 * printed comparison and the data-tables' peak scan read this one definition.
 *
 * Frequency gets the Reset view's 2 % log padding; amplitude starts at 0 (or the data
 * minimum when that is below zero) and reaches at least 80 dBµV, rounded up to 10 dB.
 */
export function comparisonFitRange(measurements: ComparisonMeasurement[]): AxisRange {
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;

  const visit = (freqs: ArrayLike<number> | null | undefined, amps: ArrayLike<number> | null | undefined) => {
    if (!freqs) return;
    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i];
      if (Number.isFinite(f)) {
        if (f < xMin) xMin = f;
        if (f > xMax) xMax = f;
      }
    }
    if (!amps) return;
    const n = Math.min(freqs.length, amps.length);
    for (let i = 0; i < n; i++) {
      const a = amps[i];
      if (!Number.isFinite(a)) continue;
      if (a < yMin) yMin = a;
      if (a > yMax) yMax = a;
    }
  };

  measurements.forEach((m) => {
    (m.traces || []).forEach((trace: Trace) => visit(trace.freqs, trace.amps));
    const defs = ((m.graph && m.graph.limits) || {}) as Record<string, ImportedLimitDef>;
    activeComparisonLimits(m.graph).keys.forEach((key) => {
      const points = defs[key] && defs[key].data;
      if (!Array.isArray(points)) return;
      points.forEach((point) => {
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
        if (point.x < xMin) xMin = point.x;
        if (point.x > xMax) xMax = point.x;
        if (point.y < yMin) yMin = point.y;
        if (point.y > yMax) yMax = point.y;
      });
    });
  });

  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || !(xMax > xMin) || xMin <= 0) {
    return { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };
  }
  const pad = Math.pow(xMax / xMin, 0.02);
  xMin = xMin / pad;
  xMax = xMax * pad;
  if (!Number.isFinite(yMin)) yMin = 0;
  if (!Number.isFinite(yMax)) yMax = 80;
  const low = Math.min(0, Math.floor(yMin / 10) * 10);
  const high = Math.max(80, Math.ceil((yMax + 5) / 10) * 10);
  return { xMin, xMax, yMin: low, yMax: high > low ? high : low + 10 };
}

/**
 * Reduce a long sweep to log-frequency buckets, keeping BOTH the lowest and the highest
 * sample in each bucket — the same envelope the Spectrum view and printed reports draw.
 * Every extreme of the data is preserved, so a thinned trace is visually identical to the
 * full-resolution trace on the logarithmic axis. Peaks are always computed from raw samples.
 */
export function comparisonDecimate(
  freqs: ArrayLike<number> | null | undefined,
  amps: ArrayLike<number> | null | undefined,
  maxPoints: number,
  xMin?: number,
  xMax?: number,
): Array<{ x: number; y: number }> {
  if (!freqs || !amps) return [];
  const n = Math.min(freqs.length, amps.length);
  if (n === 0) return [];
  const first = freqs[0] > 0 ? freqs[0] : 1;
  const last = freqs[n - 1] > first ? freqs[n - 1] : first * 10;
  const lo = Number.isFinite(xMin) && (xMin as number) > 0 ? (xMin as number) : first;
  const hi = Number.isFinite(xMax) && (xMax as number) > lo ? (xMax as number) : last;
  if (n <= maxPoints) {
    const all: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < n; i++) {
      if (Number.isFinite(freqs[i]) && Number.isFinite(amps[i])) all.push({ x: freqs[i], y: amps[i] });
    }
    return all;
  }
  return getViewportSample(freqs, amps, lo, hi, Math.max(1, Math.floor(maxPoints / 2)));
}

/** One solid dataset per visible trace, one colour per measurement (lighter for second+). */
export interface ComparisonTraceDataset {
  label: string;
  traceId: string;
  measurementKey: string;
  measurementLabel: string;
  /** Envelope mode keeps each compared graph in its own min/max band. */
  envelopeGroup: string;
  envelopeGroupLabel: string;
  envelopeGroupColor: string;
  data: Array<{ x: number; y: number }>;
  borderColor: string;
  backgroundColor: string;
  borderWidth: number;
  borderDash: number[];
  pointRadius: number;
  pointHoverRadius: number;
  fill: boolean;
  tension: number;
  order: number;
}

interface CachedTraceEnvelope {
  freqs: Trace['freqs'];
  amps: Trace['amps'];
  envelope: TraceEnvelope;
}

const comparisonEnvelopes = new WeakMap<object, CachedTraceEnvelope>();

function traceEnvelope(trace: Trace): TraceEnvelope {
  const cached = comparisonEnvelopes.get(trace as object);
  if (cached && cached.freqs === trace.freqs && cached.amps === trace.amps) return cached.envelope;
  const envelope = buildTraceEnvelope(trace.freqs || [], trace.amps || []);
  comparisonEnvelopes.set(trace as object, {
    freqs: trace.freqs,
    amps: trace.amps,
    envelope,
  });
  return envelope;
}

export interface ComparisonViewport {
  xMin: number;
  xMax: number;
}

export function comparisonTraceDatasets(
  measurements: ComparisonMeasurement[],
  maxPoints = 4096,
  viewport?: ComparisonViewport | null,
): ComparisonTraceDataset[] {
  const datasets: ComparisonTraceDataset[] = [];
  const hasViewport = !!viewport
    && Number.isFinite(viewport.xMin) && Number.isFinite(viewport.xMax)
    && viewport.xMin > 0 && viewport.xMax > viewport.xMin;
  measurements.forEach((m, index) => {
    const color = comparisonColor(index);
    const multiple = m.traces.length > 1;
    const base = comparisonMeasureName(m);
    m.traces.forEach((trace, traceIndex) => {
      const freqs = trace.freqs || [];
      const amps = trace.amps || [];
      const n = Math.min(freqs.length, amps.length);
      if (n === 0) return;
      const xMin = hasViewport ? (viewport as ComparisonViewport).xMin : freqs[0];
      const xMax = hasViewport ? (viewport as ComparisonViewport).xMax : freqs[n - 1];
      const points = getEnvelopeSample(freqs, amps, traceEnvelope(trace), xMin, xMax, maxPoints);
      if (points.length < 2) return;
      // One colour per measurement; a second trace on the same graph is the same colour,
      // lighter, so a dashed line in this chart always means a limit line.
      const ink = traceIndex ? color + '99' : color;
      datasets.push({
        label: multiple ? base + ' · ' + (trace.label || 'trace') : base,
        traceId: trace.id,
        measurementKey: m.key,
        measurementLabel: base,
        envelopeGroup: m.key,
        envelopeGroupLabel: 'Envelope · ' + base,
        envelopeGroupColor: color,
        data: points,
        borderColor: ink,
        backgroundColor: ink,
        borderWidth: 1.4,
        borderDash: [],
        pointRadius: 0,
        pointHoverRadius: 0,
        fill: false,
        tension: 0,
        order: 10,
      });
    });
  });
  return datasets;
}

/**
 * Apply the owning graph's view mode to the comparison's trace datasets. In Envelope mode
 * each compared graph collapses into its own min/max band (its own colour and name) rather
 * than all graphs sharing one band; every other mode keeps its per-trace treatment.
 */
export function applyComparisonViewMode(
  measurements: ComparisonMeasurement[],
  datasets: ComparisonTraceDataset[],
  viewMode: GraphViewMode,
  buckets = 1024,
): ViewModeDatasetResult {
  const hasCheckedLimits = measurements.some((m) => activeComparisonLimits(m.graph).keys.length > 0);
  const limitAt = viewMode.mode === 'exceedance' && hasCheckedLimits
    ? comparisonActiveLimitLookup(measurements)
    : undefined;
  return applyViewModeToDatasets(
    datasets as unknown as ViewModeInputDataset[],
    viewMode,
    { limitAt, buckets },
  );
}

/** Checked limit lines, deduped by label as on screen, dashed and clipped to the range. */
export function comparisonLimitDatasets(
  measurements: ComparisonMeasurement[],
  xMin: number,
  xMax: number,
): Array<Record<string, unknown>> {
  const seen: Record<string, boolean> = {};
  const out: Array<Record<string, unknown>> = [];
  measurements.forEach((m) => {
    const graph = m.graph;
    if (!graph || !graph.limits) return;
    const defs = graph.limits as Record<string, ImportedLimitDef>;
    const states = graph.limitCheckedStates || {};
    const active = buildActiveChartLimitDatasets(defs, (key) => (
      Object.prototype.hasOwnProperty.call(states, key)
        ? states[key] === true
        : !!(defs[key] && defs[key].defaultChecked === true)
    ), { xMin, xMax });
    active.forEach((ds) => {
      if (!ds || ds.hidden || !ds.data || !ds.data.length) return;
      const label = String(ds.label || 'Limit');
      if (seen[label]) return;
      seen[label] = true;
      out.push({
        label: 'Limit · ' + label,
        data: ds.data,
        borderColor: ds.borderColor || '#ef4444',
        borderDash: ds.borderDash || [5, 5],
        borderWidth: 1.4,
        pointRadius: 0,
        fill: false,
        hidden: false,
        order: 1000,
      });
    });
  });
  return out;
}

/** The Chart.js annotation boxes for the windows whose Visible box is ticked. */
export function comparisonWindowAnnotations(
  measurements: ComparisonMeasurement[],
): Record<string, Record<string, unknown>> {
  const annotations: Record<string, Record<string, unknown>> = {};
  measurements.forEach((m, index) => {
    const color = comparisonColor(index);
    comparisonVisibleWindows(m.graph).forEach((win, winIndex) => {
      annotations['compare_window_' + index + '_' + winIndex] = {
        type: 'box',
        xMin: win.xMin,
        xMax: win.xMax,
        yMin: win.yMin,
        yMax: win.yMax,
        backgroundColor: color + '12',
        borderColor: color,
        borderWidth: 1.5,
        borderDash: [4, 4],
        label: {
          display: true,
          content: (win.name || ('Window ' + (winIndex + 1))) + ' · '
            + m.test.name + ' ' + comparisonViewLabel(m.view),
          position: 'start',
          color,
          backgroundColor: 'rgba(255, 255, 255, 0.78)',
          font: { size: 9, weight: 'bold' },
          padding: 3,
        },
      };
    });
  });
  return annotations;
}

function roundFrame(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The key the capture writes with, so two frames that differ below 0.01 MHz count as one. */
export function comparisonFrameKey(win: ZoomWindow): string {
  return [
    roundFrame(win.xMin), roundFrame(win.xMax),
    roundFrame(win.yMin), roundFrame(win.yMax),
  ].join('|');
}

export interface ComparisonAppendixFrame {
  key: string;
  name: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  /** Indices (0-based, measurement order) of the measurements holding this frame. */
  holderIndexes: number[];
  holders: Array<{ key: string; label: string; windowName: string }>;
}

/**
 * Decision D3: one appendix figure per unique captured frame, with every holder named.
 * Capture writes the same frame to each compared graph, so a five-measurement comparison
 * normally produces one appendix page, not five.
 */
export function comparisonAppendixFrames(
  measurements: ComparisonMeasurement[],
): ComparisonAppendixFrame[] {
  const byKey = new Map<string, ComparisonAppendixFrame>();
  const frames: ComparisonAppendixFrame[] = [];
  measurements.forEach((m, index) => {
    comparisonWindows(m.graph).filter((win) => !!win.enabled).forEach((win) => {
      const key = comparisonFrameKey(win);
      let frame = byKey.get(key);
      if (!frame) {
        frame = {
          key,
          name: win.name || 'Zoom window',
          xMin: roundFrame(win.xMin),
          xMax: roundFrame(win.xMax),
          yMin: roundFrame(win.yMin),
          yMax: roundFrame(win.yMax),
          holderIndexes: [],
          holders: [],
        };
        byKey.set(key, frame);
        frames.push(frame);
      }
      if (frame.holderIndexes.indexOf(index) === -1) frame.holderIndexes.push(index);
      frame.holders.push({
        key: m.key,
        label: comparisonMeasureName(m),
        windowName: win.name || 'Zoom window',
      });
    });
  });
  return frames;
}

/** Row shape for the printed measurement table; the screen table uses the same fields. */
export function comparisonMeasurementLabel(m: ComparisonMeasurement): string {
  return [m.eutName, m.modeName].filter(Boolean).join(' / ');
}

export function comparisonStatusLabel(status: string): string {
  if (status === 'pass') return 'Pass';
  if (status === 'fail') return 'Fail';
  if (status === 'pending') return 'Pending';
  if (status === 'notRun') return 'Not run';
  if (status === 'notPlanned') return 'Not planned';
  return '—';
}

export function comparisonStatusIcon(status: string): string {
  return status === 'pass' ? '✓'
    : status === 'fail' ? '✕'
      : status === 'pending' ? '◔'
        : status === 'notRun' ? '○' : '—';
}

export function comparisonStatusText(status: string): string {
  return comparisonStatusIcon(status) + ' ' + comparisonStatusLabel(status);
}


/**
 * The graph whose saved view mode drives a comparison. The active view wins when it is one
 * of the compared measurements; otherwise the first measurement's graph owns it. Both the
 * screen and the printed comparison read this same choice, so they cannot disagree.
 */
export function comparisonViewModeOwner(
  project: Project | null | undefined,
  measurements: ComparisonMeasurement[],
): Graph | null {
  if (!measurements || measurements.length === 0) {
    return project && project.graphs ? (project.graphs[project.currentGraphId] || null) : null;
  }
  const currentId = project ? project.currentGraphId : null;
  if (currentId) {
    const active = measurements.find((m) => m.graphId === currentId);
    if (active) return active.graph || (project && project.graphs ? project.graphs[currentId] : null) || null;
  }
  const first = measurements[0];
  if (first.graph) return first.graph;
  return first.graphId && project && project.graphs ? (project.graphs[first.graphId] || null) : null;
}

export function comparisonViewMode(
  project: Project | null | undefined,
  measurements: ComparisonMeasurement[],
): GraphViewMode {
  const owner = comparisonViewModeOwner(project, measurements);
  return normalizeViewMode(owner && owner.viewMode);
}

/** Strictest checked limit across every compared graph at a frequency. */
export function comparisonActiveLimitLookup(
  measurements: ComparisonMeasurement[],
): (freq: number) => number {
  const keys: string[] = [];
  const defs: Record<string, ImportedLimitDef> = {};
  measurements.forEach((m) => {
    const graph = m.graph;
    if (!graph) return;
    Object.assign(defs, graph.limits || {});
    activeComparisonLimits(graph).keys.forEach((key) => {
      if (keys.indexOf(key) === -1) keys.push(key);
    });
  });
  return createLimitLookup(keys, defs);
}
