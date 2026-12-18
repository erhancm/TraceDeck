// Pure builders for the printable report: the runtime limit-checked-state lookup
// and full-range payload assembly from a graph's model. No DOM.

import { escHtml, META_FIELD_LABELS } from '../core/format';
import { sanitizeViewport } from '../chart/range';
import type { Trace, Marker, ZoomWindow, DocFields, GraphViewMode } from '../types/project';
import type { Point, ImportedLimitDef, ImportedLimitPoint, AxisRange, Peak } from '../types/chart';
import {
  applyDeltaToPoints,
  applyViewModeToDatasets,
  createLimitLookup,
  normalizeViewMode,
  type ViewModeInputDataset,
} from '../chart/view-mode';

export interface PrintableGraph {
  traces: Trace[];
  limits?: Record<string, ImportedLimitDef>;
  markers?: Marker[];
  zoomWindows?: ZoomWindow[];
  limitCheckedStates?: Record<string, boolean>;
  viewMode?: unknown;
}

/**
 * Whether a limit line is enabled for a graph in the printed report. Reads the
 * runtime per-graph checkbox state (graph.limitCheckedStates) — what the user
 * actually toggled on screen — and only falls back to the definition's
 * defaultChecked when no runtime state was ever recorded for that key.
 */
export function printLimitChecked(
  graph: Pick<PrintableGraph, 'limitCheckedStates' | 'limits'>,
  key: string,
): boolean {
  const states = graph.limitCheckedStates || {};
  if (Object.prototype.hasOwnProperty.call(states, key)) return states[key] === true;
  return !!(graph.limits && graph.limits[key] && graph.limits[key].defaultChecked === true);
}

export interface PrintPayloadTrace {
  label: string;
  data: Point[];
  borderColor: string;
  borderWidth?: number;
  borderDash?: number[];
  backgroundColor?: string;
  fill?: boolean | string;
  tension?: number;
  legendHidden?: boolean;
  segment?: Record<string, unknown> | null;
}

export interface PrintPayloadLimit {
  key: string;
  label: string;
  data: ImportedLimitPoint[];
  borderColor: string | undefined;
  checked: boolean;
}

export interface PrintPayload {
  traces: PrintPayloadTrace[];
  limits: PrintPayloadLimit[];
  markers: Point[];
  zoomWindows: ZoomWindow[];
  range: AxisRange;
  /** The view's saved display mode, so the report draws the same picture as the screen. */
  viewMode: GraphViewMode;
  /** Filled by the report builder (per-graph exceedances), not by the pure payload. */
  peaks?: Peak[];
  /** The printable metadata panel, filled by the report builder. */
  metaHtml?: string;
  /** The resolved page name, filled by the report builder. */
  graphName?: string;
}

/**
 * Build a single graph's print payload: visible traces, limit lines (with their
 * runtime-checked state resolved), markers, enabled zoom windows, and the overview
 * figure's axis range.
 *
 * Pass `viewport` (the project's configured default viewport) to frame every printed
 * overview identically, so reports from the same project are directly comparable.
 * Without it the range is derived from the data instead: it spans every visible trace
 * AND every enabled limit line (a limit can extend beyond the trace data, e.g. down to
 * 30 MHz), with the Y extent rounded out to a whole multiple of 10 dB.
 *
 * `showManualMarkers: false` drops user-placed markers from the payload entirely, so
 * they appear in neither the printed figures nor the markers table.
 */
export function buildGraphPrintPayload(
  graph: PrintableGraph,
  viewport?: Partial<AxisRange> | null,
  showManualMarkers = true,
): PrintPayload {
  const traces = graph.traces || [];
  let xMin = Infinity,
    xMax = -Infinity,
    yMin = Infinity,
    yMax = -Infinity;
  const visibleTraces = traces.filter((t) => !t.hidden);
  visibleTraces.forEach((t) => {
    const freqs = t.freqs;
    const amps = t.amps;
    if (freqs && freqs.length > 0) {
      for (let i = 0; i < freqs.length; i++) {
        if (freqs[i] < xMin) xMin = freqs[i];
        if (freqs[i] > xMax) xMax = freqs[i];
      }
    }
    if (amps && amps.length > 0) {
      for (let i = 0; i < amps.length; i++) {
        if (amps[i] < yMin) yMin = amps[i];
        if (amps[i] > yMax) yMax = amps[i];
      }
    }
  });

  const graphLimits = graph.limits || {};
  const limits: PrintPayloadLimit[] = Object.keys(graphLimits).map((k) => ({
    key: k,
    label: graphLimits[k].label,
    data: graphLimits[k].data || [],
    borderColor: graphLimits[k].color,
    checked: printLimitChecked(graph, k),
  }));

  limits.forEach((l) => {
    if (!l.checked) return;
    (l.data || []).forEach((pt) => {
      if (pt.x < xMin) xMin = pt.x;
      if (pt.x > xMax) xMax = pt.x;
      if (pt.y < yMin) yMin = pt.y;
      if (pt.y > yMax) yMax = pt.y;
    });
  });

  if (xMin === Infinity) {
    xMin = 30;
    xMax = 1000;
  }
  if (yMin === Infinity) {
    yMin = 0;
    yMax = 80;
  }
  yMin = Math.floor(yMin / 10) * 10;
  yMax = Math.ceil(yMax / 10) * 10;
  if (yMax <= yMin) yMax = yMin + 10;

  // A configured viewport wins outright — it's used verbatim, no data-driven widening
  // and no rounding, so the printed frame matches the on-screen default exactly.
  let range = viewport ? sanitizeViewport(viewport) : { xMin, xMax, yMin, yMax };

  const viewMode = normalizeViewMode(graph.viewMode);
  const rawDatasets: ViewModeInputDataset[] = visibleTraces.map((trace) => ({
    label: trace.label,
    traceId: trace.id,
    borderColor: trace.borderColor,
    borderWidth: 1,
    pointRadius: 0,
    fill: false,
    tension: 0.02,
    data: trace.freqs
      ? Array.from(trace.freqs, (f, i) => ({ x: f, y: (trace.amps && trace.amps[i]) || 0 }))
      : [],
  }));
  const activeLimitKeys = Object.keys(graphLimits).filter((key) => printLimitChecked(graph, key));
  const limitAt = viewMode.mode === 'exceedance' && activeLimitKeys.length
    ? createLimitLookup(activeLimitKeys, graphLimits)
    : undefined;
  const applied = applyViewModeToDatasets(rawDatasets, viewMode, { limitAt, buckets: 1024 });

  if (viewMode.mode === 'delta') {
    // The delta axis is its own frame: the viewport's raw amplitude limits do not apply.
    const deltaY = applied.deltaYRange || { yMin: -20, yMax: 20 };
    range = { xMin: range.xMin, xMax: range.xMax, yMin: deltaY.yMin, yMax: deltaY.yMax };
  }

  const rawMarkers = showManualMarkers
    ? (graph.markers || []).map((m) => ({ x: m.freq, y: m.amp }))
    : [];
  const markers = viewMode.mode === 'delta'
    ? applyDeltaToPoints(rawMarkers, applied.referencePoints)
    : rawMarkers;

  const printTraces: PrintPayloadTrace[] = applied.datasets.map((dataset) => ({
    label: dataset.label,
    data: dataset.data,
    borderColor: dataset.borderColor,
    borderWidth: dataset.borderWidth,
    ...(dataset.borderDash && dataset.borderDash.length ? { borderDash: dataset.borderDash } : {}),
    ...(dataset.backgroundColor ? { backgroundColor: dataset.backgroundColor } : {}),
    ...(dataset.fill !== false && dataset.fill !== undefined ? { fill: dataset.fill } : {}),
    ...(typeof dataset.tension === 'number' ? { tension: dataset.tension } : {}),
    ...(dataset.legendHidden ? { legendHidden: true } : {}),
    ...(dataset.segment ? { segment: dataset.segment } : {}),
  }));

  return {
    traces: printTraces,
    limits,
    markers,
    zoomWindows: viewMode.mode === 'delta'
      ? []
      : (graph.zoomWindows || [])
        .filter((w) => w.enabled)
        .map((w) => ({ ...w, name: escHtml(w.name) })),
    range,
    viewMode,
  };
}

export interface MetaTableGraph {
  doc: DocFields;
  metaFieldVisible?: Record<string, boolean>;
  metaFieldOrder?: string[];
}

/**
 * Build the printable metadata panel (EUT, engineer, notes, custom fields) for
 * a graph's visible doc fields. Free-text fields (notes/customNotes) render
 * full-width and line-clamped below the compact label/value grid — without a
 * clamp, a long lab note can push the chart that follows it off the printable
 * page, since the print layout clips overflow rather than growing the page.
 *
 * `isFieldShared`/`sharedDoc` are passed in rather than read off a live
 * ProjectState because print-all iterates every graph, not just the
 * currently-active one that ProjectState.getFieldValue() resolves against.
 */
export function buildGraphMetaTableHTML(
  graph: MetaTableGraph,
  isFieldShared: (key: string) => boolean,
  sharedDoc: Record<string, unknown>,
): string {
  const doc = graph.doc;
  const visible = graph.metaFieldVisible || {};
  const order = graph.metaFieldOrder || [];

  let gridItems = '';
  let longItems = '';
  order.forEach((key) => {
    if (!visible[key]) return;
    if (key === 'customNotes' || key === 'notes') {
      const val = escHtml(String(doc[key] || ''));
      if (val) {
        longItems += `<div class="meta-long"><div class="meta-label">${escHtml(META_FIELD_LABELS[key] || key)}</div><div class="meta-value-clamp">${val}</div></div>`;
      }
      return;
    }
    const rawVal = isFieldShared(key) ? sharedDoc[key] : doc[key];
    const val = rawVal != null && rawVal !== '' ? escHtml(String(rawVal)) : '';
    if (val) {
      gridItems += `<div class="meta-item"><div class="meta-label">${escHtml(META_FIELD_LABELS[key] || key)}</div><div class="meta-value">${val}</div></div>`;
    }
  });

  if (doc.customFields) {
    Object.keys(doc.customFields).forEach((ck) => {
      const cv = doc.customFields[ck];
      if (cv) {
        gridItems += `<div class="meta-item"><div class="meta-label">${escHtml(ck)}</div><div class="meta-value">${escHtml(cv)}</div></div>`;
      }
    });
  }

  if (!gridItems && !longItems) return '';
  return `<div class="meta-panel">${gridItems ? `<div class="meta-grid">${gridItems}</div>` : ''}${longItems}</div>`;
}

/** Per-graph peaks table for the printable report. Sorts `peaks` in place by descending margin. */
export function buildPeaksTableHTML(peaks: Peak[], unit = 'dBµV'): string {
  if (!peaks || peaks.length === 0) return '';
  peaks.sort((a, b) => b.margin - a.margin);
  let html = '<table><thead><tr><th>Frequency (MHz)</th><th>Amplitude (' + unit + ')</th><th>Limit (' + unit + ')</th><th>Exceedance</th></tr></thead><tbody>';
  peaks.forEach((p) => {
    html += `<tr><td>${p.freq.toFixed(4)}</td><td><strong>${p.amp.toFixed(2)}</strong></td><td>${p.limitVal.toFixed(2)}</td><td class="tbl-exceed">+${p.margin.toFixed(2)} dB</td></tr>`;
  });
  html += '</tbody></table>';
  return html;
}

/** Per-graph markers table for the printable report. */
export function buildMarkersTableHTML(markers: Marker[], unit = 'dBµV'): string {
  if (!markers || markers.length === 0) return '';
  let html = '<table><thead><tr><th>Frequency (MHz)</th><th>Amplitude (' + unit + ')</th><th>Target Label</th><th>Delta</th></tr></thead><tbody>';
  markers.forEach((m, idx) => {
    html += `<tr><td>${m.freq.toFixed(4)}</td><td><strong>${m.amp.toFixed(2)}</strong></td><td class="tbl-muted">Marker ${idx + 1}</td><td class="tbl-muted-strong">—</td></tr>`;
  });
  html += '</tbody></table>';
  return html;
}

/** Print-report chart height (mm): more traces/zoom windows = taller, capped at 130mm. */
export function getChartHeight(traceCount: number, zoomWindowCount: number): number {
  const baseHeight = 90;
  const traceExtra = Math.min(traceCount * 3, 20);
  const zoomExtra = zoomWindowCount * 2;
  return Math.min(baseHeight + traceExtra + zoomExtra, 130);
}
