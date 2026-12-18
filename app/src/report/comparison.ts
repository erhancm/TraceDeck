// The printed comparison: one page-by-page payload built from the shared comparison model
// (order, palette, checked limits, peaks, points, windows, fit), plus the package half of
// decision D2 — one ordinary graph report section per compared view, in the same order.
//
// Pure: no DOM and no report window. The shell (shell.ts) writes these pages.

import type { GraphViewMode, Project } from '../types/project';
import type { Peak, Point } from '../types/chart';
import { escHtml } from '../core/format';
import { categoryLabel } from '../core/emission';
import type {
  ComparisonAppendixFrame,
  ComparisonMeasurement,
  ComparisonPick,
  ComparisonPointRow,
  ComparisonSummary,
  ComparisonWindowRow,
} from '../compare/model';
import {
  activeComparisonLimits,
  comparisonAppendixFrames,
  comparisonColor,
  comparisonColorClass,
  comparisonExceedancePeaks,
  comparisonFitRange,
  comparisonLimitDatasets,
  comparisonMeasureName,
  comparisonPointRows,
  comparisonSummary,
  comparisonTraceDatasets,
  comparisonViewMode,
  applyComparisonViewMode,
  comparisonUnit,
  comparisonViewLabel,
  comparisonWindowAnnotations,
  comparisonWindowRows,
  orderedComparisonMeasurements,
} from '../compare/model';
import { comparisonChartOptions } from './chart-options';
import {
  MAX_TABLE_ROWS,
  ROWS_PER_PAGE,
  chunk,
  createCanvasIdFactory,
} from './paging';
import {
  applyDeltaToPoints,
  viewModeAxisTitle,
  viewModeTooltipUnit,
} from '../chart/view-mode';
import { buildGraphSection } from './graph-report';
import type { ReportChartSpec, ReportDocumentSpec, ReportPageSpec, ReportSectionSpec } from './spec';

const MEASUREMENT_ROWS_PER_PAGE = 8;
const COMPARISON_FIGURE_TITLE = 'Figure 1 — Overlaid emissions (fitted to all compared data)';

const nextCanvasId = createCanvasIdFactory('compare');

export interface ComparisonLayerState {
  windows: boolean;
  peaks: boolean;
  points: boolean;
}

export interface ComparisonPayloadOptions {
  includePeaks: boolean;
  includeMarkers: boolean;
  layers: ComparisonLayerState;
  generatedAt?: string;
}

export interface ComparisonReportOptions extends ComparisonPayloadOptions {
  includeIndividual: boolean;
  showManualMarkers: boolean;
  generatedAt: string;
  title?: string;
  projectName?: string;
  autoPrint?: boolean;
}

export interface ComparisonMeasurementRow {
  index: number;
  measurement: ComparisonMeasurement;
  key: string;
  eut: string;
  mode: string;
  test: string;
  view: string;
  category: string;
  standard: string;
  rangeMin: number;
  rangeMax: number;
  runDate: string | null;
  status: string;
  marginDb: number | null;
  peak: { freq: number; amp: number } | null;
  color: string;
  graphId: string | null;
  traceCount: number;
}

export interface ComparisonPeakRow {
  measurementIndex: number;
  measurement: ComparisonMeasurement;
  measurementLabel: string;
  trace: string;
  freq: number;
  amp: number;
  limitVal: number;
  margin: number;
}

export interface ComparisonPointPrintRow {
  measurementIndex: number;
  measurement: ComparisonMeasurement;
  measurementLabel: string;
  trace: string;
  freq: number;
  amp: number;
  target: string;
  delta: number | null;
}

export interface ComparisonWindowPrintRow {
  measurementIndex: number;
  measurement: ComparisonMeasurement;
  measurementLabel: string;
  window: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  visible: boolean;
  enabled: boolean;
}

export interface ComparisonPrintPayload {
  title: string;
  projectName: string;
  generatedAt: string;
  summary: ComparisonSummary;
  measurements: ComparisonMeasurementRow[];
  series: {
    traces: unknown[];
    limits: unknown[];
  };
  windows: {
    rows: ComparisonWindowPrintRow[];
    appendix: ComparisonAppendixFrame[];
  };
  peaks: ComparisonPeakRow[];
  points: ComparisonPointPrintRow[];
  range: { xMin: number; xMax: number; yMin: number; yMax: number };
  /** The owning graph's saved display mode; both screen and report apply this same one. */
  viewMode: GraphViewMode;
  /** Raw sampled points of the delta reference trace, for transforming overlays. */
  referencePoints: Point[] | null;
  hasCheckedLimits: boolean;
  /** Amplitude unit shared by the measured category (dBµV/m or dBµV). */
  unit: string;
  tablesHtml: {
    measurements: string;
    windows: string;
    peaks: string;
    points: string;
  };
}

function pad2(value: number): string {
  const s = String(value);
  return s.length < 2 ? '0' + s : s;
}

function freqLabel(freq: number): string {
  if (!Number.isFinite(freq)) return '—';
  return freq >= 1000 ? (freq / 1000).toFixed(2) + ' GHz' : freq.toFixed(1) + ' MHz';
}

function shortDate(iso: string | null): string {
  if (!iso) return 'not run';
  const date = new Date(iso);
  if (isNaN(date.getTime())) return String(iso);
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function statusSpan(status: string): string {
  const label = status === 'pass' ? 'Pass'
    : status === 'fail' ? 'Fail'
      : status === 'pending' ? 'Pending'
        : status === 'notRun' ? 'Not run'
          : status === 'notPlanned' ? 'Not planned' : '—';
  const icon = status === 'pass' ? '✓'
    : status === 'fail' ? '✕'
      : status === 'pending' ? '◔'
        : status === 'notRun' ? '○' : '—';
  const cls = status === 'pass' ? 'status-pass'
    : status === 'fail' ? 'status-fail'
      : status === 'pending' ? 'status-pending' : 'status-notrun';
  return '<span class="' + cls + '">' + icon + ' ' + label + '</span>';
}

function marginText(status: string, marginDb: number | null): string {
  if (marginDb == null) return '—';
  if (status === 'fail') return marginDb.toFixed(1) + ' dB over';
  return '+' + marginDb.toFixed(1) + ' dB';
}

function measurementShortLabel(index: number, measurement: ComparisonMeasurement): string {
  return '<span class="num">' + pad2(index + 1) + '</span> · ' + escHtml(comparisonMeasureName(measurement));
}

function summaryHtml(summary: ComparisonSummary, projectName: string): string {
  return '<div class="compare-summary">'
    + '<strong>' + escHtml(projectName || 'Untitled project') + '</strong> · '
    + (summary.category ? escHtml(categoryLabel(summary.category)) + ' · ' : '')
    + '<strong>' + summary.measurements + '</strong> measurements'
    + ' · <strong>' + summary.traces + '</strong> ' + (summary.traces === 1 ? 'trace' : 'traces')
    + ' · <strong>' + summary.pass + '</strong> pass · <strong>' + summary.fail + '</strong> fail'
    + (summary.pending ? ' · <strong>' + summary.pending + '</strong> pending' : '')
    + (summary.notRun ? ' · <strong>' + summary.notRun + '</strong> not run' : '')
    + ' · ' + summary.rangeMin + '–' + summary.rangeMax + ' MHz'
    + '</div>';
}

function measurementTableHTML(rows: ComparisonMeasurementRow[], unit: string): string {
  let html = '<table class="measurement-table"><thead><tr>'
    + '<th></th><th>Measurement</th><th>View</th><th>Standard · range</th>'
    + '<th>Run</th><th>Status</th><th>Margin</th><th>Peak</th>'
    + '</tr></thead><tbody>';
  rows.forEach((row) => {
    const peak = row.peak
      ? row.peak.amp.toFixed(1) + ' ' + unit + ' @ ' + freqLabel(row.peak.freq)
      : '—';
    html += '<tr>'
      + '<td class="num"><span class="compare-swatch ' + comparisonColorClass(row.index) + '"></span>'
      + pad2(row.index + 1) + '</td>'
      + '<td><div class="compare-name">' + escHtml(row.eut) + ' / ' + escHtml(row.mode) + '</div>'
      + '<div class="compare-sub">' + escHtml(row.test) + '</div></td>'
      + '<td>' + escHtml(row.view) + '</td>'
      + '<td>' + escHtml(row.category) + ' · ' + escHtml(row.standard || 'Custom')
      + '<div class="compare-sub">' + row.rangeMin + '–' + row.rangeMax + ' MHz</div></td>'
      + '<td>' + escHtml(shortDate(row.runDate)) + '</td>'
      + '<td>' + statusSpan(row.status) + '</td>'
      + '<td>' + marginText(row.status, row.marginDb) + '</td>'
      + '<td>' + escapePeak(peak) + '</td>'
      + '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

// Peak text is generated locally from numbers and known labels, but a full measurement
// name can reach it in other report tables; escape it once here for consistency.
function escapePeak(text: string): string {
  return escHtml(text);
}

function windowsTableHTML(rows: ComparisonWindowPrintRow[], unit: string): string {
  let html = '<table><thead><tr><th>Measurement</th><th>Window</th>'
    + '<th>Frequency range (MHz)</th><th>Amplitude range (' + unit + ')</th></tr></thead><tbody>';
  rows.forEach((row) => {
    html += '<tr>'
      + '<td>' + measurementShortLabel(row.measurementIndex, row.measurement) + '</td>'
      + '<td>' + escHtml(row.window) + '</td>'
      + '<td>' + row.xMin + ' – ' + row.xMax + '</td>'
      + '<td>' + row.yMin + ' – ' + row.yMax + '</td>'
      + '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

function peaksTableHTML(rows: ComparisonPeakRow[], unit: string): string {
  let html = '<table><thead><tr><th>Measurement</th><th>Trace origin</th><th>Frequency (MHz)</th>'
    + '<th>Peak (' + unit + ')</th><th>Strictest limit (' + unit + ')</th><th>Overshoot (dB)</th></tr></thead><tbody>';
  rows.forEach((row) => {
    html += '<tr>'
      + '<td>' + measurementShortLabel(row.measurementIndex, row.measurement) + '</td>'
      + '<td>' + escHtml(row.trace) + '</td>'
      + '<td>' + row.freq.toFixed(4) + '</td>'
      + '<td>' + row.amp.toFixed(2) + '</td>'
      + '<td>' + (Number.isFinite(row.limitVal) ? row.limitVal.toFixed(2) : '—') + '</td>'
      + '<td><span class="status-fail">+' + row.margin.toFixed(2) + ' dB</span></td>'
      + '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

function pointsTableHTML(rows: ComparisonPointPrintRow[], unit: string): string {
  let html = '<table><thead><tr><th>Measurement</th><th>Trace origin</th><th>Frequency (MHz)</th>'
    + '<th>Amplitude (' + unit + ')</th><th>Reference target</th><th>Delta margin</th></tr></thead><tbody>';
  rows.forEach((row) => {
    const delta = row.delta == null ? '—'
      : '<span class="' + (row.delta > 0 ? 'status-fail' : 'status-pass') + '">'
        + (row.delta > 0 ? '+' : '') + row.delta.toFixed(2) + ' dB</span>';
    html += '<tr>'
      + '<td>' + measurementShortLabel(row.measurementIndex, row.measurement) + '</td>'
      + '<td>' + escHtml(row.trace) + '</td>'
      + '<td>' + (Number.isFinite(row.freq) ? row.freq.toFixed(4) : '—') + '</td>'
      + '<td>' + (Number.isFinite(row.amp) ? row.amp.toFixed(2) : '—') + '</td>'
      + '<td>' + escHtml(row.target) + '</td>'
      + '<td>' + delta + '</td>'
      + '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

function buildMeasurementRows(measurements: ComparisonMeasurement[]): ComparisonMeasurementRow[] {
  return measurements.map((m, index) => ({
    index,
    measurement: m,
    key: m.key,
    eut: m.eutName,
    mode: m.modeName,
    test: m.test.name,
    view: comparisonViewLabel(m.view),
    category: categoryLabel(m.category),
    standard: m.standard,
    rangeMin: m.rangeMin,
    rangeMax: m.rangeMax,
    runDate: m.run ? m.run.date : null,
    status: m.status.status,
    marginDb: m.status.marginDb,
    peak: m.peak,
    color: comparisonColor(index),
    graphId: m.graphId,
    traceCount: m.traces.length,
  }));
}

function buildPeakRows(measurements: ComparisonMeasurement[], peakLists: Peak[][]): ComparisonPeakRow[] {
  const rows: ComparisonPeakRow[] = [];
  measurements.forEach((m, index) => {
    (peakLists[index] || []).forEach((peak) => {
      const trace = (m.traces || []).find((candidate) => candidate.id === peak.trace);
      rows.push({
        measurementIndex: index,
        measurement: m,
        measurementLabel: comparisonMeasureName(m),
        trace: trace ? (trace.label || trace.id) : peak.trace,
        freq: peak.freq,
        amp: peak.amp,
        limitVal: peak.limitVal,
        margin: peak.margin,
      });
    });
  });
  rows.sort((a, b) => b.margin - a.margin);
  return rows;
}

function buildPointRows(rows: ComparisonPointRow[]): ComparisonPointPrintRow[] {
  return rows.map((row) => ({
    measurementIndex: row.index,
    measurement: row.measurement,
    measurementLabel: comparisonMeasureName(row.measurement),
    trace: ((row.marker as { trace?: string }).trace) || '—',
    freq: row.marker.freq,
    amp: row.marker.amp,
    target: row.target.target,
    delta: row.target.delta,
  }));
}

function buildWindowRows(rows: ComparisonWindowRow[]): ComparisonWindowPrintRow[] {
  return rows.map((row) => ({
    measurementIndex: row.index,
    measurement: row.measurement,
    measurementLabel: comparisonMeasureName(row.measurement),
    window: row.win.name || ('Window ' + (row.winIndex + 1)),
    xMin: row.win.xMin,
    xMax: row.win.xMax,
    yMin: row.win.yMin,
    yMax: row.win.yMax,
    visible: !!row.win.visible,
    enabled: !!row.win.enabled,
  }));
}

/**
 * Build everything the comparison brochure prints, from the model at click time. The range
 * is the shared fit of every visible trace and every checked limit (D1), never the screen's
 * current zoom/pan.
 */
export function buildComparisonPrintPayload(
  project: Project,
  picks: ComparisonPick[],
  options: ComparisonPayloadOptions,
): ComparisonPrintPayload {
  const measurements = orderedComparisonMeasurements(project, picks);
  const range = comparisonFitRange(measurements);
  const summary = comparisonSummary(measurements);
  const measurementsRows = buildMeasurementRows(measurements);
  const peakLists = comparisonExceedancePeaks(measurements);
  const peakRows = buildPeakRows(measurements, peakLists);
  const pointRows = buildPointRows(comparisonPointRows(measurements));
  const windowRows = buildWindowRows(comparisonWindowRows(measurements));
  const appendix = comparisonAppendixFrames(measurements);
  const hasCheckedLimits = measurements.some((m) => activeComparisonLimits(m.graph).keys.length > 0);
  const unit = comparisonUnit(measurements);
  const viewMode = comparisonViewMode(project, measurements);

  const rawTraceSeries = comparisonTraceDatasets(measurements, 4096);
  const applied = applyComparisonViewMode(measurements, rawTraceSeries, viewMode);
  const traceSeries = applied.datasets;
  const limitSeries = applied.hideLimits
    ? []
    : comparisonLimitDatasets(measurements, range.xMin, range.xMax);
  const effectiveRange = applied.deltaYRange
    ? { xMin: range.xMin, xMax: range.xMax, yMin: applied.deltaYRange.yMin, yMax: applied.deltaYRange.yMax }
    : range;
  const effectiveAppendix = applied.hideWindowAnnotations ? [] : appendix;

  return {
    title: 'Measurement Comparison',
    projectName: project.name || 'Untitled project',
    generatedAt: options.generatedAt || new Date().toLocaleDateString(),
    summary,
    measurements: measurementsRows,
    series: { traces: traceSeries, limits: limitSeries },
    windows: { rows: windowRows, appendix: effectiveAppendix },
    // The figure's layers mirror the on-screen layer menu; the tables are gated separately
    // by the sidebar include checkboxes, so both lists stay complete here.
    peaks: peakRows,
    points: pointRows,
    range: effectiveRange,
    viewMode,
    referencePoints: applied.referencePoints,
    hasCheckedLimits,
    unit,
    tablesHtml: {
      measurements: measurementTableHTML(measurementsRows, unit),
      windows: windowsTableHTML(windowRows, unit),
      peaks: peaksTableHTML(peakRows, unit),
      points: pointsTableHTML(pointRows, unit),
    },
  };
}

function comparisonAnnotations(
  measurements: ComparisonMeasurement[],
  options: ComparisonPayloadOptions,
  viewMode?: GraphViewMode | null,
): Record<string, Record<string, unknown>> {
  if (viewMode && viewMode.mode === 'delta') return {};
  return options.layers.windows ? comparisonWindowAnnotations(measurements) : {};
}

function overlayDatasets(
  measurements: ComparisonMeasurement[],
  peakRows: ComparisonPeakRow[],
  pointRows: ComparisonPointPrintRow[],
  options: ComparisonPayloadOptions,
  viewMode?: GraphViewMode | null,
  referencePoints?: Point[] | null,
): unknown[] {
  const extra: unknown[] = [];
  const delta = !!(viewMode && viewMode.mode === 'delta');
  const transform = (points: Point[]): Point[] => {
    if (!delta || !referencePoints) return points;
    return applyDeltaToPoints(points, referencePoints);
  };
  if (options.layers.peaks) {
    measurements.forEach((m, index) => {
      const rows = peakRows.filter((row) => row.measurementIndex === index);
      if (!rows.length) return;
      const data = transform(rows.map((row) => ({ x: row.freq, y: row.amp })));
      if (!data.length) return;
      extra.push({
        label: 'Auto peak · ' + comparisonMeasureName(m),
        data,
        type: 'scatter',
        showLine: false,
        pointStyle: 'triangle',
        pointRadius: 7,
        pointHoverRadius: 9,
        backgroundColor: 'rgba(239, 68, 68, 0.25)',
        pointBackgroundColor: 'rgba(239, 68, 68, 0.25)',
        pointBorderColor: '#ef4444',
        pointBorderWidth: 1.5,
        borderColor: '#ef4444',
        tension: 0,
        reportOverlay: true,
        order: -11,
      });
    });
  }
  if (options.layers.points) {
    measurements.forEach((m, index) => {
      const rows = pointRows.filter((row) => row.measurementIndex === index);
      if (!rows.length) return;
      const color = comparisonColor(index);
      const data = transform(rows.map((row) => ({ x: row.freq, y: row.amp })));
      if (!data.length) return;
      extra.push({
        label: 'User point · ' + comparisonMeasureName(m),
        data,
        type: 'scatter',
        showLine: false,
        pointStyle: 'circle',
        pointRadius: 7,
        pointHoverRadius: 9,
        backgroundColor: 'rgba(0, 0, 0, 0)',
        pointBackgroundColor: 'rgba(0, 0, 0, 0)',
        pointBorderColor: color,
        pointBorderWidth: 2,
        borderColor: color,
        tension: 0,
        reportOverlay: true,
        order: -10,
      });
    });
  }
  return extra;
}

function figureCaption(options: ComparisonPayloadOptions): string {
  const layers: string[] = ['solid = measurement', 'dashed = checked limit'];
  if (options.layers.windows) layers.push('box = visible window');
  if (options.layers.peaks) layers.push('▲ = exceedance');
  if (options.layers.points) layers.push('● = user point');
  return 'Fitted to all compared traces and checked limits · ' + layers.join(' · ');
}

function comparisonFigureCharts(
  measurements: ComparisonMeasurement[],
  payload: ComparisonPrintPayload,
  options: ComparisonPayloadOptions,
  unit: string,
): ReportChartSpec {
  const datasets = ([] as unknown[])
    .concat(payload.series.traces)
    .concat(payload.series.limits)
    .concat(overlayDatasets(
      measurements,
      payload.peaks,
      payload.points,
      options,
      payload.viewMode,
      payload.referencePoints,
    ));
  return {
    canvasId: nextCanvasId('overview'),
    datasets,
    options: comparisonChartOptions(
      payload.range,
      comparisonAnnotations(measurements, options, payload.viewMode),
      viewModeTooltipUnit(payload.viewMode, unit),
      viewModeAxisTitle(payload.viewMode, unit),
    ),
  };
}

function overviewPage(
  measurements: ComparisonMeasurement[],
  payload: ComparisonPrintPayload,
  options: ComparisonPayloadOptions,
  heading: string,
  unit: string,
): ReportPageSpec {
  const chart = comparisonFigureCharts(measurements, payload, options, unit);
  return {
    heading,
    bodyHtml: '<h3 class="figure-title">' + COMPARISON_FIGURE_TITLE + '</h3>'
      + '<p class="figure-caption">' + escHtml(figureCaption(options)) + '</p>'
      + '<div class="charts-flex"><div class="chart-block overview">'
      + '<canvas id="' + chart.canvasId + '"></canvas></div></div>',
    charts: [chart],
  };
}

function tablePages(
  heading: string,
  note: string,
  tableHtml: string,
  rowCount: number,
): ReportPageSpec[] {
  const pages: ReportPageSpec[] = [];
  if (!rowCount) return pages;
  const rowSize = ROWS_PER_PAGE;
  const printed = Math.min(rowCount, MAX_TABLE_ROWS);
  const noteText = printed < rowCount ? note + ' · showing ' + printed + ' of ' + rowCount : note;
  const count = Math.max(1, Math.ceil(printed / rowSize));
  for (let index = 0; index < count; index++) {
    // The tables are built from the same slices the count came from; continuation pages
    // repeat the header by rendering a slice through the builder's own header.
    pages.push({
      heading: heading + (index ? ' (cont.)' : ''),
      bodyHtml: '<div class="data-tables fill">'
        + '<div class="table-note">' + escHtml(noteText) + '</div>'
        + tableSliceHTML(tableHtml, index, rowSize, printed)
        + '</div>',
      charts: [],
    });
  }
  return pages;
}

// The table builders return one complete table. For a continuation, split its rows by
// rebuilding from the slices — the builders are the only place that knows the columns.
function tableSliceHTML(
  full: string,
  pageIndex: number,
  rowSize: number,
  rowCount: number,
): string {
  if (pageIndex === 0) {
    // First page: show only this page's rows plus a "cont." marker when the table continues.
    if (rowCount <= rowSize) return full;
    return sliceTableRows(full, 0, rowSize) + '<p class="table-note">continues on the next page</p>';
  }
  const start = pageIndex * rowSize;
  const end = Math.min(rowCount, start + rowSize);
  if (start >= rowCount) return '';
  return sliceTableRows(full, start, end);
}

/** Take <table>…</table> and keep only the <tr> rows in [start,end), with the header. */
function sliceTableRows(tableHtml: string, start: number, end: number): string {
  const headerMatch = /<thead>[\s\S]*?<\/thead>/.exec(tableHtml);
  const header = headerMatch ? headerMatch[0] : '';
  const rows = Array.from(tableHtml.matchAll(/<tr>[\s\S]*?<\/tr>/g))
    .map((match) => match[0])
    .filter((row) => row.indexOf('<th') === -1);
  return '<table>' + header + '<tbody>' + rows.slice(start, end).join('') + '</tbody></table>';
}

/**
 * The comparison report, and — for Print All / Print Selected while Compare is open — the
 * package with one ordinary report section per compared view, in tray order (D2). Per-view
 * sections suppress their own zoom-window pages because the grouped appendix already prints
 * each unique enabled frame once (D2a).
 */
export function buildComparisonReportSpec(
  project: Project,
  picks: ComparisonPick[],
  options: ComparisonReportOptions,
): ReportDocumentSpec {
  const measurements = orderedComparisonMeasurements(project, picks);
  const payload = buildComparisonPrintPayload(project, picks, options);
  const pages: ReportPageSpec[] = [];

  // ---- Section 1: summary, measurement table, fitted overlay ----
  const tableChunks = chunk(payload.measurements, MEASUREMENT_ROWS_PER_PAGE);
  const figureChart = comparisonFigureCharts(measurements, payload, options, payload.unit);
  const firstPageBody = summaryHtml(payload.summary, payload.projectName)
    + (tableChunks[0] ? measurementTableHTML(tableChunks[0], payload.unit) : '');
  if (tableChunks.length <= 1) {
    pages.push({
      heading: 'Measurement Comparison',
      bodyHtml: firstPageBody
        + '<h3 class="figure-title spaced">' + COMPARISON_FIGURE_TITLE + '</h3>'
        + '<p class="figure-caption">' + escHtml(figureCaption(options)) + '</p>'
        + '<div class="charts-flex"><div class="chart-block overview">'
        + '<canvas id="' + figureChart.canvasId + '"></canvas></div></div>',
      charts: [figureChart],
    });
  } else {
    pages.push({
      heading: 'Measurement Comparison',
      bodyHtml: firstPageBody,
      charts: [],
    });
    tableChunks.slice(1).forEach((rows) => {
      pages.push({
        heading: 'Measurement Comparison — measurements (cont.)',
        bodyHtml: measurementTableHTML(rows, payload.unit),
        charts: [],
      });
    });
    pages.push(overviewPage(measurements, payload, options, 'Measurement Comparison — overlay', payload.unit));
  }

  // ---- Section 2: aggregate tables ----
  const tablePagesList: ReportPageSpec[] = [];
  tablePagesList.push.apply(tablePagesList, tablePages(
    'Comparison Tables — Report Zoom Windows',
    payload.windows.rows.length === 1 ? '1 window' : payload.windows.rows.length + ' windows',
    payload.tablesHtml.windows,
    payload.windows.rows.length,
  ));
  if (options.includePeaks && payload.peaks.length) {
    tablePagesList.push.apply(tablePagesList, tablePages(
      'Comparison Tables — Limit Exceedance Peaks',
      payload.peaks.length + (payload.peaks.length === 1 ? ' peak · worst first' : ' peaks · worst first'),
      payload.tablesHtml.peaks,
      payload.peaks.length,
    ));
  }
  if (options.includeMarkers && payload.points.length) {
    tablePagesList.push.apply(tablePagesList, tablePages(
      'Comparison Tables — User Selected Points',
      payload.points.length + (payload.points.length === 1 ? ' point' : ' points'),
      payload.tablesHtml.points,
      payload.points.length,
    ));
  }
  if (tablePagesList.length === 0) {
    tablePagesList.push({
      heading: 'Comparison Tables',
      bodyHtml: '<div class="data-tables"><p class="compare-caption">'
        + 'No windows, exceedances or user points on the selected measurements.'
        + (payload.hasCheckedLimits ? '' : ' No checked limit lines are active, so no exceedance peaks can be detected.')
        + '</p></div>',
      charts: [],
    });
  }
  pages.push.apply(pages, tablePagesList);

  // ---- Appendix: one figure per unique enabled frame (D3) ----
  payload.windows.appendix.forEach((frame, index) => {
    const chart = appendixChart(measurements, payload, frame, options);
    pages.push({
      heading: 'Appendix — ' + (frame.name || ('Zoom frame ' + (index + 1))),
      bodyHtml: '<p class="appendix-caption"><strong>' + escHtml(frame.name || ('Zoom frame ' + (index + 1)))
        + '</strong> · ' + frame.xMin + '–' + frame.xMax + ' MHz / ' + frame.yMin + '–' + frame.yMax + ' ' + payload.unit + ' · held by '
        + escHtml(frame.holderIndexes.map((holder) => pad2(holder + 1)).join(', '))
        + '</p><div class="charts-flex"><div class="chart-block overview">'
        + '<canvas id="' + chart.canvasId + '"></canvas></div></div>',
      charts: [chart],
    });
  });

  const sections: ReportSectionSpec[] = [{
    key: 'comparison',
    label: 'Measurement Comparison',
    pages,
  }];

  // ---- Sections 2..N: one ordinary report per compared view (D2) ----
  if (options.includeIndividual) {
    let figureNumber = 2;
    measurements.forEach((m, index) => {
      if (!m.graphId || !m.graph || m.traces.length === 0) return;
      const label = 'View ' + (index + 1) + ' of ' + measurements.length + ' — ' + comparisonMeasureName(m);
      const section = buildGraphSection(project, m.graphId, {
        includePeaks: options.includePeaks,
        includeMarkers: options.includeMarkers,
        showManualMarkers: options.showManualMarkers,
        includeZoomWindows: false,
        heading: label,
        sectionLabel: label,
        sectionKey: 'graph:' + m.graphId,
        figureNumber,
      });
      if (section) {
        sections.push(section);
        figureNumber += 1;
      }
    });
  }

  return {
    title: 'EMC Compliance Evaluation Report',
    generatedAt: options.generatedAt,
    footerRight: 'EMC Compliance Evaluation Report',
    sections,
    autoPrint: options.autoPrint,
  };
}

function appendixChart(
  measurements: ComparisonMeasurement[],
  payload: ComparisonPrintPayload,
  frame: ComparisonAppendixFrame,
  options: ComparisonPayloadOptions,
): ReportChartSpec {
  const range = { xMin: frame.xMin, xMax: frame.xMax, yMin: frame.yMin, yMax: frame.yMax };
  const traceSeries = comparisonTraceDatasets(measurements, 4096, range);
  const modeForFrame = payload.viewMode;
  const applied = applyComparisonViewMode(measurements, traceSeries, modeForFrame);
  const datasets = ([] as unknown[])
    .concat(applied.datasets)
    .concat(applied.hideLimits ? [] : comparisonLimitDatasets(measurements, range.xMin, range.xMax))
    .concat(overlayDatasets(
      measurements,
      payload.peaks,
      payload.points,
      options,
      payload.viewMode,
      applied.referencePoints,
    ));
  const annotations = {
    appendix_frame: {
      type: 'box',
      xMin: frame.xMin,
      xMax: frame.xMax,
      yMin: frame.yMin,
      yMax: frame.yMax,
      backgroundColor: 'rgba(15, 23, 42, 0.03)',
      borderColor: '#0f172a',
      borderWidth: 1.5,
      borderDash: [4, 4],
      label: {
        display: true,
        content: frame.name,
        position: 'start',
        color: '#0f172a',
        backgroundColor: 'rgba(255, 255, 255, 0.85)',
        font: { size: 9, weight: 'bold' },
        padding: 3,
      },
    },
  };
  return {
    canvasId: nextCanvasId('appendix'),
    datasets,
    options: comparisonChartOptions(
      range,
      annotations,
      viewModeTooltipUnit(payload.viewMode, payload.unit),
      viewModeAxisTitle(payload.viewMode, payload.unit),
    ),
  };
}


