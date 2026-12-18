// Per-graph view modes: pure display transforms shared by the live chart, the comparison
// overlay and the printed report. Nothing here changes measurement data, limits or peaks;
// everything works on already-sampled display points (the worker's viewport window, the
// comparison's decimated series or a report's full-range points).

import type { Point, ImportedLimitDef } from '../types/chart';
import type { GraphViewMode, GraphViewModeKind } from '../types/project';
import { getLimitAtFreq } from '../core/limits';
import { logInterpolate } from '../core/signal';

export const VIEW_MODE_OPTIONS: ReadonlyArray<{ value: GraphViewModeKind; label: string }> = [
  { value: 'overlay', label: 'Overlay' },
  { value: 'focus', label: 'Focus' },
  { value: 'envelope', label: 'Envelope' },
  { value: 'delta', label: 'Delta vs reference' },
  { value: 'exceedance', label: 'Exceedance only' },
];

const VIEW_MODE_KINDS = new Set<GraphViewModeKind>([
  'overlay', 'focus', 'envelope', 'delta', 'exceedance',
]);

const ENVELOPE_DEFAULTS = {
  fill: true,
  fillOpacity: 0.16,
  edgeOpacity: 1,
  edgeWidth: 1.8,
  upperEdge: true,
  lowerEdge: true,
};

function clampedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeViewMode(value: unknown): GraphViewMode {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const kind = typeof raw.mode === 'string' && VIEW_MODE_KINDS.has(raw.mode as GraphViewModeKind)
    ? (raw.mode as GraphViewModeKind)
    : 'overlay';
  const id = (candidate: unknown): string | null => (
    typeof candidate === 'string' && candidate.length > 0 ? candidate : null
  );
  return {
    mode: kind,
    focusTraceId: id(raw.focusTraceId),
    referenceTraceId: id(raw.referenceTraceId),
    envelopeFill: boolOr(raw.envelopeFill, ENVELOPE_DEFAULTS.fill),
    envelopeFillOpacity: clampedNumber(raw.envelopeFillOpacity, ENVELOPE_DEFAULTS.fillOpacity, 0, 1),
    envelopeEdgeOpacity: clampedNumber(raw.envelopeEdgeOpacity, ENVELOPE_DEFAULTS.edgeOpacity, 0, 1),
    envelopeEdgeWidth: clampedNumber(raw.envelopeEdgeWidth, ENVELOPE_DEFAULTS.edgeWidth, 0.5, 6),
    envelopeUpperEdge: boolOr(raw.envelopeUpperEdge, ENVELOPE_DEFAULTS.upperEdge),
    envelopeLowerEdge: boolOr(raw.envelopeLowerEdge, ENVELOPE_DEFAULTS.lowerEdge),
  };
}

export function viewModeLabel(mode: GraphViewModeKind): string {
  const found = VIEW_MODE_OPTIONS.find((option) => option.value === mode);
  return found ? found.label : 'Overlay';
}

export function isDeltaViewMode(value: unknown): boolean {
  return normalizeViewMode(value).mode === 'delta';
}

export function viewModeAxisTitle(value: unknown, unit: string): string {
  return normalizeViewMode(value).mode === 'delta'
    ? 'Δ Amplitude (dB)'
    : 'Amplitude (' + unit + ')';
}

export function viewModeTooltipUnit(value: unknown, unit: string): string {
  return normalizeViewMode(value).mode === 'delta' ? 'dB' : unit;
}

/** Parse a CSS colour into rgba components; used to ghost unfocused traces. */
function parseColor(color: string): { r: number; g: number; b: number; a: number } {
  const s = String(color == null ? '' : color).trim();
  if (s.charAt(0) === '#') {
    const h = s.slice(1);
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: 1,
      };
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].every((n) => Number.isFinite(n))) return { r, g, b, a };
    }
  }
  const m = /rgba?\(([^)]+)\)/.exec(s);
  if (m) {
    const p = m[1].split(',').map((v) => parseFloat(v));
    if (p.length >= 3 && p.slice(0, 3).every((n) => Number.isFinite(n))) {
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
    }
  }
  return { r: 15, g: 23, b: 42, a: 1 };
}

/** Same hue at a reduced opacity, as rgba() so canvas and Chart.js both read it. */
export function ghostColor(color: string, alpha = 0.16): string {
  const c = parseColor(color);
  const a = Math.max(0, Math.min(1, c.a * alpha));
  return 'rgba(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ', ' + a.toFixed(3) + ')';
}

export function colorWithAlpha(color: string, alpha = 0.18): string {
  return ghostColor(color, alpha);
}

export interface ViewModeInputDataset {
  label: string;
  data: Point[];
  borderColor?: string;
  borderWidth?: number;
  borderDash?: number[];
  backgroundColor?: string;
  pointRadius?: number;
  pointHoverRadius?: number;
  fill?: boolean | string;
  tension?: number;
  order?: number;
  hidden?: boolean;
  traceId?: string;
  legendHidden?: boolean;
  segment?: Record<string, unknown> | null;
  /**
   * Envelope mode groups: datasets sharing an `envelopeGroup` collapse into one
   * min/max band for that group instead of one band across every dataset.
   */
  envelopeGroup?: string;
  /** Legend label for the group's closed band. */
  envelopeGroupLabel?: string;
  /** Band colour for the group; defaults to the first visible trace's colour. */
  envelopeGroupColor?: string;
  [key: string]: unknown;
}

export interface ViewModeOutputDataset extends ViewModeInputDataset {
  data: Point[];
  borderColor: string;
  borderWidth: number;
  borderDash: number[];
  pointRadius: number;
  fill: boolean | string;
  segment?: Record<string, unknown> | null;
}

export interface ViewModeDatasetOptions {
  /** Strictest checked limit at a frequency; enables Exceedance-only styling. */
  limitAt?: (freq: number) => number;
  /** Bucket budget for Envelope mode. */
  buckets?: number;
  /** Colour of the collapsed envelope band. */
  envelopeColor?: string;
}

export interface ViewModeDatasetResult {
  datasets: ViewModeOutputDataset[];
  focusId: string | null;
  referenceId: string | null;
  /** Raw sampled points of the reference trace, for transforming markers/overlays. */
  referencePoints: Point[] | null;
  /** Symmetric y extent of the delta traces, or null when not in delta mode. */
  deltaYRange: { yMin: number; yMax: number } | null;
  hideLimits: boolean;
  hideWindowAnnotations: boolean;
  mode: GraphViewModeKind;
}

/** The strictest value among the active limit lines at a frequency. */
export function createLimitLookup(
  activeKeys: string[],
  defs: Record<string, ImportedLimitDef> | null | undefined,
): (freq: number) => number {
  const keys = (activeKeys || []).filter((key) => !!key);
  return (freq: number): number => {
    let strictest = Infinity;
    for (let i = 0; i < keys.length; i++) {
      const value = getLimitAtFreq(keys[i], freq, defs || undefined);
      if (value < strictest) strictest = value;
    }
    return strictest;
  };
}

/** Preferred trace id when it is present and visible, else the first visible trace. */
export function resolveViewTraceId(
  preferredId: string | null | undefined,
  traces: Array<{ traceId?: string; hidden?: boolean }>,
): string | null {
  const visible = (traces || []).filter((trace) => trace && !trace.hidden && trace.traceId);
  if (preferredId) {
    const match = visible.find((trace) => trace.traceId === preferredId);
    if (match) return match.traceId || null;
    const anyMatch = (traces || []).find((trace) => trace && trace.traceId === preferredId);
    if (anyMatch && !anyMatch.hidden) return anyMatch.traceId || null;
  }
  return visible.length ? (visible[0].traceId || null) : null;
}

/**
 * Collapse every supplied trace's points into one min/max envelope over log-frequency
 * buckets. Upper points are the highest sample of each bucket across all traces; lower
 * points are the lowest. Both preserve the sample's real frequency so a peak does not
 * slide sideways when it defines the envelope.
 */
export function combineEnvelope(
  pointSets: Point[][],
  maxBuckets = 512,
): { upper: Point[]; lower: Point[]; count: number } | null {
  let xMin = Infinity;
  let xMax = -Infinity;
  let count = 0;
  (pointSets || []).forEach((points) => {
    if (!points || !points.length) return;
    let used = false;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !(p.x > 0)) continue;
      if (p.x < xMin) xMin = p.x;
      if (p.x > xMax) xMax = p.x;
      used = true;
    }
    if (used) count++;
  });
  if (!count || !Number.isFinite(xMin) || !Number.isFinite(xMax)) return null;

  const buckets = Math.max(8, Math.floor(Number.isFinite(maxBuckets) ? maxBuckets : 512));
  const logLo = Math.log10(xMin);
  const logHi = Math.log10(xMax);
  const logSpan = logHi - logLo;
  const useLog = logSpan > 1e-9;
  const slotMin: Array<Point | null> = new Array(buckets).fill(null);
  const slotMax: Array<Point | null> = new Array(buckets).fill(null);

  (pointSets || []).forEach((points) => {
    if (!points || !points.length) return;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !(p.x > 0)) continue;
      let b = useLog
        ? Math.floor(((Math.log10(p.x) - logLo) / logSpan) * buckets)
        : Math.floor(((p.x - xMin) / (xMax - xMin || 1)) * buckets);
      if (!(b >= 0)) b = 0;
      else if (b >= buckets) b = buckets - 1;
      const currentMin = slotMin[b];
      if (!currentMin || p.y < currentMin.y) slotMin[b] = { x: p.x, y: p.y };
      const currentMax = slotMax[b];
      if (!currentMax || p.y > currentMax.y) slotMax[b] = { x: p.x, y: p.y };
    }
  });

  const upper: Point[] = [];
  const lower: Point[] = [];
  for (let b = 0; b < buckets; b++) {
    if (slotMax[b]) upper.push(slotMax[b] as Point);
    if (slotMin[b]) lower.push(slotMin[b] as Point);
  }
  if (upper.length < 2 && lower.length < 2) {
    if (!upper.length) return null;
  }
  return { upper, lower, count };
}

/** Interpolate a trace's amplitude at x, or null outside its frequency span. */
export function interpolateSeriesValue(points: Point[] | null | undefined, x: number): number | null {
  if (!points || !points.length) return null;
  const n = points.length;
  if (x < points[0].x || x > points[n - 1].x) return null;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const xm = points[mid].x;
    if (xm === x) return points[mid].y;
    if (xm < x) lo = mid + 1;
    else hi = mid - 1;
  }
  if (hi < 0 || lo >= n) return null;
  const a = points[hi];
  const b = points[lo];
  if (a.x === b.x) return a.y;
  const value = logInterpolate(x, a.x, a.y, b.x, b.y);
  return Number.isFinite(value) ? value : null;
}

/** Subtract the reference trace at each point's frequency. */
export function applyDeltaToPoints(points: Point[] | null | undefined, referencePoints: Point[] | null | undefined): Point[] {
  if (!points || !points.length || !referencePoints || !referencePoints.length) return [];
  const out: Point[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const refY = interpolateSeriesValue(referencePoints, p.x);
    if (refY == null) continue;
    out.push({ x: p.x, y: p.y - refY });
  }
  return out;
}

/** Symmetric, human-readable y extent for delta traces (zero is always on the chart). */
export function deltaYRange(datasets: Array<{ data?: ArrayLike<Point> }>): { yMin: number; yMax: number } {
  let maxAbs = 0;
  (datasets || []).forEach((dataset) => {
    const data = dataset && dataset.data;
    if (!data) return;
    for (let i = 0; i < data.length; i++) {
      const y = data[i] && data[i].y;
      if (!Number.isFinite(y)) continue;
      const abs = Math.abs(y as number);
      if (abs > maxAbs) maxAbs = abs;
    }
  });
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) maxAbs = 10;
  const step = maxAbs <= 5 ? 1 : maxAbs <= 20 ? 5 : 10;
  const bound = Math.ceil((maxAbs + step * 0.1) / step) * step;
  return { yMin: -bound, yMax: bound };
}

function segmentOverLimit(ctx: unknown, limitAt: (freq: number) => number): boolean {
  const c = ctx as { p0?: { parsed?: Point; x?: number; y?: number }; p1?: { parsed?: Point; x?: number; y?: number } } | null;
  const p0 = c && c.p0 ? (c.p0.parsed || c.p0) : null;
  const p1 = c && c.p1 ? (c.p1.parsed || c.p1) : null;
  if (!p0 || !p1) return false;
  const x0 = p0.x as number;
  const y0 = p0.y as number;
  const x1 = p1.x as number;
  const y1 = p1.y as number;
  if (![x0, y0, x1, y1].every((v) => Number.isFinite(v))) return false;
  const l0 = limitAt(x0);
  const l1 = limitAt(x1);
  return (Number.isFinite(l0) && y0 > l0) || (Number.isFinite(l1) && y1 > l1);
}

function withBaseStyle(dataset: ViewModeInputDataset): ViewModeOutputDataset {
  return {
    ...dataset,
    data: Array.isArray(dataset.data) ? dataset.data : [],
    borderColor: dataset.borderColor || '#000000',
    borderWidth: typeof dataset.borderWidth === 'number' ? dataset.borderWidth : 1.2,
    borderDash: Array.isArray(dataset.borderDash) ? dataset.borderDash.slice() : [],
    pointRadius: typeof dataset.pointRadius === 'number' ? dataset.pointRadius : 0,
    fill: dataset.fill === undefined ? false : dataset.fill,
  };
}

/** Upper edge plus its filled lower edge, paired so `fill: '-1'` closes the band. */
function envelopeBandDatasets(
  band: { upper: Point[]; lower: Point[] },
  label: string,
  color: string,
  firstOrder: number,
  style: GraphViewMode,
): ViewModeOutputDataset[] {
  const fillOn = style.envelopeFill && style.envelopeFillOpacity > 0;
  const fill = fillOn ? colorWithAlpha(color, style.envelopeFillOpacity) : 'rgba(0, 0, 0, 0)';
  const edgeOn = style.envelopeEdgeOpacity > 0;
  const edge = style.envelopeEdgeOpacity >= 1
    ? color
    : colorWithAlpha(color, style.envelopeEdgeOpacity);
  const upperWidth = style.envelopeUpperEdge && edgeOn ? style.envelopeEdgeWidth : 0;
  const lowerWidth = style.envelopeLowerEdge && edgeOn
    ? Math.max(0.5, style.envelopeEdgeWidth * 0.6)
    : 0;
  const upper: ViewModeOutputDataset = {
    label,
    data: band.upper,
    borderColor: edge,
    backgroundColor: fill,
    borderWidth: upperWidth,
    borderDash: [],
    pointRadius: 0,
    pointHoverRadius: 0,
    fill: false,
    tension: 0,
    order: firstOrder,
    hidden: false,
    legendHidden: false,
    viewModePart: 'upper',
  };
  const lower: ViewModeOutputDataset = {
    label,
    data: band.lower,
    borderColor: edge,
    backgroundColor: fill,
    borderWidth: lowerWidth,
    borderDash: [],
    pointRadius: 0,
    pointHoverRadius: 0,
    fill: fillOn ? '-1' : false,
    tension: 0,
    order: firstOrder + 1,
    hidden: false,
    legendHidden: true,
    viewModePart: 'lower',
  };
  return [upper, lower];
}

/**
 * Apply a view mode to a list of trace datasets. Callers keep their own limit/marker
 * datasets and consult the result's flags (hideLimits / hideWindowAnnotations) and the
 * reference points when building those overlays.
 */
export function applyViewModeToDatasets(
  input: ViewModeInputDataset[],
  settings: unknown,
  options: ViewModeDatasetOptions = {},
): ViewModeDatasetResult {
  const config = normalizeViewMode(settings);
  const mode = config.mode;
  const source = (input || []).map(withBaseStyle);

  if (mode === 'overlay' || source.length === 0) {
    return {
      datasets: source,
      focusId: null,
      referenceId: null,
      referencePoints: null,
      deltaYRange: null,
      hideLimits: false,
      hideWindowAnnotations: false,
      mode,
    };
  }

  if (mode === 'focus') {
    const focusId = resolveViewTraceId(config.focusTraceId, source);
    const datasets = source.map((dataset) => {
      if (dataset.hidden) return dataset;
      const focused = dataset.traceId === focusId;
      return {
        ...dataset,
        borderColor: focused ? dataset.borderColor : ghostColor(dataset.borderColor, 0.16),
        borderWidth: focused ? Math.max(1.8, dataset.borderWidth) : Math.min(1, dataset.borderWidth),
      };
    });
    return {
      datasets,
      focusId,
      referenceId: null,
      referencePoints: null,
      deltaYRange: null,
      hideLimits: false,
      hideWindowAnnotations: false,
      mode,
    };
  }

  if (mode === 'exceedance') {
    if (typeof options.limitAt !== 'function') {
      return {
        datasets: source,
        focusId: null,
        referenceId: null,
        referencePoints: null,
        deltaYRange: null,
        hideLimits: false,
        hideWindowAnnotations: false,
        mode,
      };
    }
    const limitAt = options.limitAt;
    const datasets = source.map((dataset) => {
      const fullColor = dataset.borderColor;
      const dim = ghostColor(fullColor, 0.16);
      const baseWidth = dataset.borderWidth;
      return {
        ...dataset,
        segment: {
          borderColor: (ctx: unknown) => (segmentOverLimit(ctx, limitAt) ? fullColor : dim),
          borderWidth: (ctx: unknown) => (segmentOverLimit(ctx, limitAt) ? Math.max(1.6, baseWidth) : Math.min(1, baseWidth)),
        },
      };
    });
    return {
      datasets,
      focusId: null,
      referenceId: null,
      referencePoints: null,
      deltaYRange: null,
      hideLimits: false,
      hideWindowAnnotations: false,
      mode,
    };
  }

  if (mode === 'envelope') {
    const visible = source.filter((dataset) => !dataset.hidden && dataset.data.length > 0);
    const buckets = options.buckets || 512;
    const grouped = visible.some((dataset) => (
      typeof dataset.envelopeGroup === 'string' && dataset.envelopeGroup.length > 0
    ));
    let datasets: ViewModeOutputDataset[] = [];
    if (grouped) {
      const groups = new Map<string, ViewModeInputDataset[]>();
      visible.forEach((dataset) => {
        const key = typeof dataset.envelopeGroup === 'string' ? dataset.envelopeGroup : '';
        const group = groups.get(key);
        if (group) group.push(dataset);
        else groups.set(key, [dataset]);
      });
      groups.forEach((group, key) => {
        const band = combineEnvelope(group.map((dataset) => dataset.data), buckets);
        if (!band) return;
        const first = group[0];
        const color = (typeof first.envelopeGroupColor === 'string' && first.envelopeGroupColor)
          || first.borderColor
          || options.envelopeColor
          || '#2563eb';
        const label = (typeof first.envelopeGroupLabel === 'string' && first.envelopeGroupLabel)
          || first.label
          || ('Envelope · ' + key);
        const firstOrder = typeof first.order === 'number' ? first.order : 10;
        datasets.push.apply(datasets, envelopeBandDatasets(band, label, color, firstOrder, config));
      });
    } else {
      const band = combineEnvelope(visible.map((dataset) => dataset.data), buckets);
      if (band) {
        const color = options.envelopeColor || '#2563eb';
        const firstOrder = visible.length && typeof visible[0].order === 'number' ? visible[0].order : 10;
        const label = 'Envelope · ' + band.count + ' trace' + (band.count === 1 ? '' : 's');
        datasets = envelopeBandDatasets(band, label, color, firstOrder, config);
      }
    }
    if (!datasets.length) {
      return {
        datasets: source,
        focusId: null,
        referenceId: null,
        referencePoints: null,
        deltaYRange: null,
        hideLimits: false,
        hideWindowAnnotations: false,
        mode,
      };
    }
    return {
      datasets,
      focusId: null,
      referenceId: null,
      referencePoints: null,
      deltaYRange: null,
      hideLimits: false,
      hideWindowAnnotations: false,
      mode,
    };
  }

  if (mode === 'delta') {
    const referenceId = resolveViewTraceId(config.referenceTraceId, source);
    const referenceDataset = source.find((dataset) => dataset.traceId === referenceId) || null;
    const referencePoints = referenceDataset ? referenceDataset.data : null;
    const datasets = source.map((dataset) => ({
      ...dataset,
      data: referencePoints ? applyDeltaToPoints(dataset.data, referencePoints) : [],
    }));
    const range = deltaYRange(datasets.filter((dataset) => !dataset.hidden));
    return {
      datasets,
      focusId: null,
      referenceId,
      referencePoints,
      deltaYRange: range,
      hideLimits: true,
      hideWindowAnnotations: true,
      mode,
    };
  }

  return {
    datasets: source,
    focusId: null,
    referenceId: null,
    referencePoints: null,
    deltaYRange: null,
    hideLimits: false,
    hideWindowAnnotations: false,
    mode,
  };
}
