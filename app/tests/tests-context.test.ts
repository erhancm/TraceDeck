import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { testsContextStripView } from '../src/ui/tests-context';
import type { Graph, Project, TestRecord, ViewKind } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function withLimitGraph(project: Project, id: string, test: TestRecord, view: ViewKind, amp: number): Graph {
  const g = createGraphShape(id, id);
  g.traces = [{
    id: id + '-t', label: 'Trace', borderColor: '#000', hidden: false,
    freqs: [30, 1000], amps: [amp, amp],
  }];
  g.limits = {
    'limit-l': { label: 'Limit 60', defaultChecked: true, data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] },
  };
  project.graphs[id] = g;
  addRun(project, test.id, { views: { [view]: id }, date: '2026-10-26T10:11:08.000Z', operator: 'Ada' });
  return g;
}

describe('tests context strip view model', () => {
  test('no graph: unassigned crumb, disabled picker, blank pill and hidden Runs button', () => {
    const view = testsContextStripView(freshProject(), null);
    expect(view.crumbHtml).toBe('Unassigned view <span class="tg-crumb-muted">· </span>');
    expect(view.crumbTitle).toBe('This view is not attached to a test. Use the Tests card or Manage → Assign existing views.');
    expect(view.runSelectHtml).toBe('<option value="">—</option>');
    expect(view.runSelectDisabled).toBe(true);
    expect(view.pillClass).toBe('tg-pill');
    expect(view.pillText).toBe('');
    expect(view.pillShortText).toBe('');
    expect(view.pillTitle).toBeNull();
    expect(view.runsButtonDisplay).toBe('none');
  });

  test('assigned graph shows the escaped path, selected run and pass pill', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' });
    const mode = addMode(project, eut.id, { name: 'Mode "idle"' })!;
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H'],
    })!;
    const graph = withLimitGraph(project, 'g-h', test, 'horizontal', 40);
    const run = Object.values(project.runs!)[0];

    const view = testsContextStripView(project, graph);
    expect(view.crumbHtml).toContain('EUT &lt;A&gt; <span class="tg-crumb-muted">/</span> Mode &quot;idle&quot; <span class="tg-crumb-muted">/</span> Radiated &lt;img&gt;');
    expect(view.crumbHtml).toContain('<span class="tg-crumb-muted">· Horizontal</span>');
    expect(view.crumbTitle).toBe('EUT <A> / Mode "idle" / Radiated <img> / Horizontal');
    expect(view.runSelectHtml).toContain('<option value="' + run.id + '" selected>');
    expect(view.runSelectHtml).toContain(' · H · Ada</option>');
    expect(view.runSelectHtml).not.toContain('No run (planned view)');
    expect(view.runSelectDisabled).toBe(false);
    expect(view.pillClass).toBe('tg-pill tg-pass');
    expect(view.pillText).toBe('✓ Pass · +20.0 dB');
    expect(view.pillShortText).toBe('✓ Pass +20.0 dB');
    expect(view.pillTitle).toBe('1 trace on this view');
    expect(view.runsButtonDisplay).toBe('');
  });

  test('unassigned graph keeps the graph name and evaluates its own traces', () => {
    const project = freshProject();
    const graph = createGraphShape('loose', 'Loose <x>');
    graph.traces = [{
      id: 't', label: 'T', borderColor: '#000', hidden: false, freqs: [30, 1000], amps: [40, 40],
    }];
    project.graphs.loose = graph;

    const view = testsContextStripView(project, graph);
    expect(view.crumbHtml).toBe('Unassigned view <span class="tg-crumb-muted">· Loose &lt;x&gt;</span>');
    expect(view.crumbTitle).toBe('This view is not attached to a test. Use the Tests card or Manage → Assign existing views.');
    expect(view.runSelectHtml).toBe('<option value="">—</option>');
    expect(view.runSelectDisabled).toBe(true);
    expect(view.pillClass).toBe('tg-pill tg-pending');
    expect(view.pillText).toBe('◔ Measured · no checked limit');
    expect(view.pillShortText).toBe('◔ No limit');
    expect(view.pillTitle).toBe('1 trace on this view');
    expect(view.runsButtonDisplay).toBe('none');
  });

  test('planned view offers No run; an orphaned run id shows Run missing', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'EUT', serial: '' });
    const mode = addMode(project, eut.id, { name: 'Mode' })!;
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Test', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H'],
    })!;
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);

    const planned = { ...project.graphs['g-h'], runId: undefined };
    const plannedView = testsContextStripView(project, planned);
    expect(plannedView.runSelectHtml).toContain('<option value="" selected>No run (planned view)</option>');
    expect(plannedView.runSelectHtml).toContain(' · H · Ada</option>');

    const orphan = { ...project.graphs['g-h'], runId: 'gone', viewKind: 'vertical' as const };
    const orphanView = testsContextStripView(project, orphan);
    expect(orphanView.runSelectHtml).toContain('<option value="gone" selected>Run missing</option>');
    expect(orphanView.runSelectDisabled).toBe(false);
  });
});
