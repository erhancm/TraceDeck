import { describe, expect, test } from 'vitest';
import { comparisonMeasurements, comparisonPeak } from '../src/state/organizer-compare';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import {
  currentTest,
  ensureOrganizer,
  evaluateGraphStatus,
  isOrganized,
  testLaneOrder,
  VIEW_KINDS,
} from '../src/state/organizer';
import {
  addEut,
  addMode,
  addTest,
} from '../src/state/organizer-create';
import {
  addRun,
  assignGraphToView,
  runsForTest,
  selectRun,
  selectedRunForView,
  testViewGraphId,
  visibleGraphIds,
} from '../src/state/organizer-selection';
import { deleteRun, deleteTest } from '../src/state/organizer-edit';
import { printGraphIds, printGraphView } from '../src/state/organizer-print';
import {
  applyLegacyMigration,
  planLegacyMigration,
} from '../src/state/organizer-migration';
import { coverageMatrix } from '../src/state/organizer-coverage';
import type { Project, Graph, Trace } from '../src/types/project';

function freshProject(): Project {
  const s = new ProjectState();
  return normalizeProjectShape(s.project);
}

function addGraph(project: Project, id: string, name: string, patch: Partial<Graph> = {}): Graph {
  const g = createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
  Object.assign(g, patch);
  project.graphs[id] = g;
  return g;
}

function trace(id: string, freqs: number[], amps: number[]): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

function scope(project: Project): { eutId: string; modeId: string } {
  const eut = addEut(project, { name: 'iCombi Pro', serial: 'SN-1' })!;
  const mode = addMode(project, eut.id, { name: 'Cooking', condition: 'full load' })!;
  return { eutId: eut.id, modeId: mode.id };
}

describe('organizer shape', () => {
  test('an old project normalizes to empty collections, not a guessed organization', () => {
    const project = freshProject();
    addGraph(project, 'legacy', 'CISPR 11 H');
    ensureOrganizer(project);
    expect(project.schemaVersion).toBe(2);
    expect(project.euts).toEqual({});
    expect(project.tests).toEqual({});
    expect(project.runs).toEqual({});
    expect(project.currentTestId).toBeNull();
    expect(isOrganized(project)).toBe(false);
    expect(Object.keys(project.graphs)).toEqual(['default', 'legacy']);
  });

  test('adds EUT, mode and test with order and unique names', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const t1 = addTest(project, { eutId, modeId, name: 'CISPR 11', standard: 'CISPR 11' })!;
    const t2 = addTest(project, { eutId, modeId, name: 'CISPR 11', standard: 'CISPR 11' })!;
    expect(t1.name).toBe('CISPR 11');
    expect(t2.name).toBe('CISPR 11 (2)');
    expect(t1.order).toBe(0);
    expect(t2.order).toBe(1);
    expect(currentTest(project)?.id).toBe(t1.id);
  });
});

describe('views, runs and tabs', () => {
  test('a test shows its three role views plus unassigned views', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'Radiated' })!;
    project.currentTestId = test.id;
    addGraph(project, 'a', 'A', { testId: test.id, viewKind: 'ambient' });
    addGraph(project, 'h', 'H', { testId: test.id, viewKind: 'horizontal' });
    addGraph(project, 'v', 'V', { testId: test.id, viewKind: 'vertical' });
    addGraph(project, 'loose', 'Loose');
    expect(visibleGraphIds(project)).toEqual(['a', 'h', 'v', 'default', 'loose']);
  });

  test('the newest run is the default, and selecting an older one is remembered per view', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'Radiated' })!;
    addGraph(project, 'h-old', 'H old', { testId: test.id, viewKind: 'horizontal' });
    addGraph(project, 'h-new', 'H new', { testId: test.id, viewKind: 'horizontal' });
    const oldRun = addRun(project, test.id, { date: '2026-10-20T10:00:00Z', views: { horizontal: 'h-old' } })!;
    const newRun = addRun(project, test.id, { date: '2026-10-22T10:00:00Z', views: { horizontal: 'h-new' } })!;
    expect(runsForTest(project, test.id).map((r) => r.id)).toEqual([newRun.id, oldRun.id]);
    expect(selectedRunForView(project, test, 'horizontal')?.id).toBe(newRun.id);
    expect(selectRun(project, test.id, 'horizontal', oldRun.id)).toBe(true);
    expect(selectedRunForView(project, test, 'horizontal')?.id).toBe(oldRun.id);
    expect(testViewGraphId(project, test, 'horizontal')).toBe('h-old');
    expect(visibleGraphIds(project)).toContain('h-old');
    expect(visibleGraphIds(project)).not.toContain('h-new');
  });

  test('assigning a graph fills the run view and detaches the graph that held it', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'Radiated' })!;
    addGraph(project, 'first', 'First', { testId: test.id, viewKind: 'horizontal' });
    addGraph(project, 'second', 'Second');
    const run = addRun(project, test.id, { views: { horizontal: 'first' } })!;
    expect(assignGraphToView(project, 'second', test.id, run.id, 'horizontal')).toBe(true);
    expect(run.views.horizontal).toBe('second');
    expect(project.graphs.first.runId).toBeUndefined();
    expect(project.graphs.second.runId).toBe(run.id);
  });

  // A conducted file's own sweep order decides how its views read: the owner's set measures
  // Peak and Average, and Peak is the lane that opens. The category's QP lane follows, so a
  // test that does not plan one still has a button and a print slot.
  test('a Peak + Average conducted test lists Peak first and opens on it', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId,
      modeId,
      name: 'CISPR 11/32 Class B (CE) · Neutral',
      category: 'conducted',
      conductor: 'N',
      expectedPols: ['PK', 'AVG'],
    })!;
    project.currentTestId = test.id;
    addGraph(project, 'pk', 'PK', { testId: test.id, viewKind: 'pk', traces: [trace('t', [0.15, 30], [40, 30])] });
    addGraph(project, 'avg', 'AVG', { testId: test.id, viewKind: 'avg', traces: [trace('t', [0.15, 30], [35, 25])] });
    expect(testLaneOrder(test)).toEqual(['pk', 'avg', 'qp']);
    expect(visibleGraphIds(project)).toEqual(['pk', 'avg', 'default']);
    expect(printGraphIds(project)).toEqual(['pk', 'avg']);
  });

  test('a QP + Average conducted test keeps QP first, and a radiated one H then V', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const conducted = addTest(project, {
      eutId,
      modeId,
      name: 'CISPR 11 QP',
      category: 'conducted',
      conductor: 'L',
      expectedPols: ['QP', 'AVG'],
    })!;
    expect(testLaneOrder(conducted)).toEqual(['qp', 'avg', 'pk']);
    const radiated = addTest(project, { eutId, modeId, name: 'Radiated' })!;
    expect(testLaneOrder(radiated)).toEqual(['horizontal', 'vertical']);
  });
});

describe('status', () => {
  test('not run, pending, pass and fail', () => {
    const project = freshProject();
    const empty = addGraph(project, 'empty', 'Empty');
    expect(evaluateGraphStatus(empty).status).toBe('notRun');

    const pending = addGraph(project, 'pending', 'Pending', {
      traces: [trace('t', [100], [40])],
    });
    expect(evaluateGraphStatus(pending).status).toBe('pending');

    const passing = addGraph(project, 'pass', 'Pass', {
      traces: [trace('t', [100, 200], [40, 50])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    expect(evaluateGraphStatus(passing)).toEqual({ status: 'pass', marginDb: 10, traceCount: 1 });

    const failing = addGraph(project, 'fail', 'Fail', {
      traces: [trace('t', [100], [65])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    expect(evaluateGraphStatus(failing)).toEqual({ status: 'fail', marginDb: 5, traceCount: 1 });
  });


  test('a named test limit wins, and a correction-only checked set is not a verdict', () => {
    const project = freshProject();
    const graph = addGraph(project, 'named', 'Named', {
      traces: [trace('t', [100], [45])],
      limits: {
        good: { label: 'Limit 47 dB', data: [{ x: 30, y: 47 }, { x: 1000, y: 47 }] },
        margin: { label: 'Limit margin', data: [{ x: 30, y: 30 }, { x: 1000, y: 30 }] },
      },
      limitCheckedStates: { margin: true },
    });
    expect(evaluateGraphStatus(graph).status).toBe('pending');
    graph.limitCheckedStates.good = true;
    expect(evaluateGraphStatus(graph).status).toBe('pass');
    expect(evaluateGraphStatus(graph, 'good').marginDb).toBe(2);

    const onlyMargin = addGraph(project, 'margin', 'Margin', {
      traces: [trace('t', [100], [45])],
      limits: { margin: { label: 'lim_Margin', data: [{ x: 30, y: 30 }, { x: 1000, y: 30 }] } },
      limitCheckedStates: { margin: true },
    });
    expect(evaluateGraphStatus(onlyMargin).status).toBe('pending');
  });

  test('a staircase limit uses the value in force at the frequency', () => {
    const project = freshProject();
    const graph = addGraph(project, 'stair', 'Stair', {
      traces: [trace('t', [101], [45])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 40 }, { x: 100, y: 40 }, { x: 100, y: 50 }, { x: 1000, y: 50 }] } },
      limitCheckedStates: { l: true },
    });
    expect(evaluateGraphStatus(graph).status).toBe('pass');
    expect(evaluateGraphStatus(graph).marginDb).toBe(5);
  });
});

describe('coverage', () => {
  test('groups rows by EUT/mode and columns by standard+range', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'CISPR 11', standard: 'CISPR 11' })!;
    const other = addTest(project, { eutId, modeId, name: 'DO-160G', standard: 'DO-160G' })!;
    addGraph(project, 'h', 'H', {
      testId: test.id,
      viewKind: 'horizontal',
      traces: [trace('t', [100], [30])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addRun(project, test.id, { views: { horizontal: 'h' } });
    expect(other.standard).toBe('DO-160G');
    const matrix = coverageMatrix(project);
    expect(matrix.rows).toHaveLength(1);
    expect(matrix.columns.map((c) => c.label)).toEqual(['CISPR 11', 'DO-160G']);
    expect(matrix.columns[0].views).toEqual(['horizontal', 'vertical']);
    expect(matrix.columns[0].conductor).toBeNull();
    const cell = matrix.rows[0].cells['radiated|CISPR 11|30|1000'];
    expect(cell.views.map((slot) => slot.view)).toEqual(['horizontal', 'vertical']);
    expect(cell.views[0].status.status).toBe('pass');
    expect(cell.views[1].status.status).toBe('notRun');
    expect(matrix.summary.planned).toBe(4);
    expect(matrix.summary.passing).toBe(1);
    expect(matrix.summary.open).toBe(3);
  });

  test('keeps every test that shares one mode and test type', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const baseline = addTest(project, { eutId, modeId, name: 'Baseline', standard: 'CISPR 11' })!;
    const variant = addTest(project, { eutId, modeId, name: 'R56 22k', standard: 'CISPR 11' })!;
    addGraph(project, 'base-h', 'H', {
      testId: baseline.id, viewKind: 'horizontal',
      traces: [trace('t', [100], [40])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addGraph(project, 'base-v', 'V', {
      testId: baseline.id, viewKind: 'vertical',
      traces: [trace('t', [100], [40])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addRun(project, baseline.id, { views: { horizontal: 'base-h', vertical: 'base-v' } });
    addGraph(project, 'variant-h', 'H', {
      testId: variant.id, viewKind: 'horizontal',
      traces: [trace('t', [100], [75])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addRun(project, variant.id, { views: { horizontal: 'variant-h' } });

    const matrix = coverageMatrix(project);
    const row = matrix.rows[0];
    const cell = row.cells['radiated|CISPR 11|30|1000'];
    expect(row.tests.map((test) => test.testId)).toEqual([baseline.id, variant.id]);
    expect(cell.tests.map((test) => test.testId)).toEqual([baseline.id, variant.id]);
    expect(cell.extraTests).toBe(1);
    expect(cell.testId).toBe(baseline.id);
    expect(cell.tests[1].status).toBe('fail');
    // All four lanes count: baseline H/V plus the variant's H/V, not just the first test.
    expect(matrix.summary.planned).toBe(4);
    expect(matrix.summary.measured).toBe(3);
    expect(matrix.summary.passing).toBe(2);
    expect(matrix.summary.failing).toBe(1);
    expect(matrix.summary.open).toBe(1);
    expect(matrix.summary.tests).toBe(2);
  });
});

describe('comparison', () => {
  test('resolves each pick to the graph, run and peak the coverage matrix shows', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const without = addTest(project, { eutId, modeId, name: 'Without Variac', standard: 'CISPR 11' })!;
    const withVariac = addTest(project, { eutId, modeId, name: 'With Variac', standard: 'CISPR 11' })!;
    addGraph(project, 'h1', 'H1', {
      testId: without.id,
      viewKind: 'horizontal',
      traces: [trace('base', [30, 100, 1000], [20, 44, 30]), { ...trace('hidden', [90], [99]), hidden: true }],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addGraph(project, 'h2', 'H2', {
      testId: withVariac.id,
      viewKind: 'horizontal',
      traces: [trace('variant', [30, 200, 1000], [21, 51, 33])],
      limits: { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
      limitCheckedStates: { l: true },
    });
    addRun(project, without.id, { views: { horizontal: 'h1' }, date: '2026-10-26T10:11:08.000Z' });
    addRun(project, withVariac.id, { views: { horizontal: 'h2' }, date: '2026-10-28T09:00:00.000Z' });

    const measured = comparisonMeasurements(project, [
      { testId: without.id, view: 'horizontal' },
      { testId: withVariac.id, view: 'horizontal' },
      { testId: without.id, view: 'horizontal' },
      { testId: 'gone', view: 'vertical' },
    ]);
    expect(measured).toHaveLength(2);
    expect(measured[0].graphId).toBe('h1');
    expect(measured[0].traces.map((t) => t.label)).toEqual(['base']);
    expect(measured[0].peak).toEqual({ freq: 100, amp: 44 });
    expect(measured[0].status.status).toBe('pass');
    expect(measured[0].run?.date).toBe('2026-10-26T10:11:08.000Z');
    expect(measured[0].eutName).toBe('iCombi Pro');
    expect(measured[0].modeName).toBe('Cooking');
    expect(measured[1].graphId).toBe('h2');
    expect(measured[1].peak).toEqual({ freq: 200, amp: 51 });
  });

  test('peak ignores hidden and empty traces', () => {
    expect(comparisonPeak([{ ...trace('a', [100, 200], [10, 20]), hidden: true }])).toBeNull();
    expect(comparisonPeak([trace('b', [100, 200], [10, 21]), trace('c', [], [])])).toEqual({ freq: 200, amp: 21 });
  });
});

describe('legacy migration', () => {
  test('pairs an H and V view into one run without moving traces', () => {
    const project = freshProject();
    addGraph(project, 'h', '[H] CISPR 11', { doc: Object.assign(createGraphShape('h', 'x').doc, { eut: 'iCombi Pro', operatingMode: 'Cooking', polarity: 'H' }) });
    addGraph(project, 'v', '[V] CISPR 11', { doc: Object.assign(createGraphShape('v', 'x').doc, { eut: 'iCombi Pro', operatingMode: 'Cooking', polarity: 'V' }) });
    project.graphs.h.traces = [trace('ht', [100], [30])];
    project.graphs.v.traces = [trace('vt', [100], [31])];

    const plan = planLegacyMigration(project);
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0].runs).toHaveLength(1);
    expect(plan.groups[0].runs[0].views).toEqual({ horizontal: 'h', vertical: 'v' });

    const result = applyLegacyMigration(project, plan);
    expect(result.assignedGraphIds.sort()).toEqual(['h', 'v']);
    expect(isOrganized(project)).toBe(true);
    expect(project.graphs.h.traces).toHaveLength(1);
    const test = currentTest(project)!;
    expect(test.standard).toBe('CISPR 11');
    expect(testViewGraphId(project, test, 'horizontal')).toBe('h');
    expect(testViewGraphId(project, test, 'vertical')).toBe('v');
  });

  test('leaves a graph with no inferable view unassigned', () => {
    const project = freshProject();
    addGraph(project, 'mystery', 'Sweep 42');
    const plan = planLegacyMigration(project);
    expect(plan.groups).toHaveLength(0);
    expect(plan.unassignedGraphIds).toEqual(['default', 'mystery']);
    expect(applyLegacyMigration(project, plan).assignedGraphIds).toEqual([]);
  });
});

describe('print and delete', () => {
  test('print order follows EUT -> mode -> test -> view and resolves scope metadata', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'CISPR 11', standard: 'CISPR 11' })!;
    addGraph(project, 'a', 'A', { testId: test.id, viewKind: 'ambient' });
    addGraph(project, 'h', 'H', { testId: test.id, viewKind: 'horizontal' });
    project.graphs.a.traces = [trace('at', [100], [30])];
    project.graphs.h.traces = [trace('ht', [100], [30])];
    addRun(project, test.id, { views: { ambient: 'a', horizontal: 'h' } });
    expect(printGraphIds(project)).toEqual(['a', 'h']);
    const printable = printGraphView(project, project.graphs.h);
    expect(printable.doc.eut).toBe('iCombi Pro');
    expect(printable.doc.operatingMode).toBe('Cooking');
    expect(printable.doc.customFields.Test).toBe('CISPR 11');
    expect(printable.name).toBe('iCombi Pro / Cooking / CISPR 11 / Horizontal');
  });

  test('deleting a test removes its runs and reports its view graphs', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, { eutId, modeId, name: 'Radiated' })!;
    addGraph(project, 'h', 'H', { testId: test.id, viewKind: 'horizontal' });
    const run = addRun(project, test.id, { views: { horizontal: 'h' } })!;
    expect(deleteRun(project, run.id).graphIds).toEqual(['h']);
    const test2 = addTest(project, { eutId, modeId, name: 'Radiated 2' })!;
    addGraph(project, 'h2', 'H2', { testId: test2.id, viewKind: 'horizontal' });
    addRun(project, test2.id, { views: { horizontal: 'h2' } });
    const removed = deleteTest(project, test2.id);
    expect(removed.graphIds).toEqual(['h2']);
    expect(project.runs).toEqual({});
    expect(project.currentTestId).toBe(test.id);
  });

  test('VIEW_KINDS lists the detector lanes before the legacy conductor roles', () => {
    expect(VIEW_KINDS).toEqual([
      'ambient', 'horizontal', 'vertical', 'qp', 'avg', 'pk', 'line', 'neutral',
    ]);
  });
});
