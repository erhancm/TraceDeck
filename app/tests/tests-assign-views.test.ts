import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun, assignGraphToView } from '../src/state/organizer-selection';
import {
  assignableViews,
  assignRunOptions,
  assignTestOptions,
  assignViewRoleOptions,
  assignViewsDialogView,
} from '../src/ui/tests-assign-views';
import type { Project } from '../src/types/project';

function freshProject(): Project {
  const project = normalizeProjectShape(new ProjectState().project);
  Object.keys(project.graphs).forEach((gid) => { delete project.graphs[gid]; });
  return project;
}

function fixture(options: { conducted?: boolean } = {}) {
  const project = freshProject();
  const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' });
  const mode = addMode(project, eut.id, { name: 'Mode "idle"' })!;
  const test = addTest(project, options.conducted
    ? {
      eutId: eut.id, modeId: mode.id, name: 'Conducted Line', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
      expectedPols: ['QP', 'AVG'],
    }
    : {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      category: 'radiated', rangeMin: 30, rangeMax: 1000, expectedPols: ['H', 'V'],
    })!;
  return { project, eut, mode, test };
}

function addGraph(project: Project, id: string, name: string, traces = 0): void {
  const g = createGraphShape(id, name);
  g.traces = Array.from({ length: traces }, (_, i) => ({
    id: id + '-t' + i, label: 'T' + i, borderColor: '#000', hidden: false,
    freqs: [30, 1000], amps: [40, 40],
  }));
  project.graphs[id] = g;
}

describe('Assign-views dialog builder', () => {
  test('unassigned views exclude assigned ones and keep project order', () => {
    const { project, test } = fixture();
    addGraph(project, 'g1', 'First');
    addGraph(project, 'g2', 'Second', 2);
    addGraph(project, 'g3', 'Third', 1);
    const run = addRun(project, test.id, { date: '2026-10-26T10:11:08.000Z' })!;
    assignGraphToView(project, 'g2', test.id, run.id, 'horizontal');

    expect(assignableViews(project).map((g) => g.id)).toEqual(['g1', 'g3']);
    expect(assignableViews(project)[1]).toEqual({ id: 'g3', name: 'Third', traceCount: 1 });
  });

  test('empty state disables Assign and points at every-view-filed', () => {
    const { project } = fixture();
    const view = assignViewsDialogView(project);
    expect(view.title).toBe('Assign existing views');
    expect(view.wide).toBe(true);
    expect(view.graphIds).toEqual([]);
    expect(view.bodyHtml).toContain('Every view already belongs to a test.');
    expect(view.actionsHtml).toContain('id="tg-assign-cancel"');
    expect(view.actionsHtml).toMatch(/id="tg-assign-go" disabled/);
  });

  test('rows escape names and show trace counts; Assign enables with views and tests', () => {
    const { project } = fixture();
    addGraph(project, 'g<1>', 'View <b>&"x"</b>', 3);
    const view = assignViewsDialogView(project);
    expect(view.graphIds).toEqual(['g<1>']);
    expect(view.bodyHtml).toContain('data-tg-assign-graph="g&lt;1&gt;"');
    expect(view.bodyHtml).toContain('<strong>View &lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;</strong>');
    expect(view.bodyHtml).toContain('3 traces');
    expect(view.bodyHtml).toContain('role="group" aria-label="Views without a test"');
    expect(view.actionsHtml).not.toMatch(/disabled/);
  });

  test('one trace reads singular and no tests keeps Assign disabled with guidance', () => {
    const project = freshProject();
    addGraph(project, 'g1', 'First', 1);
    const view = assignViewsDialogView(project);
    expect(view.bodyHtml).toContain('1 trace<');
    expect(view.bodyHtml).toContain('No tests — create one first');
    expect(assignTestOptions(project)).toBe('<option value="">No tests — create one first</option>');
    expect(view.actionsHtml).toMatch(/id="tg-assign-go" disabled/);
  });

  test('test options carry category label and escaped path', () => {
    const { project, test } = fixture();
    const options = assignTestOptions(project);
    expect(options).toContain('value="' + test.id + '"');
    expect(options).toContain('Radiated · EUT &lt;A&gt; / Mode &quot;idle&quot; / Radiated &lt;img&gt;');
    expect(options).not.toContain(' selected');
  });

  test('run options list "new run" then the test runs with dates and view counts', () => {
    const { project, test } = fixture();
    const other = addEut(project, { name: 'Other', serial: 'S2' });
    const otherMode = addMode(project, other.id, { name: 'M' })!;
    const otherTest = addTest(project, {
      eutId: other.id, modeId: otherMode.id, name: 'Other test', standard: 'CISPR 11',
      category: 'radiated', rangeMin: 30, rangeMax: 1000, expectedPols: ['H'],
    })!;
    addGraph(project, 'g1', 'First');
    addGraph(project, 'g2', 'Second');
    const run = addRun(project, test.id, { date: '2026-10-26T10:11:08.000Z' })!;
    assignGraphToView(project, 'g1', test.id, run.id, 'horizontal');
    addRun(project, otherTest.id, { date: '2026-10-27T10:11:08.000Z' });

    const options = assignRunOptions(project, test.id);
    expect(options).toContain('<option value="new">New run for these views</option>');
    expect(options).toContain('value="' + run.id + '" selected');
    expect(options).toContain('1 views');
    expect(options).not.toContain(otherTest.id);
    // No test chosen: only the "new run" option.
    expect(assignRunOptions(project, '')).toBe('<option value="new">New run for these views</option>');
  });

  test('view-role options follow the test lanes and keep the current choice', () => {
    const { test } = fixture({ conducted: true });
    const options = assignViewRoleOptions(test, 'avg');
    expect(options).toContain('<option value="auto">Auto from polarity / name</option>');
    expect(options).toContain('<option value="qp">QP</option>');
    expect(options).toContain('<option value="avg" selected>Average</option>');
    expect(options).toContain('<option value="ambient">Ambient</option>');
    expect(options.indexOf('value="qp"')).toBeLessThan(options.indexOf('value="avg"'));
    expect(options.indexOf('value="avg"')).toBeLessThan(options.indexOf('value="ambient"'));

    const radiated = fixture().test;
    expect(assignViewRoleOptions(radiated, 'auto')).toContain('<option value="auto" selected>');
    expect(assignViewRoleOptions(radiated, 'auto')).toContain('<option value="vertical">Vertical</option>');
    // No test: the static default set (H/V + ambient).
    const fallback = assignViewRoleOptions(null, 'vertical');
    expect(fallback).toContain('<option value="horizontal">Horizontal</option>');
    expect(fallback).toContain('<option value="vertical" selected>Vertical</option>');
    expect(fallback).toContain('<option value="ambient">Ambient</option>');
  });

  test('dialog preselects the first test\'s runs and lanes', () => {
    const { project, test } = fixture();
    addGraph(project, 'g1', 'First');
    const run = addRun(project, test.id, { date: '2026-10-26T10:11:08.000Z' })!;
    const view = assignViewsDialogView(project);
    expect(view.bodyHtml).toContain('id="tg-assign-test"');
    expect(view.bodyHtml).toContain('id="tg-assign-run"');
    expect(view.bodyHtml).toContain('value="' + run.id + '" selected');
    expect(view.bodyHtml).toContain('id="tg-assign-view"');
    expect(view.bodyHtml).toContain('<option value="auto" selected>Auto from polarity / name</option>');
  });
});
