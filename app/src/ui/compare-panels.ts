// Comparison management panels: the Report Zoom Windows, Automated Limit Exceedance
// Peaks and User Selected Points tables shown below the Compare overlay. Pure HTML
// builders — the caller passes the ordered measurements and peak lists, and whether
// the comparison chart is on screen; no DOM or app globals.

import { escHtml } from '../core/format';
import {
  activeComparisonLimits,
  comparisonColorClass,
  comparisonPointRows,
  comparisonViewLabel,
  comparisonWindowRows,
  type ComparisonMeasurement,
} from '../compare/model';
import type { Peak } from '../types/chart';

export interface ComparePanelsContext {
  /** True when the comparison chart is on screen, enabling capture/focus controls. */
  chartOn: boolean;
}

function plural(n: number, one: string, many?: string): string {
  return n + ' ' + (n === 1 ? one : (many || one + 's'));
}

/** The measurement cell: colour swatch, EUT/mode name and the test/view sub-line. */
export function compareMeasureCellHtml(m: ComparisonMeasurement, index: number): string {
  const who = [m.eutName, m.modeName].filter(Boolean).join(' / ');
  return '<span class="tg-compare-swatch ' + comparisonColorClass(index) + '" aria-hidden="true"></span>'
    + '<span class="tg-compare-name">' + escHtml(who) + '</span>'
    + '<div class="tg-compare-sub">' + escHtml(m.test.name) + ' · ' + comparisonViewLabel(m.view) + '</div>';
}

/** Short spoken identity of a measurement for a control inside its row. */
function compareMeasureName(m: ComparisonMeasurement): string {
  const who = [m.eutName, m.modeName].filter(Boolean).join(' / ');
  return who ? who + ' — ' + m.test.name : m.test.name;
}

/** The per-measurement Report Zoom Windows table with its Box/Print/Focus controls. */
export function compareWindowsPanelHtml(
  measurements: ComparisonMeasurement[],
  unit: string,
  context: ComparePanelsContext,
): string {
  const rows = comparisonWindowRows(measurements).map((row) => ({
    m: row.measurement, index: row.index, win: row.win, winIndex: row.winIndex,
  }));
  let html = '<section class="tg-compare-panel" aria-labelledby="tg-compare-windows-title">'
    + '<div class="tg-compare-panel-head"><h4 id="tg-compare-windows-title">Report Zoom Windows</h4>'
    + '<button class="tg-link tg-compare-capture" type="button" id="tg-compare-capture"'
    + (context.chartOn ? '' : ' disabled')
    + ' title="Save the frame on screen as a zoom window on every compared view"'
    + ' aria-label="Capture current view as a zoom window on every compared view">📸 Capture current view</button>'
    + '<span class="tg-compare-panel-note">' + escHtml(plural(rows.length, 'window')) + '</span></div>'
    + '<div class="tg-compare-panel-wrap"><table class="tg-compare-table" id="tg-compare-windows-table" aria-label="Report zoom windows"><thead><tr>'
    + '<th scope="col">Measurement</th><th scope="col">Window</th><th scope="col">Freq range (MHz)</th><th scope="col">Amp range (' + unit + ')</th>'
    + '<th scope="col" class="tg-cell-center">Box</th><th scope="col" class="tg-cell-center">Print</th><th scope="col">Action</th>'
    + '</tr></thead><tbody>';
  if (!rows.length) {
    html += '<tr class="tg-compare-empty-row"><td colspan="7">No zoom windows captured on the selected views.</td></tr>';
  } else {
    rows.forEach((row) => {
      const key = row.index + ':' + row.winIndex;
      const winName = row.win.name || ('Window ' + (row.winIndex + 1));
      const measureName = compareMeasureName(row.m);
      html += '<tr>'
        + '<th scope="row">' + compareMeasureCellHtml(row.m, row.index) + '</th>'
        + '<td>' + escHtml(winName) + '</td>'
        + '<td>' + escHtml(String(row.win.xMin)) + ' – ' + escHtml(String(row.win.xMax)) + '</td>'
        + '<td>' + escHtml(String(row.win.yMin)) + ' – ' + escHtml(String(row.win.yMax)) + '</td>'
        + '<td class="tg-compare-window-box"><input type="checkbox" data-compare-window-visible="' + key + '"'
        + (row.win.visible ? ' checked' : '') + ' aria-label="' + escHtml('Box for ' + winName + ' on ' + measureName) + '"></td>'
        + '<td class="tg-compare-window-box"><input type="checkbox" data-compare-window-print="' + key + '"'
        + (row.win.enabled ? ' checked' : '') + ' aria-label="' + escHtml('Print ' + winName + ' for ' + measureName) + '"></td>'
        + '<td><button class="tg-link tg-compare-panel-action" type="button" data-compare-window-focus="' + key + '"'
        + (context.chartOn ? '' : ' disabled')
        + ' aria-label="' + escHtml('Focus view on ' + winName + ' for ' + measureName) + '">Focus view</button></td>'
        + '</tr>';
    });
  }
  return html + '</tbody></table></div></section>';
}

/** The Automated Limit Exceedance Peaks table, worst overshoot first (max 150 rows). */
export function comparePeaksPanelHtml(
  measurements: ComparisonMeasurement[],
  peakLists: Peak[][],
  unit: string,
): string {
  const rows: Array<{
    m: ComparisonMeasurement; index: number; peak: Peak; traceLabel: string;
  }> = [];
  let anyLimits = false;
  measurements.forEach((m, index) => {
    if (activeComparisonLimits(m.graph).keys.length) anyLimits = true;
    (peakLists[index] || []).forEach((peak) => {
      const trace = (m.traces || []).find((t) => t.id === peak.trace);
      rows.push({
        m, index, peak,
        traceLabel: trace ? (trace.label || trace.id) : peak.trace,
      });
    });
  });
  rows.sort((a, b) => b.peak.margin - a.peak.margin);
  const shown = rows.slice(0, 150);
  const note = rows.length > shown.length
    ? plural(rows.length, 'peak') + ' · worst ' + shown.length + ' shown'
    : plural(rows.length, 'peak') + ' · worst first';
  let html = '<section class="tg-compare-panel" aria-labelledby="tg-compare-peaks-title">'
    + '<div class="tg-compare-panel-head"><h4 id="tg-compare-peaks-title">Automated Limit Exceedance Peaks</h4>'
    + '<span class="tg-compare-panel-note">' + escHtml(note) + '</span></div>'
    + '<div class="tg-compare-panel-wrap"><table class="tg-compare-table" id="tg-compare-peaks-table" aria-label="Automated limit exceedance peaks"><thead><tr>'
    + '<th scope="col">Measurement</th><th scope="col">Trace origin</th><th scope="col">Frequency (MHz)</th><th scope="col">Peak (' + unit + ')</th>'
    + '<th scope="col">Strictest limit (' + unit + ')</th><th scope="col">Overshoot (dB)</th>'
    + '</tr></thead><tbody>';
  if (!rows.length) {
    html += '<tr class="tg-compare-empty-row"><td colspan="6">'
      + (anyLimits
        ? 'No sample exceeds the checked limits on the selected views.'
        : 'No checked limit lines on the selected views, so there is nothing to exceed.')
      + '</td></tr>';
  } else {
    shown.forEach((row) => {
      const peak = row.peak;
      html += '<tr>'
        + '<th scope="row">' + compareMeasureCellHtml(row.m, row.index) + '</th>'
        + '<td>' + escHtml(row.traceLabel) + '</td>'
        + '<td>' + peak.freq.toFixed(4) + '</td>'
        + '<td>' + peak.amp.toFixed(2) + '</td>'
        + '<td>' + (Number.isFinite(peak.limitVal) ? peak.limitVal.toFixed(2) : '—') + '</td>'
        + '<td><span class="tg-overshoot">+' + peak.margin.toFixed(2) + ' dB</span></td>'
        + '</tr>';
    });
  }
  return html + '</tbody></table></div></section>';
}

/** The User Selected Points table with each point's target and delta margin. */
export function comparePointsPanelHtml(
  measurements: ComparisonMeasurement[],
  unit: string,
): string {
  const rows = comparisonPointRows(measurements).map((row) => ({
    m: row.measurement, index: row.index, marker: row.marker,
    markerIndex: row.markerIndex, target: row.target,
  }));
  let html = '<section class="tg-compare-panel" aria-labelledby="tg-compare-points-title">'
    + '<div class="tg-compare-panel-head"><h4 id="tg-compare-points-title">User Selected Points</h4>'
    + '<span class="tg-compare-panel-note">' + escHtml(plural(rows.length, 'point')) + '</span></div>'
    + '<div class="tg-compare-panel-wrap"><table class="tg-compare-table" id="tg-compare-points-table" aria-label="User selected points"><thead><tr>'
    + '<th scope="col">Measurement</th><th scope="col">Trace origin</th><th scope="col">Frequency (MHz)</th><th scope="col">Amplitude (' + unit + ')</th>'
    + '<th scope="col">Reference target</th><th scope="col">Delta margin</th><th scope="col" class="tg-cell-center">Action</th>'
    + '</tr></thead><tbody>';
  if (!rows.length) {
    html += '<tr class="tg-compare-empty-row"><td colspan="7">No user selected points on the selected views.</td></tr>';
  } else {
    rows.forEach((row) => {
      const marker = row.marker;
      const delta = row.target.delta;
      const deltaHtml = delta == null ? '—'
        : '<span class="tg-delta ' + (delta > 0 ? 'fail' : 'pass') + '">'
          + (delta > 0 ? '+' : '') + delta.toFixed(2) + ' dB</span>';
      const pointName = Number.isFinite(marker.freq)
        ? 'point at ' + marker.freq.toFixed(4) + ' MHz on ' + compareMeasureName(row.m)
        : 'point on ' + compareMeasureName(row.m);
      html += '<tr>'
        + '<th scope="row">' + compareMeasureCellHtml(row.m, row.index) + '</th>'
        + '<td>' + escHtml(marker.trace || '—') + '</td>'
        + '<td>' + (Number.isFinite(marker.freq) ? marker.freq.toFixed(4) : '—') + '</td>'
        + '<td>' + (Number.isFinite(marker.amp) ? marker.amp.toFixed(2) : '—') + '</td>'
        + '<td>' + escHtml(row.target.target) + '</td>'
        + '<td>' + deltaHtml + '</td>'
        + '<td class="tg-cell-center"><button class="tg-link tg-compare-panel-action" type="button"'
        + ' data-compare-point-delete="' + row.index + ':' + row.markerIndex + '"'
        + ' aria-label="' + escHtml('Delete ' + pointName) + '">Delete</button></td>'
        + '</tr>';
    });
  }
  return html + '</tbody></table></div></section>';
}

/** All three comparison management panels in screen order. */
export function comparePanelsHtml(
  measurements: ComparisonMeasurement[],
  peakLists: Peak[][],
  unit: string,
  context: ComparePanelsContext,
): string {
  return compareWindowsPanelHtml(measurements, unit, context)
    + comparePeaksPanelHtml(measurements, peakLists, unit)
    + comparePointsPanelHtml(measurements, unit);
}
