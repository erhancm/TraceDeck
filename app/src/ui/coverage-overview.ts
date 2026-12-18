// Coverage overview view-model + HTML builders: the summary cards, EUT strip, campaign
// lede, active-filter line and the shared column/search/stats helpers behind them.
// Pure — no DOM, no globals: callers pass the matrix, columns and filter and receive
// strings or counts. Extracted from the graph_viewer.html megafile so the overview's
// filtering and markup can be read and tested without the whole viewer.

import { escHtml } from '../core/format';
import {
  CATEGORY_LABELS,
  conductorLabel,
} from '../core/emission';
import { rangeLabel } from '../state/organizer-views';
import { coverageMatrix } from '../state/organizer-coverage';
import type {
  CoverageColumn,
  CoverageMatrix,
  CoverageRow,
  CoverageTest,
  CoverageSlot,
} from '../state/organizer-coverage';
import type {
  EmissionCategory,
  Project,
  TestRecord,
  TestViewKind,
} from '../types/project';

export interface CoverageFilter {
  scope: string;
  eut: string;
  standard: string;
  status: string;
  q: string;
}

export interface CoverageView {
  matrix: CoverageMatrix;
  rows: CoverageRow[];
  columns: CoverageColumn[];
}

export interface CoverageVisibleView extends CoverageView {
  filter: CoverageFilter;
}

export interface CoverageStats {
  euts: number;
  tests: number;
  planned: number;
  measured: number;
  passing: number;
  failing: number;
  pending: number;
  open: number;
}

export interface CoverageTestStats {
  planned: number;
  measured: number;
  passing: number;
  failing: number;
  pending: number;
  open: number;
}

// --- Column metadata ----------------------------------------------------------

export function coverageColumnMeta(col: CoverageColumn): string {
  const bits = [CATEGORY_LABELS[col.category] || 'Radiated'];
  if (col.conductor) bits.push(conductorLabel(col.conductor));
  bits.push(rangeLabel(col));
  return bits.join(' · ');
}

export function coverageColumnTitle(col: CoverageColumn): string {
  return col.label + ' · ' + coverageColumnMeta(col);
}

// The select is grouped by category, so its options do not need the category repeated.
export function coverageColumnOptionLabel(col: CoverageColumn): string {
  const bits: string[] = [];
  if (col.conductor) bits.push(conductorLabel(col.conductor));
  bits.push(rangeLabel(col));
  return col.label + ' · ' + bits.join(' · ');
}

export function coverageScopeColumns(matrix: CoverageMatrix, scope: string): CoverageColumn[] {
  return scope
    ? matrix.columns.filter((col) => col.category === scope)
    : matrix.columns;
}

export function coverageScopeLabel(scope: string): string {
  return scope ? (CATEGORY_LABELS[scope as EmissionCategory] || 'Radiated') : '';
}

// Columns are sorted category-first by the model, so a simple run is one contiguous group.
export function coverageGroups(columns: CoverageColumn[]): Array<{ category: EmissionCategory; cols: CoverageColumn[] }> {
  const groups: Array<{ category: EmissionCategory; cols: CoverageColumn[] }> = [];
  columns.forEach((col) => {
    let group = groups[groups.length - 1];
    if (!group || group.category !== col.category) {
      group = { category: col.category, cols: [] };
      groups.push(group);
    }
    group.cols.push(col);
  });
  return groups;
}

// --- Search and visibility ----------------------------------------------------

export function coverageTestSlot(test: CoverageTest | null | undefined, view: TestViewKind): CoverageSlot | null {
  if (!test) return null;
  const slots = test.views || [];
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].view === view) return slots[i];
  }
  return null;
}

export function coverageTestMatchesStatus(test: CoverageTest, status: string): boolean {
  if (!status) return true;
  return (test.views || []).some((slot) => {
    const kind = slot.status.status;
    if (kind === 'notPlanned') return false;
    if (status === 'attention') return kind === 'fail' || kind === 'pending';
    if (status === 'open') return kind === 'notRun';
    return kind === status;
  });
}

export function coverageTestSearchText(project: Project, row: CoverageRow, test: CoverageTest): string {
  const record: TestRecord | undefined = (project.tests || {})[test.testId];
  const parts: string[] = [test.testId];
  if (record) {
    parts.push(record.name, record.standard || '', record.notes || '');
    parts.push(CATEGORY_LABELS[record.category] || '');
    parts.push(conductorLabel(record.conductor) || '');
    parts.push(rangeLabel(record));
  }
  parts.push(row.eutName, row.eutSerial, row.modeName);
  return parts.join(' ').toLowerCase();
}

export function coverageModeSearchText(project: Project, row: CoverageRow): string {
  const mode = project.modes && project.modes[row.modeId];
  return [row.eutName, row.eutSerial, row.modeName, mode ? mode.condition : ''].join(' ').toLowerCase();
}

export function coverageVisibleTests(
  project: Project,
  row: CoverageRow,
  columns: CoverageColumn[],
  filter: CoverageFilter,
): CoverageTest[] {
  const q = (filter.q || '').trim().toLowerCase();
  let tests = row.tests.filter((test) => columns.some((col) => col.key === test.columnKey));
  if (q && coverageModeSearchText(project, row).indexOf(q) === -1) {
    tests = tests.filter((test) => coverageTestSearchText(project, row, test).indexOf(q) !== -1);
  }
  if (filter.status) {
    tests = tests.filter((test) => coverageTestMatchesStatus(test, filter.status));
  }
  return tests;
}

export function coverageModeVisible(
  project: Project,
  row: CoverageRow,
  columns: CoverageColumn[],
  filter: CoverageFilter,
): boolean {
  if (filter.eut && row.eutId !== filter.eut) return false;
  const q = (filter.q || '').trim().toLowerCase();
  const modeMatch = !!q && coverageModeSearchText(project, row).indexOf(q) !== -1;
  const tests = coverageVisibleTests(project, row, columns, filter);
  if (filter.status) return tests.length > 0;
  if (q) return modeMatch || tests.length > 0;
  // No status/search: keep the mode so its planned gaps stay visible.
  return true;
}

// Sanitize stale filter values (a removed EUT, a bad scope, a standard no longer in
// the scoped columns) and derive the columns and rows the Coverage matrix renders.
// Returns a cleaned filter copy instead of mutating the caller's state object.
export function coverageVisibleMatrix(project: Project, input: CoverageFilter): CoverageVisibleView {
  const matrix = coverageMatrix(project);
  const filter: CoverageFilter = { ...input };
  if (filter.eut && !matrix.rows.some((row) => row.eutId === filter.eut)) filter.eut = '';
  if (filter.scope && filter.scope !== 'radiated' && filter.scope !== 'conducted') filter.scope = '';
  if (filter.scope && !matrix.columns.some((col) => col.category === filter.scope)) filter.scope = '';
  const scopeColumns = coverageScopeColumns(matrix, filter.scope);
  if (filter.standard && !scopeColumns.some((col) => col.key === filter.standard)) filter.standard = '';
  const columns = filter.standard
    ? scopeColumns.filter((col) => col.key === filter.standard)
    : scopeColumns;
  const rows = matrix.rows.filter((row) => coverageModeVisible(project, row, columns, filter));
  return { matrix, rows, columns, filter };
}

export function coverageTestStats(tests: CoverageTest[]): CoverageTestStats {
  const out: CoverageTestStats = { planned: 0, measured: 0, passing: 0, failing: 0, pending: 0, open: 0 };
  tests.forEach((test) => {
    (test.views || []).forEach((slot) => {
      const kind = slot.status.status;
      if (kind === 'notPlanned') return;
      out.planned++;
      if (kind === 'notRun') { out.open++; return; }
      out.measured++;
      if (kind === 'fail') out.failing++;
      else if (kind === 'pass') out.passing++;
      else out.pending++;
    });
  });
  return out;
}

export function coverageModeBadges(stats: CoverageTestStats): string {
  const bits: string[] = [];
  if (stats.failing) bits.push('<span class="tg-mode-badge tg-mode-fail">✕ ' + stats.failing + '</span>');
  if (stats.open) bits.push('<span class="tg-mode-badge tg-mode-open">○ ' + stats.open + '</span>');
  if (stats.pending) bits.push('<span class="tg-mode-badge tg-mode-pending">◔ ' + stats.pending + '</span>');
  if (!bits.length && stats.planned) bits.push('<span class="tg-mode-badge tg-mode-pass">✓ pass</span>');
  return bits.join('');
}

export function coverageMissingColumns(row: CoverageRow, columns: CoverageColumn[]): CoverageColumn[] {
  return columns.filter((col) => !row.cells[col.key]);
}

export function coverageStats(rows: CoverageRow[], columns: CoverageColumn[]): CoverageStats {
  const testIds = new Set<string>();
  const euts = new Set<string>();
  let planned = 0, measured = 0, passing = 0, failing = 0, pending = 0, open = 0;
  rows.forEach((row) => {
    euts.add(row.eutId);
    columns.forEach((col) => {
      const cell = row.cells[col.key];
      if (!cell) return;
      cell.tests.forEach((test) => {
        testIds.add(test.testId);
        col.views.forEach((view) => {
          const slot = coverageTestSlot(test, view);
          if (!slot) return;
          const kind = slot.status.status;
          if (kind === 'notPlanned') return;
          planned++;
          if (kind === 'notRun') { open++; return; }
          measured++;
          if (kind === 'fail') failing++;
          else if (kind === 'pass') passing++;
          else pending++;
        });
      });
    });
  });
  return {
    euts: euts.size, tests: testIds.size, planned, measured, passing, failing, pending, open,
  };
}

export function coverageScopeCounts(matrix: CoverageMatrix): { all: number; radiated: number; conducted: number } {
  const counts = { all: matrix.columns.length, radiated: 0, conducted: 0 };
  matrix.columns.forEach((col) => {
    if (counts[col.category] != null) counts[col.category] += 1;
  });
  return counts;
}

export function coveragePct(value: number, total: number): number {
  return total ? Math.round(value / total * 100) : 0;
}

export function coverageStatusLabel(status: string): string {
  return status === 'fail' ? 'Failing' : status === 'open' ? 'Open' : status === 'pass' ? 'Passing'
    : status === 'pending' ? 'Pending' : status === 'attention' ? 'Needs attention' : 'All statuses';
}

export function coverageTrack(percent: number): string {
  return '<span class="tg-cov-track" aria-hidden="true"><span class="tg-cov-fill" data-pct="' + percent + '"></span></span>';
}

// --- Overview markup ----------------------------------------------------------

export function coverageStatCard(
  activeStatus: string,
  status: string,
  cls: string,
  numberHtml: string,
  label: string,
  sub: string,
  extra = '',
): string {
  const active = (activeStatus || '') === status;
  return '<button type="button" class="tg-stat ' + cls + (active ? ' is-active' : '') + '" data-tg-cov-status="' + status + '" aria-pressed="' + (active ? 'true' : 'false') + '">'
    + '<span class="tg-stat-top"><span class="tg-stat-n">' + numberHtml + '</span><span class="tg-stat-label">' + label + '</span></span>'
    + (extra || '')
    + '<span class="tg-stat-sub">' + sub + '</span></button>';
}

export function coverageStatsHtml(matrix: CoverageMatrix, columns: CoverageColumn[], activeStatus: string): string {
  const stats = coverageStats(matrix.rows, columns);
  const measuredPct = coveragePct(stats.measured, stats.planned);
  const passPct = coveragePct(stats.passing, stats.measured);
  const failEuts: Record<string, boolean> = {};
  matrix.rows.forEach((row) => {
    if (coverageStats([row], columns).failing) failEuts[row.eutId] = true;
  });
  const affected = Object.keys(failEuts).length;
  return coverageStatCard(activeStatus, '', 'tg-stat-cov',
    stats.measured + '<span class="tg-stat-den">/' + stats.planned + '</span>', 'measured',
    measuredPct + '% of planned measurements', coverageTrack(measuredPct))
    + coverageStatCard(activeStatus, 'fail', 'tg-stat-fail', String(stats.failing), 'failing',
      affected + (affected === 1 ? ' EUT affected' : ' EUTs affected'))
    + coverageStatCard(activeStatus, 'open', 'tg-stat-open', String(stats.open), 'open',
      'planned · not run yet')
    + coverageStatCard(activeStatus, 'pending', 'tg-stat-pending', String(stats.pending), 'pending',
      'measured · no limit checked')
    + coverageStatCard(activeStatus, 'pass', 'tg-stat-pass', String(stats.passing), 'passing',
      passPct + '% of measured');
}

export function coverageEutsHtml(matrix: CoverageMatrix, columns: CoverageColumn[], filter: CoverageFilter): string {
  const scopePct = filter.scope ? ' — ' + coverageScopeLabel(filter.scope).toLowerCase() + ' only' : '';
  const order: string[] = [];
  const byId: Record<string, { id: string; name: string; serial: string; rows: CoverageRow[] }> = {};
  matrix.rows.forEach((row) => {
    if (!byId[row.eutId]) {
      byId[row.eutId] = { id: row.eutId, name: row.eutName, serial: row.eutSerial, rows: [] };
      order.push(row.eutId);
    }
    byId[row.eutId].rows.push(row);
  });
  return order.map((id) => {
    const group = byId[id];
    const stats = coverageStats(group.rows, columns);
    const pct = coveragePct(stats.measured, stats.planned);
    const active = filter.eut === id;
    const counts: string[] = [];
    if (stats.failing) counts.push('<span class="tg-eut-fail">' + stats.failing + ' fail</span>');
    if (stats.open) counts.push('<span class="tg-eut-open">' + stats.open + ' open</span>');
    if (stats.pending) counts.push('<span class="tg-eut-pending">' + stats.pending + ' pending</span>');
    if (!counts.length) counts.push(stats.planned ? 'all measured' : 'no tests planned');
    return '<button type="button" class="tg-eut-card' + (active ? ' is-active' : '') + '" data-tg-cov-eut="' + escHtml(id) + '" aria-pressed="' + (active ? 'true' : 'false') + '" title="' + escHtml((active ? 'Show all EUTs' : 'Show only ' + group.name) + scopePct) + '">'
      + '<span class="tg-eut-card-top"><span class="tg-eut-card-name">' + escHtml(group.name) + '</span>'
      + (group.serial ? '<span class="tg-eut-card-serial">' + escHtml(group.serial) + '</span>' : '')
      + '</span>'
      + coverageTrack(pct)
      + '<span class="tg-eut-card-sub"><span class="tg-eut-count">' + stats.measured + '/' + stats.planned + '</span>'
      + '<span>' + counts.join(' · ') + '</span></span></button>';
  }).join('');
}

export function coverageLedeHtml(matrix: CoverageMatrix, columns: CoverageColumn[], scope: string): string {
  const stats = coverageStats(matrix.rows, columns);
  if (!matrix.rows.length) {
    return 'No campaign yet — add an EUT, a mode and a test to start the matrix.';
  }
  const chip = scope
    ? '<span class="tg-cat tg-cat-' + escHtml(scope) + '">' + escHtml(coverageScopeLabel(scope)) + '</span> '
    : '';
  return chip
    + '<strong>' + matrix.summary.euts + '</strong> ' + (matrix.summary.euts === 1 ? 'EUT' : 'EUTs')
    + ' · <strong>' + matrix.summary.modes + '</strong> ' + (matrix.summary.modes === 1 ? 'mode' : 'modes')
    + ' · <strong>' + stats.tests + '</strong> ' + (stats.tests === 1 ? 'test' : 'tests')
    + ' · <strong>' + stats.planned + '</strong> planned ' + (stats.planned === 1 ? 'measurement' : 'measurements');
}

export function coverageShowingHtml(project: Project, vm: CoverageView, filter: CoverageFilter): string {
  const filtered = !!(filter.scope || filter.eut || filter.standard || filter.status || filter.q);
  const tests = vm.rows.reduce((sum, row) => (
    sum + coverageVisibleTests(project, row, vm.columns, filter).length
  ), 0);
  if (!filtered) {
    return 'Showing <strong>' + vm.rows.length + '</strong> ' + (vm.rows.length === 1 ? 'mode' : 'modes')
      + ' · <strong>' + tests + '</strong> ' + (tests === 1 ? 'test' : 'tests');
  }
  const bits: string[] = [];
  if (filter.scope) bits.push(coverageScopeLabel(filter.scope) + ' only');
  if (filter.eut) {
    const row = vm.matrix.rows.find((r) => r.eutId === filter.eut);
    bits.push(row ? row.eutName : '1 EUT');
  }
  if (filter.standard) {
    const col = vm.matrix.columns.find((c) => c.key === filter.standard);
    bits.push(col ? coverageColumnTitle(col) : '1 test type');
  }
  if (filter.status) bits.push(coverageStatusLabel(filter.status));
  if (filter.q) bits.push('“' + filter.q + '”');
  return 'Showing <strong>' + vm.rows.length + '</strong> of <strong>' + vm.matrix.rows.length + '</strong> modes'
    + ' · <strong>' + tests + '</strong> ' + (tests === 1 ? 'test' : 'tests')
    + (bits.length ? ' · ' + bits.map(escHtml).join(' · ') : '');
}
