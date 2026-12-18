// Coverage matrix: which EUT/mode rows have a test in which measurement column,
// and how each planned lane stands. Pure model code, built from the organizer
// collections; no DOM or store access.

import type {
  Project,
  TestRecord,
  TestViewKind,
  EmissionCategory,
  Conductor,
} from '../types/project';
import { categoryDefaultViews, categoryViews, isConductor } from '../core/emission';
import { evaluateGraphStatus, type StatusKind, type StatusInfo } from './organizer-status';
import { testCategory, testViewLimitKey, VIEW_POLARITY } from './organizer-views';
import {
  ensureOrganizer,
  modesForEut,
  sortedEuts,
  sortedTests,
  testsForMode,
} from './organizer';
import { testViewGraphId } from './organizer-selection';


// --- Coverage -----------------------------------------------------------------

export interface CoverageColumn {
  key: string;
  standard: string;
  category: EmissionCategory;
  rangeMin: number;
  rangeMax: number;
  label: string;
  /** Conducted only: the mains conductor this column measures. */
  conductor: Conductor | null;
  /** The measurement lanes the tests in this column actually plan, in order. */
  views: TestViewKind[];
}

/** One measurement role of a coverage cell: which view it is, and how it stands. */
export interface CoverageSlot {
  view: TestViewKind;
  status: StatusInfo;
}

/** One test inside a coverage cell, with its own lane statuses. */
export interface CoverageTest {
  testId: string;
  category: EmissionCategory;
  /** The column key the test belongs to (standard · range · conductor). */
  columnKey: string;
  /** The category's roles (H/V or QP/Average/Peak), each planned or not. */
  views: CoverageSlot[];
  status: StatusKind;
}

export interface CoverageCell {
  /** The first test in the cell; kept for callers that predate per-test rows. */
  testId: string;
  category: EmissionCategory;
  /** The first test's views; the cell's `tests` carry every test. */
  views: CoverageSlot[];
  /** The first test's combined status; the cell's `tests` carry every test. */
  status: StatusKind;
  extraTests: number;
  /** Every test in this cell, in project order. The first entry is `testId`. */
  tests: CoverageTest[];
}

export interface CoverageRow {
  eutId: string;
  eutName: string;
  eutSerial: string;
  modeId: string;
  modeName: string;
  cells: Record<string, CoverageCell>;
  /** Every test in this mode, grouped by column in matrix order. */
  tests: CoverageTest[];
}

export interface CoverageSummary {
  euts: number;
  modes: number;
  tests: number;
  planned: number;
  measured: number;
  passing: number;
  failing: number;
  pending: number;
  open: number;
}

export interface CoverageMatrix {
  columns: CoverageColumn[];
  rows: CoverageRow[];
  summary: CoverageSummary;
  tests: TestRecord[];
}

export function testColumnKey(test: TestRecord): string {
  const standard = (test.standard || '').trim() || 'Custom';
  // The category is part of the column: a conducted CISPR 11 and a radiated CISPR 11
  // are different measurements even when a user happens to give them the same band.
  // A conducted test's conductor is too: Line, Neutral and PE are three tests that share
  // a standard and a band, and each owns its own QP/Average cells.
  const category = testCategory(test);
  const conductor = category === 'conducted' ? (test.conductor || '') : '';
  const base = `${category}|${standard}|${test.rangeMin}|${test.rangeMax}`;
  return conductor ? `${base}|${conductor}` : base;
}

const NOT_PLANNED: StatusInfo = { status: 'notPlanned', marginDb: null, traceCount: 0 };

function combinedStatus(statuses: StatusInfo[]): StatusKind {
  const kinds = statuses.map((s) => s.status);
  if (kinds.indexOf('fail') !== -1) return 'fail';
  if (kinds.every((s) => s === 'notPlanned')) return 'notPlanned';
  if (kinds.indexOf('notRun') !== -1) return 'notRun';
  if (kinds.indexOf('pending') !== -1) return 'pending';
  return 'pass';
}

const CATEGORY_RANK: Record<EmissionCategory, number> = { radiated: 0, conducted: 1 };
const CONDUCTOR_RANK: Record<Conductor, number> = { L: 0, N: 1, PE: 2 };

export function coverageMatrix(project: Project): CoverageMatrix {
  const p = ensureOrganizer(project);
  const tests = sortedTests(project);
  // A column is one test type; its lanes are the ones its tests plan. A conducted test
  // planned for QP and Average must not open a Peak lane it never asked for, and a file
  // whose peak sweep landed in the Peak lane must show that lane.
  const columnTests = new Map<string, TestRecord[]>();
  tests.forEach((test) => {
    const key = testColumnKey(test);
    const bucket = columnTests.get(key);
    if (bucket) bucket.push(test);
    else columnTests.set(key, [test]);
  });
  const columns = Array.from(columnTests.entries()).map(([key, keyTests]) => {
    const first = keyTests[0];
    const category = testCategory(first);
    const planned = categoryViews(category).filter((view) => {
      const polarity = VIEW_POLARITY[view];
      return !!polarity && keyTests.some((test) => test.expectedPols.indexOf(polarity) !== -1);
    });
    return {
      key,
      standard: (first.standard || '').trim() || 'Custom',
      category,
      rangeMin: first.rangeMin,
      rangeMax: first.rangeMax,
      label: (first.standard || '').trim() || 'Custom',
      conductor: category === 'conducted' && isConductor(first.conductor) ? first.conductor : null,
      views: planned.length ? planned : categoryDefaultViews(category),
    };
  }).sort((a, b) => (
    // Category first: Coverage draws one titled band per group, so radiated columns and
    // conducted columns have to stay contiguous. Within a group the standard/range order
    // is the one the matrix has always used.
    CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category]
    || a.label.localeCompare(b.label)
    || a.rangeMin - b.rangeMin
    || a.rangeMax - b.rangeMax
    || (a.conductor ? CONDUCTOR_RANK[a.conductor] : 0) - (b.conductor ? CONDUCTOR_RANK[b.conductor] : 0)
    || a.key.localeCompare(b.key)
  ));

  const columnRank = new Map(columns.map((col, index) => [col.key, index]));
  const rows: CoverageRow[] = [];
  sortedEuts(project).forEach((eut) => {
    modesForEut(project, eut.id).forEach((mode) => {
      const row: CoverageRow = {
        eutId: eut.id,
        eutName: eut.name,
        eutSerial: eut.serial,
        modeId: mode.id,
        modeName: mode.name,
        cells: {},
        tests: [],
      };
      testsForMode(project, mode.id).forEach((test) => {
        const key = testColumnKey(test);
        const views: CoverageSlot[] = categoryViews(test.category).map((view) => {
          const polarity = VIEW_POLARITY[view];
          const expected = !!polarity && test.expectedPols.indexOf(polarity) !== -1;
          return {
            view,
            status: expected
              ? evaluateGraphStatus(project.graphs[testViewGraphId(project, test, view) || ''], testViewLimitKey(test, view))
              : NOT_PLANNED,
          };
        });
        const coverageTest: CoverageTest = {
          testId: test.id,
          category: test.category,
          columnKey: key,
          views,
          status: combinedStatus(views.map((slot) => slot.status)),
        };
        row.tests.push(coverageTest);
        const existing = row.cells[key];
        if (existing) {
          existing.extraTests += 1;
          existing.tests.push(coverageTest);
          return;
        }
        row.cells[key] = {
          testId: test.id,
          category: test.category,
          views,
          status: coverageTest.status,
          extraTests: 0,
          tests: [coverageTest],
        };
      });
      // Group the tests by the matrix's column order; within a column, project order.
      row.tests.sort((a, b) => (columnRank.get(a.columnKey) ?? 0) - (columnRank.get(b.columnKey) ?? 0));
      rows.push(row);
    });
  });

  let planned = 0;
  let measured = 0;
  let passing = 0;
  let failing = 0;
  let pending = 0;
  let open = 0;
  rows.forEach((row) => {
    row.tests.forEach((test) => {
      test.views.forEach((slot) => {
        const s = slot.status;
        if (s.status === 'notPlanned') return;
        planned++;
        if (s.status === 'notRun') open++;
        else {
          measured++;
          if (s.status === 'pass') passing++;
          else if (s.status === 'fail') failing++;
          else pending++;
        }
      });
    });
  });

  return {
    columns,
    rows,
    tests,
    summary: {
      euts: Object.keys(p.euts).length,
      modes: Object.keys(p.modes).length,
      tests: tests.length,
      planned,
      measured,
      passing,
      failing,
      pending,
      open,
    },
  };
}
