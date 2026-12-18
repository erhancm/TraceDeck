// The EUT -> mode -> test -> run organization layer that sits around the existing
// Graph/trace storage. Pure model helpers: no DOM, no store singleton, no UI imports.
//
// The Graph remains the trace/display leaf. A run points at up to three graph ids
// (ambient/horizontal/vertical), and a test points at its runs. Old projects have
// none of these collections; `ensureOrganizer` materializes them so every caller
// can read one shape.

import type {
  Project,
  Graph,
  EutRecord,
  OperatingModeRecord,
  TestRecord,
  RunRecord,
  ViewKind,
  TestPolarity,
} from '../types/project';
export type { StatusKind, StatusInfo } from './organizer-status';
export { evaluateGraphStatus } from './organizer-status';
import {
  CATEGORY_LABELS,
  CATEGORY_UNITS,
  CATEGORY_VIEWS,
  CATEGORY_POLARITIES,
  CONDUCTOR_LABELS,
  categoryDefaultViews,
  categoryLabel,
  categoryUnit,
  categoryViews,
  categoryPolarities,
  conductorLabel,
  inferEmissionCategory,
} from '../core/emission';

export {
  CATEGORY_LABELS,
  CATEGORY_UNITS,
  CATEGORY_VIEWS,
  CATEGORY_POLARITIES,
  CONDUCTOR_LABELS,
  categoryLabel,
  categoryUnit,
  categoryViews,
  categoryDefaultViews,
  categoryPolarities,
  conductorLabel,
  inferEmissionCategory,
};

import {
  POLARITY_VIEW,
  VIEW_POLARITY,
  coerceViewForCategory,
  graphCategory,
  graphUnit,
  rangeLabel,
  testCategory,
  testLaneOrder,
  testLanes,
  testViewLimitKey,
  testViewOrder,
} from './organizer-views';

export {
  coerceViewForCategory,
  graphCategory,
  rangeLabel,
  graphUnit,
  testCategory,
  testLaneOrder,
  testLanes,
  testViewLimitKey,
  testViewOrder,
};

export const VIEW_LABELS: Record<ViewKind, string> = {
  ambient: 'Ambient',
  horizontal: 'Horizontal',
  vertical: 'Vertical',
  qp: 'QP',
  avg: 'Average',
  pk: 'Peak',
  line: 'Line',
  neutral: 'Neutral',
};
/** The short tag the tab bar, run picker and comparison tray use for a role. */
export const VIEW_SHORT: Record<ViewKind, string> = {
  ambient: 'A',
  horizontal: 'H',
  vertical: 'V',
  qp: 'QP',
  avg: 'AVG',
  pk: 'PK',
  line: 'L',
  neutral: 'N',
};

import {
  VIEW_KINDS,
  LEGACY_CONDUCTOR_VIEW,
  migrateConductedTests,
  ensureOrganizer,
} from './organizer-normalize';

export type { OrganizerCollections } from './organizer-normalize';
export {
  VIEW_KINDS,
  LEGACY_CONDUCTOR_VIEW,
  migrateConductedTests,
  ensureOrganizer,
};
export function isOrganized(project: Project): boolean {
  return !!project.tests && Object.keys(project.tests).length > 0;
}

export function currentTest(project: Project): TestRecord | null {
  const p = ensureOrganizer(project);
  return p.currentTestId ? p.tests[p.currentTestId] || null : null;
}

function byOrder<T extends { order: number; name: string }>(items: T[]): T[] {
  return items.slice().sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));
}

export function sortedEuts(project: Project): EutRecord[] {
  return byOrder(Object.values(ensureOrganizer(project).euts));
}

export function modesForEut(project: Project, eutId: string): OperatingModeRecord[] {
  const p = ensureOrganizer(project);
  return byOrder(Object.values(p.modes).filter((m) => m.eutId === eutId));
}

export function testsForMode(project: Project, modeId: string): TestRecord[] {
  const p = ensureOrganizer(project);
  return byOrder(Object.values(p.tests).filter((t) => t.modeId === modeId));
}

export function sortedTests(project: Project): TestRecord[] {
  const p = ensureOrganizer(project);
  return byOrder(Object.values(p.tests));
}

export function scopeForTest(project: Project, test: TestRecord | null): {
  eut: EutRecord | null;
  mode: OperatingModeRecord | null;
} {
  const p = ensureOrganizer(project);
  if (!test) return { eut: null, mode: null };
  return {
    eut: p.euts[test.eutId] || null,
    mode: p.modes[test.modeId] || null,
  };
}

export function scopeForGraph(project: Project, graph: Graph): {
  test: TestRecord | null;
  run: RunRecord | null;
  mode: OperatingModeRecord | null;
  eut: EutRecord | null;
} {
  const p = ensureOrganizer(project);
  const test = graph.testId ? p.tests[graph.testId] || null : null;
  const run = graph.runId ? p.runs[graph.runId] || null : null;
  const mode = test ? p.modes[test.modeId] || null : null;
  const eut = test ? p.euts[test.eutId] || null : null;
  return { test, run, mode, eut };
}

export function polarityForView(view: ViewKind): TestPolarity | null {
  return VIEW_POLARITY[view] || null;
}

export function viewForPolarity(polarity: TestPolarity): ViewKind {
  return POLARITY_VIEW[polarity];
}
