import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { coverageMatrix, type CoverageColumn } from '../src/state/organizer-coverage';
import {
  coverageColumnMeta,
  coverageColumnTitle,
  coverageColumnOptionLabel,
  coverageScopeColumns,
  coverageScopeLabel,
  coverageGroups,
  coverageTestSlot,
  coverageTestMatchesStatus,
  coverageTestSearchText,
  coverageModeSearchText,
  coverageVisibleTests,
  coverageModeVisible,
  coverageVisibleMatrix,
  coverageTestStats,
  coverageModeBadges,
  coverageMissingColumns,
  coverageStats,
  coverageScopeCounts,
  coveragePct,
  coverageStatusLabel,
  coverageTrack,
  coverageStatCard,
  coverageStatsHtml,
  coverageEutsHtml,
  coverageLedeHtml,
  coverageShowingHtml,
  type CoverageFilter,
} from '../src/ui/coverage-overview';
import type { Graph, Project } from '../src/types/project';

function freshProject(): Project {
  const s = new ProjectState();
  return normalizeProjectShape(s.project);
}

function addGraph(project: Project, id: string, testId: string, view: NonNullable<Graph['viewKind']>, amp: number): Graph {
  const g = createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 100 });
  g.testId = testId;
  g.viewKind = view;
  g.traces = [{ id: id + '-t', label: id, borderColor: '#000', hidden: false, freqs: [100], amps: [amp] }];
  g.limits = { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } };
  g.limitCheckedStates = { l: true };
  project.graphs[id] = g;
  return g;
}

function emptyFilter(overrides: Partial<CoverageFilter> = {}): CoverageFilter {
  return { scope: '', eut: '', standard: '', status: '', q: '', ...overrides };
}

interface Fixture {
  project: Project;
  matrix: ReturnType<typeof coverageMatrix>;
  radiated: CoverageColumn;
  conducted: CoverageColumn;
  alphaId: string;
  betaId: string;
  failModeId: string;
  t1Id: string;
  t2Id: string;
  t3Id: string;
}

function fixture(): Fixture {
  const project = freshProject();
  const alpha = addEut(project, { name: 'Alpha', serial: 'A-1' })!;
  const standby = addMode(project, alpha.id, { name: 'Standby', condition: '120 V' })!;
  const t1 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'CISPR 11 radiated', standard: 'CISPR 11',
    notes: 'R56 22k',
  })!;
  addGraph(project, 'a-h', t1.id, 'horizontal', 40);
  addGraph(project, 'a-v', t1.id, 'vertical', 75);
  addRun(project, t1.id, { views: { horizontal: 'a-h', vertical: 'a-v' }, date: '2026-10-21T09:00:00.000Z' });

  const t3 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'Conducted Line', standard: 'CISPR 11',
    category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
  })!;

  const beta = addEut(project, { name: 'Beta <b>', serial: 'B-2' })!;
  const idle = addMode(project, beta.id, { name: 'Idle' })!;
  const t2 = addTest(project, {
    eutId: beta.id, modeId: idle.id, name: 'CISPR 11 radiated', standard: 'CISPR 11',
  })!;
  addGraph(project, 'b-h', t2.id, 'horizontal', 40);
  addRun(project, t2.id, { views: { horizontal: 'b-h' }, date: '2026-10-24T09:00:00.000Z' });

  const matrix = coverageMatrix(project);
  return {
    project,
    matrix,
    radiated: matrix.columns[0],
    conducted: matrix.columns[1],
    alphaId: alpha.id,
    betaId: beta.id,
    failModeId: standby.id,
    t1Id: t1.id,
    t2Id: t2.id,
    t3Id: t3.id,
  };
}

describe('coverage overview helpers', () => {
  test('column labels carry category, conductor and range as before', () => {
    const f = fixture();
    expect(f.matrix.columns.map((c) => c.category)).toEqual(['radiated', 'conducted']);
    expect(coverageColumnMeta(f.radiated)).toBe('Radiated · 30–1000 MHz');
    expect(coverageColumnMeta(f.conducted)).toBe('Conducted · Line · 0.15–30 MHz');
    expect(coverageColumnTitle(f.conducted)).toBe('CISPR 11 · Conducted · Line · 0.15–30 MHz');
    expect(coverageColumnOptionLabel(f.conducted)).toBe('CISPR 11 · Line · 0.15–30 MHz');
    expect(coverageColumnOptionLabel(f.radiated)).toBe('CISPR 11 · 30–1000 MHz');
  });

  test('scope helpers filter columns and label the category', () => {
    const f = fixture();
    expect(coverageScopeColumns(f.matrix, '').length).toBe(2);
    expect(coverageScopeColumns(f.matrix, 'conducted').map((c) => c.key)).toEqual([f.conducted.key]);
    expect(coverageScopeLabel('conducted')).toBe('Conducted');
    expect(coverageScopeLabel('')).toBe('');
    expect(coverageScopeCounts(f.matrix)).toEqual({ all: 2, radiated: 1, conducted: 1 });
  });

  test('columns group by category in one contiguous run each', () => {
    const f = fixture();
    const groups = coverageGroups(f.matrix.columns);
    expect(groups.map((g) => g.category)).toEqual(['radiated', 'conducted']);
    expect(groups.map((g) => g.cols.length)).toEqual([1, 1]);
  });

  test('status and search predicates read the matrix rows', () => {
    const f = fixture();
    const radiatedRow = f.matrix.rows[0];
    const t1 = radiatedRow.tests[0];
    expect(coverageTestSlot(t1, 'horizontal')?.status.status).toBe('pass');
    expect(coverageTestSlot(t1, 'vertical')?.status.status).toBe('fail');
    expect(coverageTestSlot(null, 'horizontal')).toBeNull();
    expect(coverageTestMatchesStatus(t1, 'fail')).toBe(true);
    expect(coverageTestMatchesStatus(t1, 'attention')).toBe(true);
    expect(coverageTestMatchesStatus(t1, 'open')).toBe(false);
    expect(coverageTestSearchText(f.project, radiatedRow, t1)).toContain('r56 22k');
    expect(coverageModeSearchText(f.project, radiatedRow)).toContain('120 v');

    const all = emptyFilter();
    const columns = f.matrix.columns;
    expect(coverageVisibleTests(f.project, radiatedRow, columns, all).length).toBe(2);
    expect(coverageVisibleTests(f.project, radiatedRow, columns, emptyFilter({ q: 'R56' })).map((t) => t.testId))
      .toEqual([f.t1Id]);
    expect(coverageVisibleTests(f.project, radiatedRow, columns, emptyFilter({ status: 'fail' })).map((t) => t.testId))
      .toEqual([f.t1Id]);
    expect(coverageModeVisible(f.project, f.matrix.rows[1], columns, emptyFilter({ q: 'R56' }))).toBe(false);
    expect(coverageModeVisible(f.project, radiatedRow, columns, emptyFilter({ eut: f.betaId }))).toBe(false);
    expect(coverageModeVisible(f.project, radiatedRow, columns, all)).toBe(true);
  });

  test('stats count planned lanes, measured lanes and affected EUTs', () => {
    const f = fixture();
    expect(coverageStats(f.matrix.rows, f.matrix.columns)).toEqual({
      euts: 2, tests: 3, planned: 6, measured: 3, passing: 2, failing: 1, pending: 0, open: 3,
    });
    const alphaRow = f.matrix.rows[0];
    expect(coverageTestStats([alphaRow.tests[0]])).toEqual({
      planned: 2, measured: 2, passing: 1, failing: 1, pending: 0, open: 0,
    });
    expect(coverageModeBadges(coverageTestStats([alphaRow.tests[0]])))
      .toBe('<span class="tg-mode-badge tg-mode-fail">✕ 1</span>');
    expect(coverageMissingColumns(f.matrix.rows[1], f.matrix.columns).map((c) => c.category)).toEqual(['conducted']);
    expect(coveragePct(2, 3)).toBe(67);
    expect(coveragePct(1, 0)).toBe(0);
    expect(coverageStatusLabel('attention')).toBe('Needs attention');
    expect(coverageTrack(67)).toBe('<span class="tg-cov-track" aria-hidden="true"><span class="tg-cov-fill" data-pct="67"></span></span>');
  });
});

describe('coverage overview markup', () => {
  test('summary cards show the campaign figures and the active status', () => {
    const f = fixture();
    const html = coverageStatsHtml(f.matrix, f.matrix.columns, 'fail');
    expect((html.match(/class="tg-stat /g) || []).length).toBe(5);
    expect(html).toContain('3<span class="tg-stat-den">/6</span>');
    expect(html).toContain('50% of planned measurements');
    expect(html).toContain('1 EUT affected');
    expect(html).toContain('data-tg-cov-status="fail" aria-pressed="true"');
    expect(html).toContain('data-tg-cov-status="open" aria-pressed="false"');
    expect(html).toContain('>0</span><span class="tg-stat-label">pending</span>');
    expect(html).toContain('67% of measured');
    expect(coverageStatCard('fail', 'fail', 'tg-stat-fail', '1', 'failing', 'x')).toContain(' is-active');
  });

  test('EUT cards show per-EUT coverage and escape names', () => {
    const f = fixture();
    const html = coverageEutsHtml(f.matrix, f.matrix.columns, emptyFilter());
    expect(html).toContain('Alpha');
    expect(html).toContain('A-1');
    expect(html).toContain('2/4');
    expect(html).toContain('1 fail');
    expect(html).toContain('2 open');
    expect(html).toContain('Beta &lt;b&gt;');
    expect(html).not.toContain('Beta <b>');
    expect(html).toContain('1/2');
    expect(html).toContain('1 open');
    const filtered = coverageEutsHtml(f.matrix, f.matrix.columns.filter((c) => c.category === 'radiated'), emptyFilter({ scope: 'radiated' }));
    expect(filtered).toContain('radiated only');
  });

  test('lede summarises the campaign and names the active scope', () => {
    const f = fixture();
    expect(coverageLedeHtml(f.matrix, f.matrix.columns, ''))
      .toBe('<strong>2</strong> EUTs · <strong>2</strong> modes · <strong>3</strong> tests · <strong>6</strong> planned measurements');
    const radiated = f.matrix.columns.filter((c) => c.category === 'radiated');
    expect(coverageLedeHtml(f.matrix, radiated, 'radiated'))
      .toBe('<span class="tg-cat tg-cat-radiated">Radiated</span> <strong>2</strong> EUTs · <strong>2</strong> modes · <strong>2</strong> tests · <strong>4</strong> planned measurements');
    expect(coverageLedeHtml({ ...f.matrix, rows: [] }, f.matrix.columns, ''))
      .toBe('No campaign yet — add an EUT, a mode and a test to start the matrix.');
  });

  test('the active-filter line reports what the filters narrowed', () => {
    const f = fixture();
    const view = { matrix: f.matrix, rows: f.matrix.rows, columns: f.matrix.columns };
    expect(coverageShowingHtml(f.project, view, emptyFilter()))
      .toBe('Showing <strong>2</strong> modes · <strong>3</strong> tests');
    const failing = { matrix: f.matrix, rows: [f.matrix.rows[0]], columns: f.matrix.columns };
    expect(coverageShowingHtml(f.project, failing, emptyFilter({ status: 'fail' })))
      .toBe('Showing <strong>1</strong> of <strong>2</strong> modes · <strong>1</strong> test · Failing');
    const searched = { matrix: f.matrix, rows: [f.matrix.rows[0]], columns: f.matrix.columns };
    const html = coverageShowingHtml(f.project, searched, emptyFilter({ q: '<x>', scope: 'radiated' }));
    expect(html).toContain('Radiated only');
    expect(html).toContain('&lt;x&gt;');
    expect(html).not.toContain('<x>');
  });
});

describe('coverage visible matrix derivation', () => {
  test('an empty filter keeps every column and row', () => {
    const f = fixture();
    const vm = coverageVisibleMatrix(f.project, emptyFilter());
    expect(vm.matrix).toEqual(f.matrix);
    expect(vm.columns.map((c) => c.key)).toEqual(f.matrix.columns.map((c) => c.key));
    expect(vm.rows.map((r) => r.modeId)).toEqual(f.matrix.rows.map((r) => r.modeId));
    expect(vm.filter).toEqual(emptyFilter());
  });

  test('stale filter values are sanitized and the input object is left alone', () => {
    const f = fixture();
    const input = emptyFilter({ eut: 'gone', scope: 'bogus', standard: 'nope' });
    const vm = coverageVisibleMatrix(f.project, input);
    expect(vm.filter).toEqual(emptyFilter());
    expect(vm.columns.length).toBe(2);
    expect(input).toEqual(emptyFilter({ eut: 'gone', scope: 'bogus', standard: 'nope' }));
  });

  test('scope narrows columns but keeps rows with planned gaps visible', () => {
    const f = fixture();
    const vm = coverageVisibleMatrix(f.project, emptyFilter({ scope: 'conducted' }));
    expect(vm.columns.map((c) => c.key)).toEqual([f.conducted.key]);
    expect(vm.rows.map((r) => r.modeId)).toEqual([f.failModeId, f.matrix.rows[1].modeId]);
  });

  test('a standard outside the active scope is dropped and scope columns remain', () => {
    const f = fixture();
    const vm = coverageVisibleMatrix(f.project, emptyFilter({
      scope: 'radiated', standard: f.conducted.key,
    }));
    expect(vm.filter.scope).toBe('radiated');
    expect(vm.filter.standard).toBe('');
    expect(vm.columns.map((c) => c.key)).toEqual([f.radiated.key]);
  });

  test('standard narrows columns to the one test type', () => {
    const f = fixture();
    const vm = coverageVisibleMatrix(f.project, emptyFilter({ standard: f.conducted.key }));
    expect(vm.columns.map((c) => c.key)).toEqual([f.conducted.key]);
    expect(vm.rows.length).toBe(2);
  });

  test('EUT, status and search filters narrow only the rows they hide', () => {
    const f = fixture();
    const byEut = coverageVisibleMatrix(f.project, emptyFilter({ eut: f.betaId }));
    expect(byEut.rows.map((r) => r.eutId)).toEqual([f.betaId]);
    const failing = coverageVisibleMatrix(f.project, emptyFilter({ status: 'fail' }));
    expect(failing.rows.map((r) => r.eutId)).toEqual([f.alphaId]);
    const search = coverageVisibleMatrix(f.project, emptyFilter({ q: 'R56' }));
    expect(search.rows.map((r) => r.eutId)).toEqual([f.alphaId]);
    const modeSearch = coverageVisibleMatrix(f.project, emptyFilter({ q: 'beta' }));
    expect(modeSearch.rows.map((r) => r.eutId)).toEqual([f.betaId]);
    const open = coverageVisibleMatrix(f.project, emptyFilter({ status: 'open' }));
    expect(open.rows.length).toBe(2);
  });

  test('a column-narrowing filter can hide rows with no matching test', () => {
    const f = fixture();
    const vm = coverageVisibleMatrix(f.project, emptyFilter({
      scope: 'conducted', status: 'fail',
    }));
    expect(vm.columns.map((c) => c.key)).toEqual([f.conducted.key]);
    expect(vm.rows).toEqual([]);
  });
});
