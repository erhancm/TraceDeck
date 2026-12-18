import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { coverageMatrix, type CoverageColumn } from '../src/state/organizer-coverage';
import { coverageMissingColumns, type CoverageFilter } from '../src/ui/coverage-overview';
import {
  coverageLaneCount,
  coverageEutGroups,
  coverageMatrixHeadHtml,
  coverageEutRowHtml,
  coverageModeHeadHtml,
  coverageTestRowHtml,
  coverageGapRowHtml,
  type CoverageMatrixState,
} from '../src/ui/coverage-matrix';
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

function fixture() {
  const project = freshProject();
  const alpha = addEut(project, { name: 'Alpha <b>', serial: 'A&1' })!;
  const standby = addMode(project, alpha.id, { name: 'Standby <mode>', condition: '120 V "hot"' })!;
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

  const beta = addEut(project, { name: 'Beta', serial: 'B-2' })!;
  const idle = addMode(project, beta.id, { name: 'Idle' })!;
  const t2 = addTest(project, {
    eutId: beta.id, modeId: idle.id, name: 'CISPR 11 radiated', standard: 'CISPR 11',
  })!;
  addGraph(project, 'b-h', t2.id, 'horizontal', 40);
  addRun(project, t2.id, { views: { horizontal: 'b-h' }, date: '2026-10-24T09:00:00.000Z' });

  const matrix = coverageMatrix(project);
  return {
    project, matrix,
    columns: matrix.columns,
    radiated: matrix.columns[0] as CoverageColumn,
    conducted: matrix.columns[1] as CoverageColumn,
    alphaId: alpha.id, betaId: beta.id,
    standbyId: standby.id, idleId: idle.id,
    t1Id: t1.id, t2Id: t2.id, t3Id: t3.id,
  };
}

describe('coverage matrix helpers', () => {
  test('lane count sums the planned views across columns', () => {
    const f = fixture();
    expect(coverageLaneCount(f.columns)).toBe(4);
    expect(coverageLaneCount(f.columns.filter((c) => c.category === 'conducted'))).toBe(2);
    expect(coverageLaneCount([])).toBe(0);
  });

  test('rows group by EUT in first-seen order without losing visibility', () => {
    const f = fixture();
    const groups = coverageEutGroups(f.matrix.rows);
    expect(groups.map((g) => g.eutId)).toEqual([f.alphaId, f.betaId]);
    expect(groups.map((g) => g.rows.length)).toEqual([1, 1]);
    expect(groups[0].eutName).toBe('Alpha <b>');
    expect(groups[0].eutSerial).toBe('A&1');
    const oneRow = coverageEutGroups([f.matrix.rows[0]]);
    expect(oneRow.map((g) => g.eutId)).toEqual([f.alphaId]);
  });
});

describe('coverage matrix header markup', () => {
  test('bands, columns and lanes line up with the planned measurements', () => {
    const f = fixture();
    const html = coverageMatrixHeadHtml(f.columns);
    expect(html.startsWith('<thead><tr class="tg-cathead">')).toBe(true);
    expect(html.endsWith('</tr></thead>')).toBe(true);
    expect(html).toContain('class="tg-catband tg-catband-radiated" colspan="2"');
    expect(html).toContain('class="tg-catband tg-catband-conducted" colspan="2"');
    expect(html).toContain('Radiated emissions');
    expect(html).toContain('dBµV/m · 1 test type');
    expect(html).toContain('Conducted emissions');
    expect(html).toContain('dBµV · 1 test type');
    expect(html).toContain('class="tg-colhead" id="tg-cov-col-0" colspan="2"');
    expect(html).toContain('<span class="tg-col-std">CISPR 11</span>');
    expect(html).toContain('30–1000 MHz');
    expect(html).toContain('0.15–30 MHz');
    expect(html).toContain('<span class="tg-conductor" title="Line">L</span>');
    expect(html).toContain('<th class="tg-lane" id="tg-cov-lane-0-horizontal" scope="col" title="Horizontal">H</th>');
    expect(html).toContain('<th class="tg-lane" id="tg-cov-lane-0-vertical" scope="col" title="Vertical">V</th>');
    expect(html).toContain('<th class="tg-lane" id="tg-cov-lane-1-qp" scope="col" title="QP">QP</th>');
    expect(html).toContain('<th class="tg-lane" id="tg-cov-lane-1-avg" scope="col" title="Average">AVG</th>');
  });

  test('markup escapes hostile labels and serial text', () => {
    const f = fixture();
    const [col] = f.columns;
    const hostile = [{ ...col, label: 'Std <img src=x>', standard: 'Std <img src=x>' }];
    const html = coverageMatrixHeadHtml(hostile);
    expect(html).toContain('Std &lt;img src=x&gt;');
    expect(html).not.toContain('<img src=x>');
  });

  test('pluralises multiple test types in one category', () => {
    const f = fixture();
    const second = { ...f.radiated, key: 'extra', label: 'CISPR 32' };
    const html = coverageMatrixHeadHtml([f.radiated, second]);
    expect(html).toContain('colspan="4"');
    expect(html).toContain('2 test types');
    expect(html).toContain('dBµV/m · 2 test types');
  });
});

describe('coverage EUT header row markup', () => {
  test('an expanded EUT row summarises the whole EUT and escapes its name and serial', () => {
    const f = fixture();
    const group = coverageEutGroups(f.matrix.rows)[0];
    const html = coverageEutRowHtml(group, f.matrix.rows.filter((r) => r.eutId === f.alphaId), f.columns, false);
    expect(html.startsWith('<tr class="tg-eutrow" data-tg-eut-group="' + f.alphaId + '"><th id="tg-cov-eut-' + f.alphaId + '" colspan="5">')).toBe(true);
    expect(html).toContain('<button type="button" class="tg-eut-head-btn" data-tg-eut-toggle="' + f.alphaId + '" aria-expanded="true"');
    expect(html).toContain('aria-label="Collapse EUT Alpha &lt;b&gt; — 2 of 4 measured"');
    expect(html).toContain('title="Collapse Alpha &lt;b&gt;"');
    expect(html).toContain('<span class="tg-eut-toggle" aria-hidden="true">▾</span>');
    expect(html).toContain('<span class="tg-eut-name">Alpha &lt;b&gt;</span>');
    expect(html).toContain('· A&amp;1');
    expect(html).toContain('· 1 mode');
    expect(html).toContain('tg-cov-fill" data-pct="50"');
    expect(html).toContain('2/4 measured');
    expect(html).toContain('tg-eut-fail">✕ 1</span>');
    expect(html).toContain('tg-eut-open">○ 2</span>');
    expect(html).not.toContain('Alpha <b>');
  });

  test('a collapsed EUT row flips its caret and title; missing serial is omitted', () => {
    const f = fixture();
    const beta = coverageEutGroups(f.matrix.rows)[1];
    const html = coverageEutRowHtml(beta, f.matrix.rows.filter((r) => r.eutId === f.betaId), f.columns, true);
    expect(html).toContain('title="Expand Beta"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Expand EUT Beta — 1 of 2 measured"');
    expect(html).toContain('<span class="tg-eut-toggle" aria-hidden="true">▸</span>');
    expect(html).toContain('1/2 measured');
    expect(html).toContain('tg-eut-open">○ 1</span>');
    expect(html).not.toContain('tg-eut-fail');
    const noSerial = coverageEutRowHtml({ ...beta, eutSerial: '' }, f.matrix.rows.filter((r) => r.eutId === f.betaId), f.columns, false);
    expect(noSerial).not.toContain('B-2');
    expect(noSerial).not.toContain('·  · 1 mode');
  });

  test('EUT progress counts all of its modes even when the visible group is filtered', () => {
    const f = fixture();
    const allAlpha = f.matrix.rows.filter((r) => r.eutId === f.alphaId);
    const visibleGroup = { ...coverageEutGroups(f.matrix.rows)[0], rows: [] };
    const html = coverageEutRowHtml(visibleGroup, allAlpha, f.columns, false);
    expect(html).toContain('2/4 measured');
    expect(html).toContain('· 1 mode');
  });

  test('singular and plural mode counts follow all rows for the EUT', () => {
    const f = fixture();
    const group = coverageEutGroups(f.matrix.rows)[0];
    const one = coverageEutRowHtml(group, [f.matrix.rows[0]], f.columns, false);
    expect(one).toContain('· 1 mode');
    const two = coverageEutRowHtml(group, [f.matrix.rows[0], f.matrix.rows[0]], f.columns, false);
    expect(two).toContain('· 2 modes');
  });
});

describe('coverage mode header row markup', () => {
  test('an expanded mode row names the mode, condition and test count', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const html = coverageModeHeadHtml(f.project, row, f.columns, emptyFilter(), false);
    expect(html).toContain('<tr class="tg-modehead" id="tg-cov-mode-' + f.standbyId + '"><th colspan="5">');
    expect(html).toContain('data-tg-mode-toggle="' + f.standbyId + '" aria-expanded="true"');
    expect(html).toContain('aria-controls="' + row.tests.map((t) => 'tg-cov-test-' + t.testId).join(' ') + '"');
    // A mode with a missing test type also controls its Not planned gap row.
    const gapRow = f.matrix.rows[1];
    const gapHtml = coverageModeHeadHtml(f.project, gapRow, f.columns, emptyFilter(), false);
    expect(gapHtml).toContain('aria-controls="' + gapRow.tests.map((t) => 'tg-cov-test-' + t.testId).join(' ')
      + ' tg-cov-gap-' + gapRow.modeId + '"');
    expect(html).toContain('title="Collapse Standby &lt;mode&gt;"');
    expect(html).toContain('<span class="tg-mode-caret" aria-hidden="true">▾</span>');
    expect(html).toContain('<span class="tg-mode-name">Standby &lt;mode&gt;</span>');
    expect(html).toContain('<span class="tg-mode-cond">120 V &quot;hot&quot;</span>');
    expect(html).toContain('<span class="tg-mode-count">2 tests</span>');
    expect(html).not.toContain('tg-mode-badge');
    expect(html).not.toContain('Standby <mode>');
  });

  test('a collapsed mode row adds status badges and a singular count for one test', () => {
    const f = fixture();
    const betaRow = f.matrix.rows[1];
    const html = coverageModeHeadHtml(f.project, betaRow, f.columns, emptyFilter(), true);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('title="Expand Idle"');
    expect(html).toContain('<span class="tg-mode-caret" aria-hidden="true">▸</span>');
    expect(html).toContain('<span class="tg-mode-count">1 test</span>');
    expect(html).toContain('tg-mode-badge tg-mode-open">○ 1</span>');
    expect(html).not.toContain('tg-mode-badge tg-mode-pass');
    const standby = coverageModeHeadHtml(f.project, f.matrix.rows[0], f.columns, emptyFilter(), true);
    expect(standby).toContain('tg-mode-badge tg-mode-fail">✕ 1</span>');
    expect(standby).toContain('tg-mode-badge tg-mode-open">○ 2</span>');
  });

  test('active filters narrow the mode count and collapsed badges', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const failing = coverageModeHeadHtml(f.project, row, f.columns, emptyFilter({ status: 'fail' }), true);
    expect(failing).toContain('<span class="tg-mode-count">1 of 2 tests</span>');
    expect(failing).toContain('tg-mode-badge tg-mode-fail">✕ 1</span>');
    expect(failing).not.toContain('tg-mode-open');

    const searched = coverageModeHeadHtml(f.project, row, f.columns, emptyFilter({ q: 'no such mode' }), false);
    expect(searched).toContain('<span class="tg-mode-count">0 of 2 tests</span>');

    const radiatedOnly = f.columns.filter((c) => c.key === f.radiated.key);
    const standard = coverageModeHeadHtml(
      f.project, row, radiatedOnly,
      emptyFilter({ standard: f.radiated.key }), false,
    );
    expect(standard).toContain('<span class="tg-mode-count">1 test</span>');
    expect(standard).toContain('<th colspan="3">');
  });

  test('mode rows without a condition omit the condition span', () => {
    const f = fixture();
    const html = coverageModeHeadHtml(f.project, f.matrix.rows[1], f.columns, emptyFilter(), false);
    expect(html).not.toContain('tg-mode-cond');
    expect(html).toContain('<span class="tg-mode-name">Idle</span>');
  });

  test('a mode row tolerates a project without a modes map', () => {
    const f = fixture();
    const bare = { ...f.project, modes: undefined };
    const html = coverageModeHeadHtml(bare, f.matrix.rows[0], f.columns, emptyFilter(), false);
    expect(html).toContain('<span class="tg-mode-name">Standby &lt;mode&gt;</span>');
    expect(html).not.toContain('tg-mode-cond');
  });
});

describe('coverage test row markup', () => {
  const state = (overrides: Partial<CoverageMatrixState> = {}): CoverageMatrixState => ({
    selectedCell: null, compare: [], viewOnly: false, ...overrides,
  });

  test('a planned test row lists per-view cells with status, margin and run meta', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const test = row.tests.find((t) => t.testId === f.t1Id)!;
    const html = coverageTestRowHtml(f.project, row, test, f.columns, state());
    expect(html.startsWith('<tr class="tg-rowtest" id="tg-cov-test-' + f.t1Id + '" data-tg-test-row="' + f.t1Id + '">')).toBe(true);
    expect(html.endsWith('</tr>')).toBe(true);
    expect(html).toContain('id="tg-cov-testhead-' + f.t1Id + '" scope="row" data-tg-test-head="' + f.t1Id + '" tabindex="0" aria-label="Open CISPR 11 radiated"');
    expect(html).toContain('title="Open CISPR 11 radiated"');
    expect(html).toContain('<span class="tg-rowtest-num">1</span>');
    expect(html).toContain('<span class="tg-rowtest-title">CISPR 11 radiated</span>');
    expect(html).toContain('<span class="tg-rowtest-change" title="R56 22k">R56 22k</span>');
    expect(html).toContain('· 1 run</span>');
    expect(html).toMatch(/Latest [A-Z][a-z]{2} \d{1,2}, 2026/);
    expect(html).toContain('data-tg-cell="' + f.t1Id + '" data-tg-cell-view="horizontal" data-tg-col="' + f.radiated.key + '"');
    expect(html).toContain('headers="tg-cov-eut-' + f.alphaId + ' tg-cov-mode-' + f.standbyId + ' tg-cov-testhead-' + f.t1Id + ' tg-cov-col-0 tg-cov-lane-0-horizontal"');
    expect(html).toContain('aria-label="Alpha &lt;b&gt; / Standby &lt;mode&gt; / CISPR 11 radiated / Horizontal — Pass · +20.0 dB"');
    expect(html).toContain('title="Alpha &lt;b&gt; / Standby &lt;mode&gt; / CISPR 11 radiated / Horizontal — Pass · +20.0 dB"');
    expect(html).toContain('<span class="tg-cell-status tg-pass">✓ Pass</span><span class="tg-cell-sub">+20.0 dB</span>');
    expect(html).toContain('<span class="tg-cell-status tg-fail">✕ Fail</span><span class="tg-cell-sub">15.0 dB over</span>');
    expect(html).toContain(
      '<td class="tg-test-off" colspan="2"><span>—</span></td>',
    );
    expect(html).not.toContain('tg-selected');
    expect(html).not.toContain('tg-compare-picked');
  });

  test('selection and compare picks mark exactly the matching cell and row', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const test = row.tests.find((t) => t.testId === f.t1Id)!;
    const html = coverageTestRowHtml(f.project, row, test, f.columns, state({
      selectedCell: { testId: f.t1Id, view: 'vertical' },
      compare: [{ testId: f.t1Id, view: 'horizontal' }],
    }));
    expect(html).toContain('<tr class="tg-rowtest is-selected"');
    expect(html).toContain('<td class="tg-cell tg-compare-picked"');
    expect(html).toContain('<td class="tg-cell tg-selected"');
    expect(html.match(/tg-compare-picked/g)!.length).toBe(1);
    expect(html.match(/tg-selected/g)!.length).toBe(1);
    expect(html).toContain('<span class="tg-cell-compare" title="In comparison">⇄</span>');
    const other = row.tests.find((t) => t.testId === f.t3Id)!;
    const unselected = coverageTestRowHtml(f.project, row, other, f.columns, state({
      selectedCell: { testId: f.t1Id, view: 'vertical' },
      compare: [{ testId: f.t1Id, view: 'horizontal' }],
    }));
    expect(unselected).not.toContain('is-selected');
    expect(unselected).not.toContain('tg-compare-picked');
    expect(unselected).not.toContain('tg-selected');
  });

  test('not-planned views and tests without runs keep their placeholders', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const t3 = row.tests.find((t) => t.testId === f.t3Id)!;
    const partial = {
      ...t3,
      views: t3.views.map((slot, i) => (
        i === 0 ? { ...slot, status: { status: 'notPlanned' as const, marginDb: null, traceCount: 0 } } : slot
      )),
    };
    const project = { ...f.project, tests: { ...f.project.tests } };
    delete project.tests[f.t3Id];
    const html = coverageTestRowHtml(project, row, partial, f.columns, state());
    expect(html).toContain('<td class="tg-slot-na" title="QP is not planned for CISPR 11">—</td>');
    expect(html).toContain('<span class="tg-rowtest-title">Test</span>');
    expect(html).toContain('not run · 0 runs');
    expect(html).not.toContain('tg-rowtest-change');
  });

  test('test names, notes and cell titles escape hostile input', () => {
    const f = fixture();
    const row = f.matrix.rows[0];
    const test = row.tests.find((t) => t.testId === f.t1Id)!;
    const tests = f.project.tests || {};
    const project = {
      ...f.project,
      tests: {
        ...tests,
        [f.t1Id]: { ...tests[f.t1Id], name: 'CISPR <script>', notes: 'a & "b"' },
      },
    };
    const html = coverageTestRowHtml(project, row, test, f.columns, state());
    expect(html).toContain('CISPR &lt;script&gt;');
    expect(html).toContain('a &amp; &quot;b&quot;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('title="Open CISPR <script>"');
  });
});

describe('coverage gap row markup', () => {
  test('modes missing a test type get a Not planned row with add controls', () => {
    const f = fixture();
    const row = f.matrix.rows[1];
    const missing = coverageMissingColumns(row, f.columns);
    expect(missing.map((c) => c.key)).toEqual([f.conducted.key]);
    const html = coverageGapRowHtml(row, f.columns, missing, false);
    expect(html.startsWith('<tr class="tg-notplannedrow" id="tg-cov-gap-' + row.modeId + '">')).toBe(true);
    expect(html).toContain('<span class="tg-rowtest-num">+</span>');
    expect(html).toContain('<span class="tg-rowtest-title">Not planned</span>');
    expect(html).toContain('Test types this mode has not covered.');
    expect(html).toContain('<td class="tg-test-off" colspan="2"><span>—</span></td>');
    expect(html).toContain('data-tg-add-eut="' + f.betaId + '" data-tg-add-mode="' + f.idleId + '" data-tg-add-col="' + f.conducted.key + '" data-tg-add-category="conducted"');
    expect(html).toContain('title="No CISPR 11 · Conducted · Line · 0.15–30 MHz test is planned for Idle — add one"');
    expect(html).toContain('<button type="button" class="tg-missing-add" data-tg-add-cell="1" aria-label="Add CISPR 11 · Conducted · Line · 0.15–30 MHz test for Idle">+ Add</button>');
  });

  test('view-only shares hide the add button; covered modes produce no gap row', () => {
    const f = fixture();
    const row = f.matrix.rows[1];
    const missing = coverageMissingColumns(row, f.columns);
    const html = coverageGapRowHtml(row, f.columns, missing, true);
    expect(html).toContain('data-tg-add-cell="1" aria-label="Add CISPR 11 · Conducted · Line · 0.15–30 MHz test for Idle" hidden>+ Add</button>');
    expect(coverageGapRowHtml(f.matrix.rows[0], f.columns, coverageMissingColumns(f.matrix.rows[0], f.columns), false)).toBe('');
    expect(coverageGapRowHtml(row, f.columns, [], false)).toBe('');
  });

  test('gap row titles escape mode names and missing lists skip covered columns', () => {
    const f = fixture();
    const row = { ...f.matrix.rows[1], modeName: 'Idle <i>&</i>' };
    const html = coverageGapRowHtml(row, f.columns, [f.conducted], false);
    expect(html).toContain('test is planned for Idle &lt;i&gt;&amp;&lt;/i&gt; — add one');
    expect(html).not.toContain('Idle <i>&</i>');
    const both = coverageGapRowHtml(f.matrix.rows[1], f.columns, f.columns, false);
    expect(both.match(/tg-missing"/g)!.length).toBe(2);
    expect(both).not.toContain('tg-test-off');
  });
});
