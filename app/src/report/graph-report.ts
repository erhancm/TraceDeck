// The ordinary per-view report, expressed as a report spec. This is the page builder the
// comparison package reuses for its "one section per compared view" half (decision D2), so a
// standalone view report and a section inside a package are the same document code.

import type { Graph, Project } from '../types/project';
import type { Peak, AxisRange } from '../types/chart';
import { escHtml } from '../core/format';
import { calculatePeaksForPrint } from '../core/peaks';
import { graphUnit, scopeForGraph } from '../state/organizer';
import { printGraphView } from '../state/organizer-print';
import {
  buildGraphMetaTableHTML,
  buildGraphPrintPayload,
  buildMarkersTableHTML,
  buildPeaksTableHTML,
  type MetaTableGraph,
  type PrintPayload,
  type PrintableGraph,
} from './payload';
import { graphChartOptions } from './chart-options';
import { MAX_TABLE_ROWS, ROWS_PER_PAGE, chunk, createCanvasIdFactory } from './paging';
import type { ReportChartSpec, ReportDocumentSpec, ReportPageSpec, ReportSectionSpec } from './spec';
import { viewModeAxisTitle, viewModeTooltipUnit } from '../chart/view-mode';

const nextCanvasId = createCanvasIdFactory('report');

type GraphPrintPayload = PrintPayload & { peaks: Peak[] };

export interface GraphSectionOptions {
  includePeaks: boolean;
  includeMarkers: boolean;
  showManualMarkers: boolean;
  /** Standalone reports keep their zoom-window pages; the comparison package suppresses them. */
  includeZoomWindows?: boolean;
  /** Page header override, used by the package's "View k of N — …" sections. */
  heading?: string;
  figureNumber?: number;
  sectionKey?: string;
  sectionLabel?: string;
}

export interface GraphReportOptions extends Omit<GraphSectionOptions, 'heading' | 'figureNumber'> {
  generatedAt: string;
  autoPrint?: boolean;
}

function buildDatasets(payload: GraphPrintPayload): unknown[] {
  const datasets: unknown[] = [];
  const delta = payload.viewMode && payload.viewMode.mode === 'delta';
  // Limit lines (dashed). A delta figure has no absolute amplitude axis to draw them on.
  if (!delta) {
    payload.limits.forEach((limit) => {
      if (limit.checked && limit.data && limit.data.length > 0) {
        datasets.push({
          label: limit.label,
          data: limit.data,
          borderColor: limit.borderColor,
          borderDash: [5, 5],
          borderWidth: 1.5,
          pointRadius: 0,
          fill: false,
        });
      }
    });
  }
  // Trace lines (already transformed/styled by the view mode in the payload)
  payload.traces.forEach((trace) => {
    if (trace.data && trace.data.length > 0) {
      datasets.push({
        label: trace.label,
        data: trace.data,
        borderColor: trace.borderColor,
        borderWidth: trace.borderWidth === undefined ? 1 : trace.borderWidth,
        ...(trace.borderDash ? { borderDash: trace.borderDash } : {}),
        ...(trace.backgroundColor ? { backgroundColor: trace.backgroundColor } : {}),
        pointRadius: 0,
        fill: trace.fill === undefined ? false : trace.fill,
        tension: trace.tension === undefined ? 0.02 : trace.tension,
        ...(trace.legendHidden ? { legendHidden: true } : {}),
        ...(trace.segment ? { segment: trace.segment } : {}),
      });
    }
  });
  // Markers
  if (payload.markers && payload.markers.length > 0) {
    datasets.push({
      label: 'Flags',
      data: payload.markers,
      type: 'scatter',
      showLine: false,
      pointStyle: 'rectRot',
      pointRadius: 7,
      backgroundColor: 'rgba(0,0,0,0)',
      pointBackgroundColor: 'rgba(0,0,0,0)',
      pointBorderColor: '#dc2626',
      pointBorderWidth: 2,
      borderColor: '#dc2626',
    });
  }
  return datasets;
}

function chartFor(
  payload: GraphPrintPayload,
  range: AxisRange,
  compact: boolean,
  prefix: string,
  unit: string,
): ReportChartSpec {
  return {
    canvasId: nextCanvasId(prefix),
    datasets: buildDatasets(payload),
    options: graphChartOptions(
      range,
      compact,
      viewModeTooltipUnit(payload.viewMode, unit),
      viewModeAxisTitle(payload.viewMode, unit),
    ),
  };
}

function zoomCell(payload: GraphPrintPayload, win: { name: string; xMin: number; xMax: number; yMin: number; yMax: number }, prefix: string, unit: string): {
  html: string;
  chart: ReportChartSpec;
} {
  const chart = chartFor(payload, { xMin: win.xMin, xMax: win.xMax, yMin: win.yMin, yMax: win.yMax }, true, prefix, unit);
  const html = `<div class="zoom-cell">
    <p class="zoom-caption"><strong>${win.name}</strong> &nbsp; [${escHtml(win.xMin)}–${escHtml(win.xMax)} MHz | ${escHtml(win.yMin)}–${escHtml(win.yMax)} ${escHtml(unit)}]</p>
    <div class="chart-block"><canvas id="${chart.canvasId}"></canvas></div>
  </div>`;
  return { html, chart };
}

function tableHeading(title: string, count: number): string {
  const n = count === 1 ? '1 row' : count + ' rows';
  return `<h3 class="chart-title">${escHtml(title)}</h3><div class="table-note">${n}</div>`;
}

/**
 * Data-table pages. The usual report has one page; long lists continue onto further pages
 * with the column header repeated rather than being clipped by the page's fixed height.
 */
function buildDataPages(
  graphName: string,
  peaks: Peak[],
  markers: Array<{ freq: number; amp: number }>,
  includePeaks: boolean,
  includeMarkers: boolean,
  unit: string,
): ReportPageSpec[] {
  const peakTotal = (includePeaks ? peaks : []).length;
  const markerTotal = (includeMarkers ? markers : []).length;
  if (peakTotal + markerTotal === 0) return [];
  // Never clip silently, and never print hundreds of pages of one sample per row either:
  // the report says how many of how many it printed, worst first.
  const peakRows = (includePeaks ? peaks : [])
    .slice()
    .sort((a, b) => b.margin - a.margin)
    .slice(0, MAX_TABLE_ROWS);
  const markerRows = (includeMarkers ? markers : []).slice(0, MAX_TABLE_ROWS);
  const peakNote = peakTotal > peakRows.length
    ? 'worst ' + peakRows.length + ' of ' + peakTotal + ' · worst first'
    : peakRows.length + (peakRows.length === 1 ? ' row · worst first' : ' rows · worst first');
  const markerNote = markerTotal > markerRows.length
    ? 'first ' + markerRows.length + ' of ' + markerTotal
    : markerRows.length + (markerRows.length === 1 ? ' row' : ' rows');

  if (peakRows.length + markerRows.length <= ROWS_PER_PAGE) {
    let body = '<div class="data-tables fill">';
    if (peakRows.length) body += tableHeading('Exceedance Peaks', peakRows.length) + buildPeaksTableHTML(peakRows.slice(), unit);
    if (markerRows.length) body += tableHeading('User Markers', markerRows.length) + buildMarkersTableHTML(markerRows as never, unit);
    body += '</div>';
    return [{
      heading: 'Data Tables: ' + graphName,
      bodyHtml: body,
      charts: [],
    }];
  }

  const pages: ReportPageSpec[] = [];
  chunk(peakRows, ROWS_PER_PAGE).forEach((rows, index) => {
    const heading = 'Data Tables: ' + graphName + ' — Exceedance Peaks'
      + (index ? ' (cont.)' : '');
    pages.push({
      heading,
      bodyHtml: '<div class="data-tables fill">'
        + tableHeading('Exceedance Peaks', peakTotal)
        + '<div class="table-note">' + escHtml(peakNote) + '</div>'
        + buildPeaksTableHTML(rows, unit)
        + '</div>',
      charts: [],
    });
  });
  chunk(markerRows, ROWS_PER_PAGE).forEach((rows, index) => {
    const heading = 'Data Tables: ' + graphName + ' — User Markers'
      + (index ? ' (cont.)' : '');
    pages.push({
      heading,
      bodyHtml: '<div class="data-tables fill">'
        + tableHeading('User Markers', markerTotal)
        + '<div class="table-note">' + escHtml(markerNote) + '</div>'
        + buildMarkersTableHTML(rows as never, unit)
        + '</div>',
      charts: [],
    });
  });
  return pages;
}

/** Build one graph's report section (overview, zoom pages, data pages). */
export function buildGraphSection(
  project: Project,
  graphId: string,
  options: GraphSectionOptions,
): ReportSectionSpec | null {
  const source = project.graphs[graphId];
  if (!source) return null;

  const scope = scopeForGraph(project, source);
  const unit = graphUnit(project, source);
  const graph = printGraphView(project, source);
  const viewport = graph.defaultViewport || project.defaultViewport;
  const payload = buildGraphPrintPayload(
    graph as unknown as PrintableGraph,
    viewport,
    options.showManualMarkers,
  ) as GraphPrintPayload;

  const limitCheckState: Record<string, boolean> = {};
  payload.limits.forEach((limit) => { limitCheckState[limit.key] = limit.checked; });
  const peaks: Peak[] = [];
  (graph.traces || []).filter((trace) => !trace.hidden).forEach((trace) => {
    if (!trace.freqs || !trace.amps) return;
    calculatePeaksForPrint(trace, (graph.limits || {}) as never, limitCheckState)
      .forEach((peak) => peaks.push({ ...peak, trace: trace.id }));
  });
  payload.peaks = peaks;

  const isFieldShared = scope.test
    ? () => false
    : (key: string) => (project.sharedFieldKeys || []).indexOf(key) !== -1;
  const sharedDoc = scope.test ? {} : (project.sharedDoc || {});
  payload.metaHtml = buildGraphMetaTableHTML(graph as unknown as MetaTableGraph, isFieldShared, sharedDoc);

  const graphName = pathName(graph, graphId);
  const figureNumber = options.figureNumber || 1;
  const includeZoom = options.includeZoomWindows !== false;
  const zooms = includeZoom ? (payload.zoomWindows || []) : [];
  const firstZooms = zooms.slice(0, 2);

  const pages: ReportPageSpec[] = [];

  // ---- Sheet 1: metadata + overview (+ up to 2 zoom windows) ----
  const overviewChart = chartFor(payload, payload.range, false, 'overview', unit);
  const overviewCanvas = overviewChart.canvasId;
  const zoomCells = firstZooms.map((win) => zoomCell(payload, win, 'zoom', unit));
  const zoomGridHtml = zoomCells.length
    ? `<div class="zoom-grid${zoomCells.length === 1 ? ' single' : ''}">${zoomCells.map((cell) => cell.html).join('')}</div>`
    : '';
  const overviewClass = 'chart-block overview' + (zoomCells.length ? ' has-zoom-grid' : '');
  pages.push({
    heading: options.heading || graphName,
    bodyHtml: (payload.metaHtml || '')
      + '<div class="charts-flex">'
      + `<h3 class="chart-title stick">Figure ${figureNumber}.0: Spectral Sweep Overview</h3>`
      + `<div class="${overviewClass}"><canvas id="${overviewCanvas}"></canvas></div>`
      + zoomGridHtml
      + '</div>',
    charts: [overviewChart, ...zoomCells.map((cell) => cell.chart)],
  });

  // ---- Continuation sheets for remaining zoom windows ----
  const rest = zooms.slice(2);
  for (let p = 0; p < rest.length; p += 4) {
    const panel = rest.slice(p, p + 4);
    const cells = panel.map((win) => zoomCell(payload, win, 'zoom', unit));
    pages.push({
      heading: graphName + ' — Zoom Windows (cont.)',
      bodyHtml: '<div class="charts-flex">'
        + `<div class="zoom-grid${cells.length === 1 ? ' single' : ''}">${cells.map((cell) => cell.html).join('')}</div>`
        + '</div>',
      charts: cells.map((cell) => cell.chart),
    });
  }

  // ---- Data tables ----
  pages.push.apply(pages, buildDataPages(
    graphName,
    peaks,
    (graph.markers || []).map((marker) => ({ freq: marker.freq, amp: marker.amp })),
    options.includePeaks,
    options.includeMarkers,
    unit,
  ));

  return {
    key: options.sectionKey || 'graph:' + graphId,
    label: options.sectionLabel || graphName,
    pages,
  };
}

/** The name a graph's page header shows, without resolving organizer metadata. */
function pathName(graph: Graph, graphId: string): string {
  return graph.name || graphId || 'View';
}

/** Build the ordinary "Print Current / All / Selected" report from graph ids. */
export function buildGraphReportSpec(
  project: Project,
  graphIds: string[],
  options: GraphReportOptions,
): ReportDocumentSpec {
  const sections: ReportSectionSpec[] = [];
  (graphIds || []).forEach((id, index) => {
    const section = buildGraphSection(project, id, {
      includePeaks: options.includePeaks,
      includeMarkers: options.includeMarkers,
      showManualMarkers: options.showManualMarkers,
      includeZoomWindows: options.includeZoomWindows,
      figureNumber: index + 1,
    });
    if (section) sections.push(section);
  });

  if (sections.length === 0) {
    sections.push({
      key: 'empty',
      label: 'Report',
      pages: [{
        heading: 'No views selected',
        bodyHtml: '<p class="compare-caption">There are no views to print. Import a trace or select a view and try again.</p>',
        charts: [],
      }],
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
