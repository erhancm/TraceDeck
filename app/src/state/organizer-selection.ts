// Run and view selection for the EUT -> mode -> test -> run organizer: creating
// runs, picking the run shown in a view, pointing a graph at a role, and the tab
// bar's visible graph ids. Pure model helpers: no DOM, no store singleton.
//
// Extracted from organizer.ts (item 019) to keep that module under the megafile
// limit. This module depends on organizer.ts for ensureOrganizer and the lookup
// helpers; organizer.ts does not import it back, so there is no cycle.

import type { Project, Graph, TestRecord, RunRecord, ViewKind } from '../types/project';
import { genId } from '../core/format';
import { VIEW_LABELS, ensureOrganizer, isOrganized, currentTest } from './organizer';
import { VIEW_POLARITY, coerceViewForCategory, testViewOrder } from './organizer-views';

export interface AddRunInput {
  date?: string;
  operator?: string;
  notes?: string;
  sessionId?: string;
  views?: Partial<Record<ViewKind, string>>;
}

export function addRun(project: Project, testId: string, input: AddRunInput = {}): RunRecord | null {
  const p = ensureOrganizer(project);
  const test = p.tests[testId];
  if (!test) return null;
  const date = input.date || new Date().toISOString();
  const run: RunRecord = {
    id: genId('run_', '_', 6),
    testId,
    date,
    operator: input.operator || '',
    notes: input.notes || '',
    createdAt: new Date().toISOString(),
    views: {},
  };
  if (input.sessionId) run.sessionId = input.sessionId;
  p.runs[run.id] = run;
  test.runIds.push(run.id);
  if (input.views) {
    Object.keys(input.views).forEach((view) => {
      const gid = input.views![view as ViewKind];
      if (gid) assignGraphToView(project, gid, testId, run.id, view as ViewKind);
    });
  }
  return run;
}

// --- Runs and view selection --------------------------------------------------

function runTime(run: RunRecord): number {
  const t = Date.parse(run.date || run.createdAt || '');
  return Number.isFinite(t) ? t : 0;
}

export function runsForTest(project: Project, testId: string): RunRecord[] {
  const p = ensureOrganizer(project);
  return Object.values(p.runs)
    .filter((r) => r.testId === testId)
    .sort((a, b) => (runTime(b) - runTime(a)) || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

export function latestRunForView(project: Project, testId: string, view: ViewKind): RunRecord | null {
  return runsForTest(project, testId).find((r) => !!r.views[view]) || null;
}

export function selectedRunForView(project: Project, test: TestRecord | null, view: ViewKind): RunRecord | null {
  if (!test) return null;
  const p = ensureOrganizer(project);
  const id = test.selectedRunByView ? test.selectedRunByView[view] : undefined;
  if (id) {
    const run = p.runs[id];
    if (run && run.testId === test.id && run.views[view]) return run;
  }
  return latestRunForView(project, test.id, view);
}

export function testViewGraphId(project: Project, test: TestRecord | null, view: ViewKind): string | null {
  if (!test) return null;
  const p = ensureOrganizer(project);
  if (!p.tests[test.id]) return null;
  const run = selectedRunForView(project, test, view);
  if (run && run.views[view] && project.graphs[run.views[view]!]) return run.views[view]!;
  // A test can exist, and its role tab be shown, before its first run: the planning graph
  // is the empty view the user imports into.
  const planning = Object.keys(project.graphs).find((id) => {
    const g = project.graphs[id];
    return g.testId === test.id && g.viewKind === view && !g.runId;
  });
  return planning || null;
}

export function selectRun(project: Project, testId: string, view: ViewKind, runId: string | null): boolean {
  const p = ensureOrganizer(project);
  const test = p.tests[testId];
  if (!test) return false;
  if (runId === null) {
    delete test.selectedRunByView[view];
    return true;
  }
  const run = p.runs[runId];
  if (!run || run.testId !== testId || !run.views[view]) return false;
  test.selectedRunByView[view] = runId;
  return true;
}

export function setSelectedTest(project: Project, testId: string | null): boolean {
  const p = ensureOrganizer(project);
  if (testId !== null && !p.tests[testId]) return false;
  p.currentTestId = testId;
  return true;
}

/**
 * Point a graph at a test/run/view. The graph is the run's view from then on; whatever
 * graph held that role before is detached (kept, but no longer a run view).
 */
export function assignGraphToView(
  project: Project,
  graphId: string,
  testId: string,
  runId: string | null,
  view: ViewKind,
): boolean {
  const p = ensureOrganizer(project);
  const graph = project.graphs[graphId];
  const test = p.tests[testId];
  if (!graph || !test) return false;
  const run = runId ? p.runs[runId] : null;
  if (runId && (!run || run.testId !== testId)) return false;
  // A caller naming a role the test's category does not measure is naming the same slot
  // in the other vocabulary (H/V for a conducted test): file it as the category's role.
  view = coerceViewForCategory(view, test.category);

  detachGraphFromRun(project, graphId);
  graph.testId = testId;
  graph.category = test.category;
  graph.viewKind = view;
  // Filing data into a lane makes that lane part of the test: a Peak pre-scan landing in a
  // test planned for QP and Average is a real measurement the coverage should expect.
  const polarity = VIEW_POLARITY[view];
  if (polarity && test.expectedPols.indexOf(polarity) === -1) test.expectedPols.push(polarity);
  if (run) {
    graph.runId = run.id;
    const previousId = run.views[view];
    if (previousId && previousId !== graphId) {
      const previous = project.graphs[previousId];
      if (previous) {
        delete previous.runId;
        previous.testId = testId;
        previous.category = test.category;
        previous.viewKind = view;
      }
    }
    run.views[view] = graphId;
    test.selectedRunByView[view] = run.id;
  } else {
    delete graph.runId;
  }
  return true;
}

export function detachGraphFromRun(project: Project, graphId: string): void {
  const p = ensureOrganizer(project);
  Object.values(p.runs).forEach((run) => {
    Object.keys(run.views).forEach((view) => {
      if (run.views[view as ViewKind] === graphId) delete run.views[view as ViewKind];
    });
  });
  const graph = project.graphs[graphId];
  if (graph) delete graph.runId;
}

/** Graph ids the tab bar shows for the current test: its three roles plus unassigned views. */
export function visibleGraphIds(project: Project): string[] {
  ensureOrganizer(project);
  const all = Object.keys(project.graphs);
  if (!isOrganized(project)) return all;
  const test = currentTest(project);
  const out: string[] = [];
  if (test) {
    testViewOrder(test).forEach((view) => {
      const gid = testViewGraphId(project, test, view);
      if (gid && !out.includes(gid)) out.push(gid);
    });
    // A view of this test with no role stays reachable through the tab bar, but a
    // planning graph whose role is already filled by a run does not linger as a fourth
    // tab beside it.
    all.forEach((id) => {
      const g = project.graphs[id];
      if (g.testId === test.id && !g.runId && !g.viewKind && !out.includes(id)) out.push(id);
    });
  }
  all.forEach((id) => {
    if (!project.graphs[id].testId && !out.includes(id)) out.push(id);
  });
  const current = project.currentGraphId;
  if (current && project.graphs[current] && !out.includes(current)) out.push(current);
  return out;
}

export function graphTabLabel(graph: Graph): string {
  return graph.viewKind ? VIEW_LABELS[graph.viewKind] : graph.name;
}
