// Coverage matrix markup: the table head (category bands, test-type columns,
// measurement lanes), the per-EUT / per-mode group header rows, and the test and
// "Not planned" gap rows. Pure string builders — callers pass the matrix rows,
// columns, filter and selection/compare state; extracted from graph_viewer.html
// so the matrix's exact markup can be read and unit-tested without a browser.

import { escHtml } from '../core/format';
import {
  CATEGORY_LABELS,
  CATEGORY_UNITS,
  CONDUCTOR_LABELS,
  CONDUCTOR_SHORT,
} from '../core/emission';
import { rangeLabel } from '../state/organizer-views';
import { VIEW_LABELS, VIEW_SHORT } from '../state/organizer';
import { runsForTest } from '../state/organizer-selection';
import type { CoverageColumn, CoverageRow, CoverageTest } from '../state/organizer-coverage';
import type { StatusInfo } from '../state/organizer-status';
import type { Project } from '../types/project';
import {
  coverageColumnTitle,
  coverageGroups,
  coverageMissingColumns,
  coverageModeBadges,
  coveragePct,
  coverageStats,
  coverageTestSlot,
  coverageTestStats,
  coverageTrack,
  coverageVisibleTests,
  type CoverageFilter,
} from './coverage-overview';

/** DOM id fragment from a model id: ids may hold spaces, pipes or punctuation. */
function coverageIdPart(value: string): string {
  return String(value).replace(/[^A-Za-z0-9_-]+/g, '-');
}

/** Header-cell id for a matrix column, indexed by its position in the visible head. */
function coverageColHeadId(index: number): string {
  return 'tg-cov-col-' + index;
}

/** Lane header-cell id for one view under its column. */
function coverageLaneId(index: number, view: string): string {
  return 'tg-cov-lane-' + index + '-' + coverageIdPart(view);
}

export interface CoverageEutGroup {
  eutId: string;
  eutName: string;
  eutSerial: string;
  rows: CoverageRow[];
}

/** Render state for the per-test rows: what is selected, compared and read-only. */
export interface CoverageMatrixState {
  /** The highlighted cell (test + view), or null when nothing is selected. */
  selectedCell: { testId: string; view: string } | null;
  /** Picks currently in the comparison tray, as testId/view pairs. */
  compare: Array<{ testId: string; view: string }>;
  /** View-only shares hide the gap-row add buttons. */
  viewOnly: boolean;
}

/** Total measurement lanes across the visible test-type columns. */
export function coverageLaneCount(columns: CoverageColumn[]): number {
  return columns.reduce((sum, col) => sum + col.views.length, 0);
}

/** Group visible matrix rows by EUT, keeping the first-seen order. */
export function coverageEutGroups(rows: CoverageRow[]): CoverageEutGroup[] {
  const groups: CoverageEutGroup[] = [];
  const byEut: Record<string, CoverageEutGroup> = {};
  rows.forEach((row) => {
    if (!byEut[row.eutId]) {
      byEut[row.eutId] = {
        eutId: row.eutId,
        eutName: row.eutName,
        eutSerial: row.eutSerial,
        rows: [],
      };
      groups.push(byEut[row.eutId]);
    }
    byEut[row.eutId].rows.push(row);
  });
  return groups;
}

/** The matrix `<thead>`: category bands, one column per test type, then lane tags. */
export function coverageMatrixHeadHtml(columns: CoverageColumn[]): string {
  return '<thead><tr class="tg-cathead"><th class="tg-corner" rowspan="3" scope="col">EUT / test</th>'
    + coverageGroups(columns).map((group) => {
      const groupLanes = coverageLaneCount(group.cols);
      const category = CATEGORY_LABELS[group.category] || 'Radiated';
      const unit = CATEGORY_UNITS[group.category] || '';
      const typeCount = group.cols.length + ' test ' + (group.cols.length === 1 ? 'type' : 'types');
      return '<th class="tg-catband tg-catband-' + escHtml(group.category) + '" colspan="' + groupLanes + '" scope="colgroup" title="'
        + escHtml(category + ' emissions · ' + unit + ' · ' + typeCount) + '">'
        + '<span class="tg-catband-name">' + escHtml(category) + ' emissions</span>'
        + '<span class="tg-catband-meta">' + escHtml(unit) + ' · ' + typeCount + '</span></th>';
    }).join('')
    + '</tr><tr class="tg-colrow">'
    + columns.map((col) => (
      '<th class="tg-colhead" id="' + coverageColHeadId(columns.indexOf(col)) + '" colspan="' + col.views.length + '" scope="col">'
      + '<span class="tg-col-std">' + escHtml(col.label) + '</span>'
      + '<span class="tg-col-meta">'
      + (col.conductor
        ? '<span class="tg-conductor" title="' + escHtml(CONDUCTOR_LABELS[col.conductor] || col.conductor) + '">'
          + escHtml(CONDUCTOR_SHORT[col.conductor] || col.conductor) + '</span>'
        : '')
      + '<span>' + escHtml(rangeLabel(col)) + '</span></span></th>'
    )).join('')
    + '</tr><tr class="tg-subhead">'
    + columns.map((col) => col.views.map((view) => (
      '<th class="tg-lane" id="' + coverageLaneId(columns.indexOf(col), view) + '" scope="col" title="' + escHtml(VIEW_LABELS[view] || view) + '">'
      + escHtml(VIEW_SHORT[view]) + '</th>'
    )).join('')).join('')
    + '</tr></thead>';
}

/**
 * One EUT group header row. User-input fields are escaped; the progress bar and
 * badges summarise `allRows` (every matrix row for this EUT, unfiltered) while
 * `group.rows` are the modes currently visible under the EUT.
 */
export function coverageEutRowHtml(
  group: CoverageEutGroup,
  allRows: CoverageRow[],
  columns: CoverageColumn[],
  collapsed: boolean,
): string {
  const stats = coverageStats(allRows, columns);
  const percent = coveragePct(stats.measured, stats.planned);
  const laneCount = coverageLaneCount(columns);
  const badges: string[] = [];
  if (stats.failing) badges.push('<span class="tg-eut-badge tg-eut-fail">✕ ' + stats.failing + '</span>');
  if (stats.open) badges.push('<span class="tg-eut-badge tg-eut-open">○ ' + stats.open + '</span>');
  if (stats.pending) badges.push('<span class="tg-eut-badge tg-eut-pending">◔ ' + stats.pending + '</span>');
  const name = (collapsed ? 'Expand EUT ' : 'Collapse EUT ') + group.eutName
    + ' — ' + stats.measured + ' of ' + stats.planned + ' measured';
  return '<tr class="tg-eutrow" data-tg-eut-group="' + escHtml(group.eutId) + '">'
    + '<th id="tg-cov-eut-' + coverageIdPart(group.eutId) + '" colspan="' + (laneCount + 1) + '">'
    + '<button type="button" class="tg-eut-head-btn" data-tg-eut-toggle="' + escHtml(group.eutId) + '"'
    + ' aria-expanded="' + (collapsed ? 'false' : 'true') + '"'
    + ' aria-label="' + escHtml(name) + '"'
    + ' title="' + escHtml((collapsed ? 'Expand ' : 'Collapse ') + group.eutName) + '">'
    + '<span class="tg-eut-head-inner">'
    + '<span class="tg-eut-toggle" aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span>'
    + '<span class="tg-eut-name">' + escHtml(group.eutName) + '</span>'
    + (group.eutSerial ? '<span class="tg-eut-meta">· ' + escHtml(group.eutSerial) + '</span>' : '')
    + '<span class="tg-eut-meta">· ' + allRows.length + (allRows.length === 1 ? ' mode' : ' modes') + '</span>'
    + '<span class="tg-eut-progress">' + coverageTrack(percent)
    + '<span>' + stats.measured + '/' + stats.planned + ' measured</span>'
    + badges.join('') + '</span></span></button></th></tr>';
}

/**
 * One mode group header row. The count reflects the active filter when it hides
 * tests in this mode; collapsing the mode adds the per-status count badges.
 */
export function coverageModeHeadHtml(
  project: Project,
  row: CoverageRow,
  columns: CoverageColumn[],
  filter: CoverageFilter,
  collapsed: boolean,
): string {
  const mode = project.modes ? project.modes[row.modeId] : undefined;
  const visibleTests = coverageVisibleTests(project, row, columns, filter);
  const totalTests = row.tests.filter((test) => (
    columns.some((col) => col.key === test.columnKey)
  )).length;
  const narrowed = !!(filter.status || filter.q || filter.standard);
  const count = narrowed && visibleTests.length < totalTests
    ? visibleTests.length + ' of ' + totalTests + ' ' + (totalTests === 1 ? 'test' : 'tests')
    : totalTests + ' ' + (totalTests === 1 ? 'test' : 'tests');
  const controls = visibleTests.map((test) => 'tg-cov-test-' + coverageIdPart(test.testId));
  // The gap row is only rendered when the mode is missing a test type; pointing at an
  // absent id would hand assistive tech a broken relationship.
  if (coverageMissingColumns(row, columns).length) controls.push('tg-cov-gap-' + coverageIdPart(row.modeId));
  return '<tr class="tg-modehead" id="tg-cov-mode-' + coverageIdPart(row.modeId) + '"><th colspan="' + (coverageLaneCount(columns) + 1) + '">'
    + '<button type="button" class="tg-mode-toggle" data-tg-mode-toggle="' + escHtml(row.modeId) + '"'
    + ' aria-expanded="' + (collapsed ? 'false' : 'true') + '"'
    + ' aria-controls="' + escHtml(controls.join(' ')) + '"'
    + ' title="' + escHtml((collapsed ? 'Expand ' : 'Collapse ') + row.modeName) + '">'
    + '<span class="tg-mode-caret" aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span>'
    + '<span class="tg-mode-name">' + escHtml(row.modeName) + '</span>'
    + (mode && mode.condition
      ? '<span class="tg-mode-sep">·</span><span class="tg-mode-cond">' + escHtml(mode.condition) + '</span>'
      : '')
    + '<span class="tg-mode-sep">·</span><span class="tg-mode-count">' + count + '</span>'
    + (collapsed ? coverageModeBadges(coverageTestStats(visibleTests)) : '')
    + '</button></th></tr>';
}

// --- Test and gap rows ---------------------------------------------------------

export function coverageStatusText(info: StatusInfo | null | undefined): string {
  if (!info) return '—';
  if (info.status === 'pass') return 'Pass' + (info.marginDb == null ? '' : ' · +' + info.marginDb.toFixed(1) + ' dB');
  if (info.status === 'fail') return 'Fail · ' + (info.marginDb == null ? '' : info.marginDb.toFixed(1) + ' dB over');
  if (info.status === 'pending') return 'Measured · no checked limit';
  if (info.status === 'notRun') return 'Not run';
  if (info.status === 'notPlanned') return 'Not planned';
  return info.status;
}

export function coverageStatusIcon(status: string): string {
  return status === 'pass' ? '✓' : status === 'fail' ? '✕' : status === 'pending' ? '◔' : status === 'notRun' ? '○' : '—';
}

export function coverageStatusClass(status: string): string {
  return status === 'pass' ? 'tg-pass' : status === 'fail' ? 'tg-fail' : status === 'pending' ? 'tg-pending' : 'tg-notRun';
}

function coverageCellHtml(info: StatusInfo | null | undefined, picked: boolean): string {
  const status = info && info.status ? info.status : 'notRun';
  const label = status === 'pass' ? 'Pass' : status === 'fail' ? 'Fail' : status === 'pending' ? 'Pending' : status === 'notRun' ? 'Not run' : '—';
  const sub = (status === 'pass' || status === 'fail') && info && info.marginDb != null
    ? (status === 'fail' ? info.marginDb.toFixed(1) + ' dB over' : '+' + info.marginDb.toFixed(1) + ' dB')
    : status === 'pending' ? 'no limit' : status === 'notRun' ? 'no trace' : '';
  return '<span class="tg-cell-status ' + coverageStatusClass(status) + '">' + coverageStatusIcon(status) + ' ' + escHtml(label) + '</span>'
    + (sub ? '<span class="tg-cell-sub">' + escHtml(sub) + '</span>' : '')
    + (picked ? '<span class="tg-cell-compare" title="In comparison">⇄</span>' : '');
}

export function coverageDate(value: string): string {
  const date = new Date(value);
  return isNaN(date.getTime())
    ? String(value || '—')
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function coveragePlural(n: number, one: string): string {
  return n + ' ' + (n === 1 ? one : one + 's');
}

/** One planned test row: its header (open test, latest run) and per-view cells. */
export function coverageTestRowHtml(
  project: Project,
  row: CoverageRow,
  test: CoverageTest,
  columns: CoverageColumn[],
  state: CoverageMatrixState,
): string {
  const record = project.tests ? project.tests[test.testId] : undefined;
  const runs = runsForTest(project, test.testId);
  const latest = runs.length ? runs[0] : null;
  const index = row.tests.indexOf(test) + 1;
  const selected = !!state.selectedCell && state.selectedCell.testId === test.testId;
  const notes = record ? (record.notes || '') : '';
  let cells = '';
  columns.forEach((col, colIndex) => {
    if (col.key !== test.columnKey) {
      cells += '<td class="tg-test-off" colspan="' + col.views.length + '"><span>—</span></td>';
      return;
    }
    col.views.forEach((view) => {
      const slot = coverageTestSlot(test, view);
      if (!slot || slot.status.status === 'notPlanned') {
        cells += '<td class="tg-slot-na" title="' + escHtml((VIEW_LABELS[view] || view) + ' is not planned for ' + (record ? record.name : col.label)) + '">—</td>';
        return;
      }
      const picked = state.compare.some((pick) => pick.testId === test.testId && pick.view === view);
      const viewSelected = selected && !!state.selectedCell && state.selectedCell.view === view;
      const title = [row.eutName, row.modeName, record ? record.name : col.label, VIEW_LABELS[view] || view].join(' / ')
        + ' — ' + coverageStatusText(slot.status);
      const headers = [
        'tg-cov-eut-' + coverageIdPart(row.eutId),
        'tg-cov-mode-' + coverageIdPart(row.modeId),
        'tg-cov-testhead-' + coverageIdPart(test.testId),
        coverageColHeadId(colIndex),
        coverageLaneId(colIndex, view),
      ].join(' ');
      cells += '<td class="tg-cell' + (picked ? ' tg-compare-picked' : '') + (viewSelected ? ' tg-selected' : '') + '"'
        + ' data-tg-cell="' + escHtml(test.testId) + '" data-tg-cell-view="' + escHtml(view) + '" data-tg-col="' + escHtml(col.key) + '"'
        + ' tabindex="0" headers="' + escHtml(headers) + '" aria-label="' + escHtml(title) + '" title="' + escHtml(title) + '">'
        + coverageCellHtml(slot.status, picked) + '</td>';
    });
  });
  const head = '<th class="tg-rowtest-head" id="tg-cov-testhead-' + coverageIdPart(test.testId) + '" scope="row" data-tg-test-head="' + escHtml(test.testId) + '" tabindex="0"'
    + ' aria-label="' + escHtml('Open ' + (record ? record.name : 'this test')) + '"'
    + ' title="' + escHtml('Open ' + (record ? record.name : 'this test')) + '">'
    + '<span class="tg-rowtest-body"><span class="tg-rowtest-num">' + index + '</span>'
    + '<span class="tg-rowtest-main"><span class="tg-rowtest-title">' + escHtml(record ? record.name : 'Test') + '</span>'
    + (notes ? '<span class="tg-rowtest-change" title="' + escHtml(notes) + '">' + escHtml(notes) + '</span>' : '')
    + '<span class="tg-rowtest-meta">' + (latest ? 'Latest ' + escHtml(coverageDate(latest.date)) : 'not run')
    + ' · ' + coveragePlural(runs.length, 'run') + '</span>'
    + '</span></span></th>';
  return '<tr class="tg-rowtest' + (selected ? ' is-selected' : '') + '" id="tg-cov-test-' + coverageIdPart(test.testId) + '" data-tg-test-row="' + escHtml(test.testId) + '">'
    + head + cells + '</tr>';
}

/** The "Not planned" row listing test-type columns this mode has no test for. */
export function coverageGapRowHtml(
  row: CoverageRow,
  columns: CoverageColumn[],
  missing: CoverageColumn[],
  viewOnly: boolean,
): string {
  if (!missing.length) return '';
  let cells = '';
  columns.forEach((col) => {
    if (!missing.some((gap) => gap.key === col.key)) {
      cells += '<td class="tg-test-off" colspan="' + col.views.length + '"><span>—</span></td>';
      return;
    }
    cells += '<td colspan="' + col.views.length + '" class="tg-notplanned tg-missing"'
      + ' data-tg-add-eut="' + escHtml(row.eutId) + '" data-tg-add-mode="' + escHtml(row.modeId) + '" data-tg-add-col="' + escHtml(col.key) + '" data-tg-add-category="' + escHtml(col.category) + '"'
      + ' title="' + escHtml('No ' + coverageColumnTitle(col) + ' test is planned for ' + row.modeName + ' — add one') + '">'
      + '<span class="tg-missing-mark">—</span>'
      + '<button type="button" class="tg-missing-add" data-tg-add-cell="1"'
      + ' aria-label="' + escHtml('Add ' + coverageColumnTitle(col) + ' test for ' + row.modeName) + '"'
      + (viewOnly ? ' hidden' : '') + '>+ Add</button></td>';
  });
  return '<tr class="tg-notplannedrow" id="tg-cov-gap-' + coverageIdPart(row.modeId) + '"><th class="tg-rowtest-head" scope="row">'
    + '<span class="tg-rowtest-body"><span class="tg-rowtest-num">+</span>'
    + '<span class="tg-rowtest-main"><span class="tg-rowtest-title">Not planned</span>'
    + '<span class="tg-rowtest-change">Test types this mode has not covered.</span></span></span></th>'
    + cells + '</tr>';
}
