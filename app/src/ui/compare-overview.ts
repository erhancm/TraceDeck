// Comparison screen overview: the summary line and the per-measurement table shown
// above the Compare overlay. Pure HTML builders — the caller passes the ordered
// measurements and the shared summary/unit; no DOM or app globals.

import { escHtml } from '../core/format';
import { CATEGORY_LABELS } from '../core/emission';
import {
  comparisonColorClass,
  comparisonStatusIcon,
  comparisonViewLabel,
  type ComparisonMeasurement,
  type ComparisonSummary,
} from '../compare/model';

/** Frequency label shared by the comparison table and capture toast (GHz above 1 GHz). */
export function compareFreqLabel(freq: number): string {
  if (!Number.isFinite(freq)) return '—';
  return freq >= 1000 ? (freq / 1000).toFixed(2) + ' GHz' : freq.toFixed(1) + ' MHz';
}

function compareWhenShort(iso: string): string {
  if (!iso) return 'no date';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function compareStatusClass(status: string): string {
  return status === 'pass' ? 'tg-pass'
    : status === 'fail' ? 'tg-fail'
      : status === 'pending' ? 'tg-pending' : 'tg-notRun';
}

// The screen table renders an unrecognised / not-planned status as a dash, unlike the
// report label ("Not planned"); keep the screen wording exact.
function compareStatusLabel(status: string): string {
  if (status === 'pass') return 'Pass';
  if (status === 'fail') return 'Fail';
  if (status === 'pending') return 'Pending';
  if (status === 'notRun') return 'Not run';
  return '—';
}

function compareMarginLabel(m: ComparisonMeasurement): string {
  if (m.status.marginDb == null) return '—';
  return m.status.status === 'fail'
    ? m.status.marginDb.toFixed(1) + ' dB over'
    : '+' + m.status.marginDb.toFixed(1) + ' dB';
}

function comparePeakLabel(m: ComparisonMeasurement, unit: string): string {
  if (!m.peak) return '—';
  return m.peak.amp.toFixed(1) + ' ' + unit + ' @ ' + compareFreqLabel(m.peak.freq);
}

/** The summary line above the table: counts, range, unit and the colour legend hint. */
export function compareSummaryHtml(summary: ComparisonSummary, unit: string): string {
  const traceTotal = summary.traces;
  return (summary.category ? '<strong>' + escHtml(CATEGORY_LABELS[summary.category]) + '</strong> · ' : '')
    + '<strong>' + summary.measurements + '</strong> measurements'
    + ' · <strong>' + traceTotal + '</strong> ' + (traceTotal === 1 ? 'trace' : 'traces')
    + ' · <strong>' + summary.pass + '</strong> pass · <strong>' + summary.fail + '</strong> fail'
    + (summary.pending ? ' · ' + summary.pending + ' pending' : '')
    + ' · ' + summary.rangeMin + '–' + summary.rangeMax + ' MHz · ' + unit
    + ' · one colour per measurement; limit lines keep their own style';
}

/** The per-measurement comparison table: swatch, name, view, standard, run, status, margin, peak. */
export function compareTableHtml(measurements: ComparisonMeasurement[], unit: string): string {
  let html = '<table class="tg-compare-table" aria-label="Measurement comparison"><thead><tr>'
    + '<th scope="col" aria-label="Colour"></th>'
    + '<th scope="col">Measurement</th><th scope="col">View</th><th scope="col">Standard · range</th>'
    + '<th scope="col">Run</th><th scope="col">Status</th><th scope="col">Margin</th><th scope="col">Peak</th>'
    + '</tr></thead><tbody>';
  measurements.forEach((m, index) => {
    html += '<tr>'
      + '<td><span class="tg-compare-swatch ' + comparisonColorClass(index) + '" aria-hidden="true"></span></td>'
      + '<th scope="row"><div class="tg-compare-name">' + escHtml(m.eutName) + ' / ' + escHtml(m.modeName) + '</div>'
      + '<div class="tg-compare-sub">' + escHtml(m.test.name) + '</div></th>'
      + '<td>' + comparisonViewLabel(m.view) + '</td>'
      + '<td>' + escHtml(m.standard || 'Custom') + '<div class="tg-compare-sub">' + m.rangeMin + '–' + m.rangeMax + ' MHz</div></td>'
      + '<td>' + (m.run ? escHtml(compareWhenShort(m.run.date)) : 'not run') + '</td>'
      + '<td><span class="tg-cell-status ' + compareStatusClass(m.status.status) + '">' + comparisonStatusIcon(m.status.status) + ' ' + compareStatusLabel(m.status.status) + '</span></td>'
      + '<td>' + compareMarginLabel(m) + '</td>'
      + '<td>' + comparePeakLabel(m, unit) + '</td>'
      + '</tr>';
  });
  return html + '</tbody></table>';
}
