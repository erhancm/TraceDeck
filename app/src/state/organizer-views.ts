// View/test-role helpers for the organizer: which lanes a test shows, which category a
// test or graph belongs to, and how view roles map to polarity. Pure data helpers —
// no store, no DOM, only the project types and the emission-category rules.
//
// Extracted from organizer.ts (item 012) to keep that module under the megafile limit.

import type {
  Project,
  Graph,
  TestRecord,
  ViewKind,
  TestViewKind,
  TestPolarity,
  EmissionCategory,
} from '../types/project';
import {
  categoryDefaultViews,
  categoryFromRange,
  categoryFromText,
  categoryUnit,
  categoryViews,
  inferEmissionCategory,
  isEmissionCategory,
} from '../core/emission';

/** The inverse of POLARITY_VIEW: the polarity a lane measures, when it measures one. */
export const VIEW_POLARITY: Partial<Record<ViewKind, TestPolarity>> = {
  horizontal: 'H',
  vertical: 'V',
  qp: 'QP',
  avg: 'AVG',
  pk: 'PK',
  line: 'L',
  neutral: 'N',
};

export const POLARITY_VIEW: Record<TestPolarity, ViewKind> = {
  H: 'horizontal',
  V: 'vertical',
  QP: 'qp',
  AVG: 'avg',
  PK: 'pk',
  L: 'line',
  N: 'neutral',
};

/** The frequency band of a test, as the column and summary labels print it. */
export function rangeLabel(test: Pick<TestRecord, 'rangeMin' | 'rangeMax'>): string {
  const min = Number.isFinite(test.rangeMin) ? test.rangeMin : 30;
  const max = Number.isFinite(test.rangeMax) ? test.rangeMax : 1000;
  return `${min}\u2013${max} MHz`;
}

/**
 * A test's lanes in the order its views are listed.
 *
 * The lanes the test plans come first, in the order it plans them — a conducted file that
 * sweeps Peak and Average reads Peak then Average, not the category's QP/Average/Peak — and
 * the category's other lanes follow, so an unplanned lane still has a button and a column.
 */
export function testLaneOrder(
  test: Pick<TestRecord, 'category' | 'expectedPols'> | null,
): TestViewKind[] {
  const planned = testLanes(test).filter((view): view is TestViewKind => view !== 'ambient');
  const rest = categoryViews(test ? test.category : 'radiated').filter(
    (view) => planned.indexOf(view) === -1,
  );
  return [...planned, ...rest];
}

/** The views a test shows on screen, in order: the ambient scan, then its lanes. */
export function testViewOrder(
  test: Pick<TestRecord, 'category' | 'expectedPols'> | null,
): ViewKind[] {
  return ['ambient', ...testLaneOrder(test)];
}

/**
 * The lanes a test declares it will measure, in the category's own order. A record saved
 * before per-test lanes falls back to the category's default lanes (H/V, or QP + Average).
 */
export function testLanes(test: Pick<TestRecord, 'category' | 'expectedPols'> | null): ViewKind[] {
  if (!test) return [];
  const allowed = categoryViews(test.category);
  const lanes: ViewKind[] = [];
  (test.expectedPols || []).forEach((polarity) => {
    const view = POLARITY_VIEW[polarity];
    if (view && allowed.indexOf(view as TestViewKind) !== -1 && lanes.indexOf(view) === -1) {
      lanes.push(view);
    }
  });
  return lanes.length ? lanes : categoryDefaultViews(test.category);
}

/** The limit a test names for one view: the lane's own key, else the test-wide fallback. */
export function testViewLimitKey(
  test: Pick<TestRecord, 'limitKey' | 'limitKeys'> | null,
  view: ViewKind,
): string {
  if (!test) return '';
  const byView = test.limitKeys ? test.limitKeys[view as TestViewKind] : '';
  return byView || test.limitKey || '';
}

/**
 * A view role coerced into the category's roles. Radiated keeps H/V; a conducted view
 * becomes a detector lane, and the legacy conductor roles (line/neutral) land in the Peak
 * lane — a saved mains sweep is a pre-scan once its conductor has moved up onto the test.
 * Ambient stays.
 */
export function coerceViewForCategory(view: ViewKind, category: EmissionCategory): ViewKind {
  if (view === 'ambient') return view;
  if (categoryViews(category).indexOf(view as TestViewKind) !== -1) return view;
  if (category === 'conducted') {
    if (view === 'horizontal') return 'qp';
    if (view === 'vertical') return 'avg';
    return 'pk';
  }
  return 'horizontal';
}

/**
 * The category a test is. Saved records might predate the field; their wording and band
 * decide it, and the default is radiated (the app's original kind of test).
 */
export function testCategory(test: Pick<TestRecord, 'category' | 'name' | 'standard' | 'rangeMin' | 'rangeMax'>): EmissionCategory {
  if (isEmissionCategory(test.category)) return test.category;
  return inferEmissionCategory({
    text: [test.standard, test.name].filter(Boolean).join(' '),
    rangeMin: test.rangeMin,
    rangeMax: test.rangeMax,
  });
}

/**
 * The category a graph is: its test's category when it is filed, else its own explicit
 * category, else what its role, wording, limits and frame say.
 */
export function graphCategory(project: Project, graph: Graph): EmissionCategory {
  const test = graph.testId && project.tests ? project.tests[graph.testId] : null;
  if (test) return testCategory(test);
  if (isEmissionCategory(graph.category)) return graph.category;
  if (graph.viewKind === 'line' || graph.viewKind === 'neutral') return 'conducted';
  if (graph.viewKind === 'qp' || graph.viewKind === 'avg' || graph.viewKind === 'pk') return 'conducted';
  if (graph.viewKind === 'horizontal' || graph.viewKind === 'vertical') return 'radiated';
  const polarity = graph.doc && typeof graph.doc.polarity === 'string' ? graph.doc.polarity : '';
  if (/^(qp|quasi[- ]?peak|average|avg|peak|line|neutral|protective earth|live)$/i.test(polarity.trim())) return 'conducted';
  if (/neutral|\bN\b[\s_-]*line/i.test(polarity) || /(^|[^A-Z])N([^A-Z]|$)/i.test(polarity)) return 'conducted';
  if (/\bline\b|\blive\b|\bL[123]\b/i.test(polarity) || /(^|[^A-Z])L([^A-Z]|$)/i.test(polarity)) return 'conducted';
  const limits = Object.values(graph.limits || {})
    .map((limit) => String((limit as { label?: string })?.label || ''))
    .join(' ');
  const text = [graph.name, polarity, limits].filter(Boolean).join(' ');
  const byText = categoryFromText(text);
  if (byText) return byText;
  const viewport = graph.defaultViewport;
  const byRange = viewport ? categoryFromRange(viewport.xMin, viewport.xMax) : null;
  return byRange || 'radiated';
}

/** The unit a graph's amplitudes are printed in. */
export function graphUnit(project: Project, graph: Graph): string {
  return categoryUnit(graphCategory(project, graph));
}

/**
 * The detector lane a graph's own traces carry; Peak when nothing says otherwise.
 * Used when old projects are migrated into the organizer (item 013) — moved here from
 * organizer.ts so both modules can share it without an import cycle.
 */
export function laneForGraph(graph: Graph, detector?: string): TestViewKind {
  const labels = (graph.traces || []).map((trace) => String(trace.label || '')).join(' ');
  const text = labels + ' ' + String(detector || '');
  if (/average|\bavg\b/i.test(text)) return 'avg';
  if (/quasi|\bqp\b/i.test(text)) return 'qp';
  return 'pk';
}
