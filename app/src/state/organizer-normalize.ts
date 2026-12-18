// Organizer normalization: materializes the EUT -> mode -> test -> run collections
// on a legacy project (in place) and repairs the cross-references every selector
// relies on.
//
// Extracted from organizer.ts (item 022) to keep that module under the megafile limit.
// Depends only on project types, core helpers and organizer-views; organizer.ts
// re-exports the public entry points so callers keep their existing imports.

import type {
  Project,
  Graph,
  EutRecord,
  OperatingModeRecord,
  TestRecord,
  RunRecord,
  ViewKind,
  TestViewKind,
  TestPolarity,
  Conductor,
} from '../types/project';
import { genId } from '../core/format';
import {
  CONDUCTOR_LABELS,
  categoryDefaultViews,
  categoryPolarities,
  isConductor,
} from '../core/emission';
import {
  POLARITY_VIEW,
  VIEW_POLARITY,
  coerceViewForCategory,
  laneForGraph,
  graphCategory,
  testCategory,
} from './organizer-views';

export interface OrganizerCollections {
  schemaVersion: number;
  euts: Record<string, EutRecord>;
  modes: Record<string, OperatingModeRecord>;
  tests: Record<string, TestRecord>;
  runs: Record<string, RunRecord>;
  currentTestId: string | null;
}

export const VIEW_KINDS: ViewKind[] = [
  'ambient', 'horizontal', 'vertical', 'qp', 'avg', 'pk', 'line', 'neutral',
];

/** The conductor an old conducted view stood for, before the conductor moved onto the test. */
export const LEGACY_CONDUCTOR_VIEW: Partial<Record<ViewKind, Conductor>> = {
  line: 'L',
  neutral: 'N',
  horizontal: 'L',
  vertical: 'N',
};

/** The detector lane a migrated graph belongs in, read from its own traces. */
function legacyLane(test: TestRecord, graph: Graph): TestViewKind {
  return laneForGraph(graph, test.detector);
}

/**
 * Split a conducted test saved before conductors were per-test.
 *
 * The old model put the conductor on the view (Line/Neutral); the current one puts the
 * conductor on the test and makes the view a detector lane. A saved test that holds both
 * conductors is split into one test per conductor: each graph keeps its data and is
 * re-tagged with the detector its own traces carry, and the runs are split with it.
 * Nothing is discarded. Idempotent — a test that already names a conductor is left alone.
 */
export function migrateConductedTests(project: Project): void {
  const p = project as Project & OrganizerCollections;
  if (!p.tests || !p.runs) return;
  Object.keys(p.tests).forEach((testId) => {
    const test = p.tests[testId];
    if (!test || test.conductor || testCategory(test) !== 'conducted') return;

    const graphs = Object.keys(project.graphs)
      .map((id) => project.graphs[id])
      .filter((graph) => graph && graph.testId === testId);
    const runs = Object.keys(p.runs)
      .map((id) => p.runs[id])
      .filter((run) => run && run.testId === testId);
    const declared = (test.expectedPols || [])
      .map((pol) => POLARITY_VIEW[pol])
      .filter((view): view is ViewKind => !!view);
    const seen: ViewKind[] = [];
    graphs.forEach((graph) => { if (graph.viewKind) seen.push(graph.viewKind); });
    runs.forEach((run) => {
      (Object.keys(run.views) as ViewKind[]).forEach((view) => seen.push(view));
    });
    declared.forEach((view) => seen.push(view));

    const conductors: Conductor[] = [];
    seen.forEach((view) => {
      const conductor = LEGACY_CONDUCTOR_VIEW[view];
      if (conductor && conductors.indexOf(conductor) === -1) conductors.push(conductor);
    });
    const primary: Conductor = conductors[0] || 'L';

    const conductorOf = (graph: Graph): Conductor => {
      if (graph.viewKind && LEGACY_CONDUCTOR_VIEW[graph.viewKind]) {
        return LEGACY_CONDUCTOR_VIEW[graph.viewKind] as Conductor;
      }
      const inRun = runs.find((run) => Object.keys(run.views).some(
        (view) => run.views[view as ViewKind] === graph.id,
      ));
      if (inRun) {
        const view = Object.keys(inRun.views).find(
          (key) => inRun.views[key as ViewKind] === graph.id,
        ) as ViewKind | undefined;
        if (view && LEGACY_CONDUCTOR_VIEW[view]) return LEGACY_CONDUCTOR_VIEW[view] as Conductor;
      }
      return primary;
    };

    // One new test per extra conductor, created before its graphs are moved onto it.
    // The name is made unique here rather than through `uniqueTestName`, which normalizes
    // the project and would re-enter this migration.
    const takenNames = new Set(
      Object.keys(p.tests).map((key) => String(p.tests[key].name || '').toLowerCase()),
    );
    const freeName = (base: string): string => {
      if (!takenNames.has(base.toLowerCase())) {
        takenNames.add(base.toLowerCase());
        return base;
      }
      let n = 2;
      while (takenNames.has((base + ' (' + n + ')').toLowerCase())) n += 1;
      const name = base + ' (' + n + ')';
      takenNames.add(name.toLowerCase());
      return name;
    };
    const extra: Partial<Record<Conductor, TestRecord>> = {};
    conductors.filter((conductor) => conductor !== primary).forEach((conductor) => {
      const id = genId('test_', '_', 6);
      const next: TestRecord = {
        ...test,
        id,
        name: freeName(test.name + ' · ' + (CONDUCTOR_LABELS[conductor] || conductor)),
        conductor,
        expectedPols: [],
        limitKeys: {},
        runIds: [],
        selectedRunByView: {},
      };
      p.tests[id] = next;
      extra[conductor] = next;
    });

    test.conductor = primary;
    test.expectedPols = [];
    test.limitKeys = {};

    graphs.forEach((graph) => {
      const owner = conductorOf(graph);
      const target = owner === primary ? test : extra[owner];
      if (!target) return;
      const lane = legacyLane(test, graph);
      graph.testId = target.id;
      graph.viewKind = lane;
      const polarity = VIEW_POLARITY[lane];
      if (polarity && target.expectedPols.indexOf(polarity) === -1) target.expectedPols.push(polarity);
    });

    runs.forEach((run) => {
      const moved: Partial<Record<ViewKind, string>> = {};
      (Object.keys(run.views) as ViewKind[]).forEach((view) => {
        const gid = run.views[view];
        if (!gid) return;
        const conductor = LEGACY_CONDUCTOR_VIEW[view];
        if (!conductor || conductor === primary) return;
        moved[view] = gid;
        delete run.views[view];
      });
      conductors.filter((conductor) => conductor !== primary).forEach((conductor) => {
        const target = extra[conductor];
        const views = (Object.keys(moved) as ViewKind[]).filter(
          (view) => LEGACY_CONDUCTOR_VIEW[view] === conductor,
        );
        if (!target || !views.length) return;
        const clone: RunRecord = {
          ...run,
          id: genId('run_', '_', 6),
          testId: target.id,
          views: {},
        };
        views.forEach((view) => {
          const gid = moved[view] as string;
          const graph = project.graphs[gid];
          const lane = graph && graph.viewKind ? graph.viewKind : 'pk';
          clone.views[lane] = gid;
          if (graph) graph.runId = clone.id;
        });
        p.runs[clone.id] = clone;
        target.runIds.push(clone.id);
      });
    });

    [test, ...Object.values(extra)].forEach((record) => {
      if (!record) return;
      const defaults = categoryDefaultViews('conducted')
        .map((view) => VIEW_POLARITY[view])
        .filter((pol): pol is TestPolarity => !!pol);
      if (!record.expectedPols.length) record.expectedPols = defaults;
      record.expectedPols = record.expectedPols.filter(
        (pol, index, all) => all.indexOf(pol) === index,
      );
      if (!record.limitKeys || typeof record.limitKeys !== 'object') record.limitKeys = {};
      record.conductor = isConductor(record.conductor) ? record.conductor : primary;
    });
  });
}

/**
 * Materialize the organizer collections on a project, in place, and return them.
 * Also validates the cross-references every selector relies on: a run always has a
 * views object, a test's runIds always name existing runs, a graph's runId/testId
 * always name existing records, and `selectedRunByView` only holds real runs.
 */
export function ensureOrganizer(project: Project): OrganizerCollections {
  if (!project.euts) project.euts = {};
  if (!project.modes) project.modes = {};
  if (!project.tests) project.tests = {};
  if (!project.runs) project.runs = {};
  project.schemaVersion = 2;

  const p = project as Project & OrganizerCollections;

  // Before anything is normalized: a conducted test saved with Line/Neutral views becomes
  // one test per conductor with detector lanes. Its own wording decides the category.
  migrateConductedTests(project);

  Object.keys(p.tests).forEach((id) => {
    const test = p.tests[id];
    if (!test) {
      delete p.tests[id];
      return;
    }
    if (typeof test.name !== 'string' || !test.name.trim()) test.name = 'Test';
    if (typeof test.standard !== 'string') test.standard = '';
    if (typeof test.rangeMin !== 'number') test.rangeMin = 30;
    if (typeof test.rangeMax !== 'number') test.rangeMax = 1000;
    // A record saved before categories existed carries H/V whatever it measures. Its own
    // wording and band decide the category, and the expected lanes follow it: H/V become
    // QP/Average on a conducted test, and the other way round.
    test.category = testCategory(test);
    const allowedPols = categoryPolarities(test.category);
    const defaultPols = categoryDefaultViews(test.category)
      .map((view) => VIEW_POLARITY[view])
      .filter((pol): pol is TestPolarity => !!pol);
    const rawPols: TestPolarity[] = Array.isArray(test.expectedPols) && test.expectedPols.length
      ? test.expectedPols
      : defaultPols;
    const mapped: TestPolarity[] = [];
    rawPols.forEach((pol) => {
      const view = POLARITY_VIEW[pol];
      if (!view) return;
      const coerced = coerceViewForCategory(view, test.category);
      const next = VIEW_POLARITY[coerced];
      if (next && allowedPols.indexOf(next) !== -1 && mapped.indexOf(next) === -1) mapped.push(next);
    });
    test.expectedPols = mapped.length ? mapped : defaultPols;
    if (test.category === 'conducted') {
      test.conductor = isConductor(test.conductor) ? test.conductor : 'L';
    } else if (test.conductor !== undefined) {
      delete test.conductor;
    }
    if (!test.limitKeys || typeof test.limitKeys !== 'object') test.limitKeys = {};
    if (!Array.isArray(test.runIds)) test.runIds = [];
    if (!test.selectedRunByView || typeof test.selectedRunByView !== 'object') {
      test.selectedRunByView = {};
    }
    if (typeof test.order !== 'number' || !Number.isFinite(test.order)) test.order = 0;
    if (typeof test.antenna !== 'string') test.antenna = '';
    if (typeof test.distance !== 'string') test.distance = '';
    if (typeof test.detector !== 'string') test.detector = '';
    if (typeof test.limitKey !== 'string') test.limitKey = '';
    if (typeof test.notes !== 'string') test.notes = '';
  });

  Object.keys(p.euts).forEach((id) => {
    const eut = p.euts[id];
    if (!eut) {
      delete p.euts[id];
      return;
    }
    if (!Array.isArray(eut.modeIds)) eut.modeIds = [];
    if (typeof eut.order !== 'number' || !Number.isFinite(eut.order)) eut.order = 0;
    if (typeof eut.name !== 'string' || !eut.name.trim()) eut.name = 'EUT';
    if (typeof eut.model !== 'string') eut.model = '';
    if (typeof eut.serial !== 'string') eut.serial = '';
    if (typeof eut.config !== 'string') eut.config = '';
    if (typeof eut.firmware !== 'string') eut.firmware = '';
    if (typeof eut.customer !== 'string') eut.customer = '';
    if (typeof eut.notes !== 'string') eut.notes = '';
  });

  Object.keys(p.modes).forEach((id) => {
    const mode = p.modes[id];
    if (!mode) {
      delete p.modes[id];
      return;
    }
    if (typeof mode.name !== 'string' || !mode.name.trim()) mode.name = 'Mode';
    if (typeof mode.condition !== 'string') mode.condition = '';
    if (typeof mode.notes !== 'string') mode.notes = '';
    if (typeof mode.order !== 'number' || !Number.isFinite(mode.order)) mode.order = 0;
  });

  Object.keys(p.runs).forEach((id) => {
    const run = p.runs[id];
    if (!run) {
      delete p.runs[id];
      return;
    }
    if (!run.views || typeof run.views !== 'object') run.views = {};
    if (typeof run.date !== 'string') run.date = '';
    if (typeof run.operator !== 'string') run.operator = '';
    if (typeof run.notes !== 'string') run.notes = '';
    if (typeof run.createdAt !== 'string') run.createdAt = run.date || '';
    // A run's view keys follow its test's category, so a pre-category conducted run's
    // "horizontal" becomes its Line view instead of disappearing from the tab bar.
    const owner = p.tests[run.testId];
    if (owner) {
      const remapped: Partial<Record<ViewKind, string>> = {};
      Object.keys(run.views).forEach((key) => {
        const gid = run.views[key as ViewKind];
        if (!gid) return;
        const view = coerceViewForCategory(key as ViewKind, owner.category);
        if (!remapped[view]) remapped[view] = gid;
      });
      run.views = remapped;
      const selected: Partial<Record<ViewKind, string>> = {};
      Object.keys(owner.selectedRunByView || {}).forEach((key) => {
        const runId = owner.selectedRunByView[key as ViewKind];
        if (!runId) return;
        const view = coerceViewForCategory(key as ViewKind, owner.category);
        if (!selected[view]) selected[view] = runId;
      });
      owner.selectedRunByView = selected;
    }
  });

  // test.runIds <-> run.testId are two views of one relation; rebuild the list from the
  // runs, which are the records that own their test.
  Object.keys(p.tests).forEach((id) => {
    p.tests[id].runIds = [];
  });
  Object.keys(p.runs).forEach((id) => {
    const run = p.runs[id];
    const test = p.tests[run.testId];
    if (!test) return;
    if (!test.runIds.includes(id)) test.runIds.push(id);
  });

  // Drop view references to graphs that no longer exist.
  Object.keys(p.runs).forEach((id) => {
    const run = p.runs[id];
    Object.keys(run.views).forEach((view) => {
      const gid = run.views[view as ViewKind];
      if (!gid || !project.graphs[gid]) delete run.views[view as ViewKind];
    });
  });

  Object.keys(project.graphs).forEach((id) => {
    const g = project.graphs[id];
    if (!g) return;
    if (g.runId && !p.runs[g.runId]) delete g.runId;
    if (g.testId && !p.tests[g.testId]) delete g.testId;
    if (g.viewKind && VIEW_KINDS.indexOf(g.viewKind) === -1) delete g.viewKind;
    // The view's category is the test's; an unfiled view keeps the one the importer gave
    // it, or has one inferred from its role, wording, limits and frame. A plain radiated
    // view without a test is left without the field: it is the default, and writing it on
    // every normalization would rewrite projects that never had one.
    const category = graphCategory(project, g);
    if (g.category || g.testId || category === 'conducted') g.category = category;
    if (g.viewKind) {
      const coerced = coerceViewForCategory(g.viewKind, category);
      if (coerced !== g.viewKind) g.viewKind = coerced;
    }
    // A graph can be the view a run points at without carrying the back-reference
    // (imported projects, hand-edited JSON). Repair it from the run side.
    if (g.runId) {
      const run = p.runs[g.runId];
      if (run && g.viewKind && !run.views[g.viewKind]) run.views[g.viewKind] = id;
    }
  });

  Object.keys(p.tests).forEach((id) => {
    const test = p.tests[id];
    Object.keys(test.selectedRunByView).forEach((view) => {
      const runId = test.selectedRunByView[view as ViewKind];
      const run = runId ? p.runs[runId] : null;
      if (!run || run.testId !== id || !run.views[view as ViewKind]) {
        delete test.selectedRunByView[view as ViewKind];
      }
    });
  });

  if (!p.currentTestId || !p.tests[p.currentTestId]) {
    p.currentTestId = Object.keys(p.tests)[0] || null;
  }
  return p;
}
