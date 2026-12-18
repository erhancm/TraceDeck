import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import {
  correspondingTest,
  openTestTarget,
  planFilterSync,
  testsInFilter,
} from '../src/ui/tests-navigation';
import type { Project, TestRecord, ViewKind } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function fixture() {
  const project = freshProject();
  const eut1 = addEut(project, { name: 'EUT One', serial: 'S1' });
  const m1 = addMode(project, eut1.id, { name: 'Idle' })!;
  const m2 = addMode(project, eut1.id, { name: 'Load' })!;
  const eut2 = addEut(project, { name: 'EUT Two' });
  const m3 = addMode(project, eut2.id, { name: 'Idle' })!;
  const t1 = addTest(project, { eutId: eut1.id, modeId: m1.id, name: 'Radiated A', category: 'radiated', standard: 'CISPR 11 Class B' })!;
  const t2 = addTest(project, { eutId: eut1.id, modeId: m1.id, name: 'Radiated B', category: 'radiated', standard: 'CISPR 32 Class A' })!;
  const t3 = addTest(project, { eutId: eut1.id, modeId: m2.id, name: 'Radiated A', category: 'radiated', standard: 'CISPR 11 Class B' })!;
  const t4 = addTest(project, { eutId: eut2.id, modeId: m3.id, name: 'Radiated A', category: 'radiated', standard: 'CISPR 11 Class B' })!;
  return { project, eut1, eut2, m1, m2, m3, t1, t2, t3, t4 };
}

function planGraph(project: Project, test: TestRecord, view: ViewKind, id: string) {
  const g = createGraphShape(id, id);
  g.testId = test.id;
  g.viewKind = view;
  project.graphs[id] = g;
  return g;
}

describe('correspondingTest', () => {
  test('matches the same test name case-insensitively and trimmed', () => {
    const { t1, t2 } = fixture();
    t2.name = '  RADIATED a ';
    expect(correspondingTest([t2], t1)?.id).toBe(t2.id);
  });

  test('falls back to the same standard/range column, then null', () => {
    const { project, m1, t1 } = fixture();
    const other = addTest(project, {
      eutId: t1.eutId, modeId: m1.id, name: 'Other name',
      category: 'radiated', standard: t1.standard, rangeMin: t1.rangeMin, rangeMax: t1.rangeMax,
    })!;
    expect(correspondingTest([other], t1)?.id).toBe(other.id);
    const unrelated = addTest(project, {
      eutId: t1.eutId, modeId: m1.id, name: 'Unrelated',
      category: 'radiated', standard: 'EN 55032 Class A', rangeMin: 30, rangeMax: 2000,
    })!;
    expect(correspondingTest([unrelated], t1)).toBeNull();
    expect(correspondingTest([t1], null)).toBeNull();
  });

  test('prefers a name match over a column match', () => {
    const { project, m1, t1 } = fixture();
    const sameColumn = addTest(project, {
      eutId: t1.eutId, modeId: m1.id, name: 'Column twin',
      category: 'radiated', standard: t1.standard, rangeMin: t1.rangeMin, rangeMax: t1.rangeMax,
    })!;
    const sameName = addTest(project, {
      eutId: t1.eutId, modeId: m1.id, name: 'Name match',
      category: 'radiated', standard: 'EN 55032 Class A', rangeMin: 30, rangeMax: 2000,
    })!;
    sameName.name = t1.name;
    expect(correspondingTest([sameColumn, sameName], t1)?.id).toBe(sameName.id);
  });
});

describe('testsInFilter', () => {
  test('returns the selected mode tests, or all tests of the EUT when wholeEut', () => {
    const { project, eut1, m1, t1, t2, t3, t4 } = fixture();
    expect(testsInFilter(project, { eutId: eut1.id, modeId: m1.id }, false).map((t) => t.id))
      .toEqual([t1.id, t2.id]);
    expect(testsInFilter(project, { eutId: eut1.id, modeId: m1.id }, true).map((t) => t.id))
      .toEqual([t1.id, t2.id, t3.id]);
    expect(testsInFilter(project, { eutId: eut1.id, modeId: m1.id }, true)).not.toContain(t4);
  });

  test('is empty without an EUT or without a mode when not wholeEut', () => {
    const { project, eut1, m1 } = fixture();
    expect(testsInFilter(project, { eutId: null, modeId: m1.id }, true)).toEqual([]);
    expect(testsInFilter(project, { eutId: eut1.id, modeId: null }, false)).toEqual([]);
    expect(testsInFilter(project, { eutId: eut1.id, modeId: null }, true).length).toBe(3);
  });
});

describe('planFilterSync', () => {
  test('reports an empty EUT only on a whole-EUT switch', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'Empty' });
    const plan = planFilterSync(project, { eutId: eut.id, modeId: null }, true, null);
    expect(plan).toEqual({ openTestId: null, noticeEmptyEut: true });
    expect(planFilterSync(project, { eutId: eut.id, modeId: null }, false, null).noticeEmptyEut).toBe(false);
  });

  test('keeps the current test when the scope already holds it', () => {
    const { project, eut1, m1, t1 } = fixture();
    expect(planFilterSync(project, { eutId: eut1.id, modeId: m1.id }, false, t1))
      .toEqual({ openTestId: null, noticeEmptyEut: false });
  });

  test('opens the corresponding test, else the first test of the pool', () => {
    const { project, eut1, m1, m2, t1, t3 } = fixture();
    // Switching to Load opens the Load test with the same name.
    expect(planFilterSync(project, { eutId: eut1.id, modeId: m2.id }, false, t1).openTestId).toBe(t3.id);
    // No correspondence: the scope's first test opens.
    expect(planFilterSync(project, { eutId: eut1.id, modeId: m1.id }, false, t3).openTestId).toBe(t1.id);
    expect(planFilterSync(project, { eutId: eut1.id, modeId: m1.id }, false, null).openTestId).toBe(t1.id);
  });

  test('falls back to the EUT pool when the first mode has no tests', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'EUT' });
    const emptyFirst = addMode(project, eut.id, { name: 'Empty first' })!;
    const later = addMode(project, eut.id, { name: 'Later' })!;
    const t = addTest(project, { eutId: eut.id, modeId: later.id, name: 'Later test' })!;
    const plan = planFilterSync(project, { eutId: eut.id, modeId: emptyFirst.id }, true, null);
    expect(plan.openTestId).toBe(t.id);
  });
});

describe('openTestTarget', () => {
  test('an explicit view wins over the current view kind', () => {
    const { project, t1 } = fixture();
    planGraph(project, t1, 'horizontal', 'g-h');
    planGraph(project, t1, 'vertical', 'g-v');
    const target = openTestTarget(project, t1, 'vertical', 'horizontal');
    expect(target).toEqual({ view: 'horizontal', graphId: 'g-h' });
  });

  test('carries the current view kind into the new test category', () => {
    const { project, eut1, m1 } = fixture();
    const conducted = addTest(project, {
      eutId: eut1.id, modeId: m1.id, name: 'Mains',
      category: 'conducted', standard: 'CISPR 11 Class B',
      expectedPols: ['QP', 'AVG'],
    })!;
    planGraph(project, conducted, 'qp', 'g-qp');
    planGraph(project, conducted, 'avg', 'g-avg');
    const target = openTestTarget(project, conducted, 'vertical', null);
    expect(target).toEqual({ view: 'avg', graphId: 'g-avg' });
  });

  test('opens the test’s first planned lane when no view is carried over', () => {
    const { project, t1 } = fixture();
    t1.expectedPols = ['V', 'H'];
    planGraph(project, t1, 'vertical', 'g-v');
    planGraph(project, t1, 'horizontal', 'g-h');
    expect(openTestTarget(project, t1, null, null)).toEqual({ view: 'vertical', graphId: 'g-v' });
  });

  test('falls back to Ambient when no planned lane matches', () => {
    const { project, t1 } = fixture();
    t1.expectedPols = ['QP'];
    planGraph(project, t1, 'ambient', 'g-a');
    expect(openTestTarget(project, t1, null, null)).toEqual({ view: 'ambient', graphId: 'g-a' });
  });

  test('falls back to the first existing view when the target has no graph', () => {
    const { project, t1 } = fixture();
    t1.expectedPols = ['H', 'V'];
    planGraph(project, t1, 'horizontal', 'g-h');
    planGraph(project, t1, 'vertical', 'g-v');
    // Ambient has no graph, so the first lane with one opens.
    expect(openTestTarget(project, t1, null, 'ambient')).toEqual({ view: 'horizontal', graphId: 'g-h' });
  });

  test('returns a null graph when the test has no view graph at all', () => {
    const { project, t1 } = fixture();
    expect(openTestTarget(project, t1, 'vertical', null)).toEqual({ view: 'vertical', graphId: null });
  });
});
