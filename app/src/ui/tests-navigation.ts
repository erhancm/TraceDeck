// Tests-card navigation: which test a scope filter opens and which view/graph
// opening a test lands on. Pure model logic — the viewer keeps the event wiring
// and the switch/repaint side effects.

import type { Project, TestRecord, ViewKind } from '../types/project';
import { modesForEut, polarityForView, testsForMode } from '../state/organizer';
import { coerceViewForCategory, testLaneOrder } from '../state/organizer-views';
import { testViewGraphId } from '../state/organizer-selection';
import { testColumnKey } from '../state/organizer-coverage';

export interface TestScopeSelection {
  eutId: string | null;
  modeId: string | null;
}

/**
 * The test in `tests` that corresponds to the one on screen: the same test name
 * first, then the same standard/range column. Null when the scope holds neither.
 */
export function correspondingTest(
  tests: TestRecord[],
  active: TestRecord | null,
): TestRecord | null {
  if (!active) return null;
  const name = String(active.name || '').trim().toLowerCase();
  if (name) {
    const sameName = tests.find((test) => String(test.name || '').trim().toLowerCase() === name);
    if (sameName) return sameName;
  }
  const column = testColumnKey(active);
  const sameColumn = tests.find((test) => testColumnKey(test) === column);
  return sameColumn || null;
}

/**
 * The tests of the scope the card is browsing: the selected mode's own, or — when
 * the EUT select moved (wholeEut) — every test of that EUT, in mode order.
 */
export function testsInFilter(
  project: Project,
  selection: TestScopeSelection,
  wholeEut: boolean,
): TestRecord[] {
  if (!wholeEut && !selection.modeId) return [];
  if (!selection.eutId) return [];
  const out: TestRecord[] = [];
  modesForEut(project, selection.eutId).forEach((mode) => {
    if (!wholeEut && mode.id !== selection.modeId) return;
    testsForMode(project, mode.id).forEach((test) => { out.push(test); });
  });
  return out;
}

export interface FilterSyncPlan {
  /** Test to open, or null when the current one is already in scope or none exists. */
  openTestId: string | null;
  /** True when the chosen EUT holds no tests at all; the card says so. */
  noticeEmptyEut: boolean;
}

/**
 * Decide what a changed EUT/mode filter does to the graph on screen. The EUT's
 * first mode is the scope a switch lands on; the rest of the EUT is only a
 * fallback for a first mode that has no tests yet.
 */
export function planFilterSync(
  project: Project,
  selection: TestScopeSelection,
  wholeEut: boolean,
  activeTest: TestRecord | null,
): FilterSyncPlan {
  const modeTests = selection.modeId ? testsInFilter(project, selection, false) : [];
  const eutTests = wholeEut ? testsInFilter(project, selection, true) : modeTests;
  if (!eutTests.length) {
    return { openTestId: null, noticeEmptyEut: wholeEut };
  }
  if (activeTest && eutTests.some((test) => test.id === activeTest.id)) {
    return { openTestId: null, noticeEmptyEut: false };
  }
  const pool = modeTests.length ? modeTests : eutTests;
  const target = correspondingTest(pool, activeTest) || pool[0];
  return { openTestId: target ? target.id : null, noticeEmptyEut: false };
}

export interface OpenTestTarget {
  view: ViewKind;
  graphId: string | null;
}

/**
 * Where opening a test lands. The view kind the user is looking at carries over
 * (coerced to the new test's category); otherwise the test's own first planned
 * lane, then Ambient. If that view has no graph yet, the first view of the test
 * that does is opened, else the card just repaints.
 */
export function openTestTarget(
  project: Project,
  test: TestRecord,
  currentViewKind: ViewKind | null | undefined,
  explicitView?: ViewKind | null,
): OpenTestTarget {
  const views = testLaneOrder(test);
  let targetView: ViewKind | null = explicitView || null;
  if (!targetView && currentViewKind) {
    targetView = coerceViewForCategory(currentViewKind, test.category);
  }
  if (!targetView) {
    const expectedView = views.find((view) => {
      const polarity = polarityForView(view);
      return !!polarity && test.expectedPols.indexOf(polarity) !== -1;
    });
    targetView = expectedView || 'ambient';
  }
  let graphId = testViewGraphId(project, test, targetView);
  if (!graphId) {
    const order: ViewKind[] = [...views, 'ambient'];
    for (let i = 0; i < order.length && !graphId; i++) {
      graphId = testViewGraphId(project, test, order[i]);
      if (graphId) targetView = order[i];
    }
  }
  return { view: targetView, graphId };
}
