import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { testsManageDialogView, testsRunsDialogView } from '../src/ui/tests-dialogs';
import { testsWhen } from '../src/ui/tests-card';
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
  addRun(project, test.id, { views: { [view]: id }, date: '2026-10-26T10:11:08.000Z' });
  return g;
}

function fixture() {
  const project = freshProject();
  const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' });
  const mode = addMode(project, eut.id, { name: 'Mode "idle"', condition: 'Standby & idle' })!;
  const test = addTest(project, {
    eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
    rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H'],
    notes: 'Check <cable>',
  })!;
  return { project, eut, mode, test };
}

describe('Manage tests dialog builder', () => {
  test('empty project shows totals, guidance and footer actions', () => {
    const view = testsManageDialogView(freshProject(), { euts: {}, modes: {} });
    expect(view.title).toBe('Manage tests');
    expect(view.wide).toBe(true);
    expect(view.bodyHtml).toContain('No EUTs yet. Add one from + Add test.');
    expect(view.bodyHtml).toContain('<span><strong>0</strong> EUTs</span>');
    expect(view.bodyHtml).toContain('<span><strong>0</strong> operating modes</span>');
    expect(view.bodyHtml).toContain('<span><strong>0</strong> tests</span>');
    expect(view.bodyHtml).toContain('<span><strong>0</strong> runs</span>');
    expect(view.bodyHtml).toContain('<span><strong>0</strong> filed views</span>');
    expect(view.actionsHtml).toContain('id="tg-manage-assign"');
    expect(view.actionsHtml).toContain('id="tg-manage-done"');
  });

  test('tree escapes names, marks folded nodes and shows category, comment and counts', () => {
    const { project, eut, mode, test } = fixture();
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);

    const view = testsManageDialogView(project, { euts: {}, modes: {} });
    expect(view.bodyHtml).toContain('EUT &lt;A&gt;');
    expect(view.bodyHtml).toContain('Mode &quot;idle&quot;');
    expect(view.bodyHtml).toContain('title="Standby &amp; idle"');
    expect(view.bodyHtml).toContain('Radiated &lt;img&gt;');
    expect(view.bodyHtml).toContain('class="tg-cat tg-cat-radiated"');
    expect(view.bodyHtml).toContain('CISPR 11 · 1 run · 1 view');
    expect(view.bodyHtml).toContain('Check &lt;cable&gt;');
    expect(view.bodyHtml).toContain('data-collapsed="false"');
    expect(view.bodyHtml).toContain('data-tg-add-test="' + mode.id + '"');
    expect(view.bodyHtml).toContain('data-tg-add-mode="' + eut.id + '"');

    const folded = testsManageDialogView(project, { euts: { [eut.id]: true }, modes: { [mode.id]: true } });
    expect(folded.bodyHtml).toContain('data-tg-manage-node="eut" data-id="' + eut.id + '" data-collapsed="true"');
    expect(folded.bodyHtml).toContain('aria-expanded="false"');
    expect(folded.bodyHtml).toContain('title="Expand this EUT"');
    expect(folded.bodyHtml).toContain('title="Expand this operating mode"');
  });

  test('row controls name the EUT, mode or test they belong to', () => {
    const { project, eut, mode, test } = fixture();
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);
    const view = testsManageDialogView(project, { euts: {}, modes: {} });
    // EUT row: fold toggle, rename field, ↑/↓/✕ and the mode footer button.
    expect(view.bodyHtml).toContain('aria-label="Collapse this EUT: EUT &lt;A&gt;"');
    expect(view.bodyHtml).toContain('aria-label="EUT name: EUT &lt;A&gt;"');
    expect(view.bodyHtml).toContain('aria-label="Move EUT EUT &lt;A&gt; up"');
    expect(view.bodyHtml).toContain('aria-label="Move EUT EUT &lt;A&gt; down"');
    expect(view.bodyHtml).toContain('aria-label="Delete EUT EUT &lt;A&gt;"');
    expect(view.bodyHtml).toContain('aria-label="Add an operating mode to EUT &lt;A&gt;"');
    // Mode row: the fold toggle points at its own subtree with aria-controls.
    expect(view.bodyHtml).toContain('aria-controls="tg-manage-mode-' + mode.id + '"');
    expect(view.bodyHtml).toContain('id="tg-manage-mode-' + mode.id + '"');
    expect(view.bodyHtml).toContain('aria-label="Collapse this operating mode: Mode &quot;idle&quot;"');
    expect(view.bodyHtml).toContain('aria-label="Mode name: Mode &quot;idle&quot;"');
    expect(view.bodyHtml).toContain('aria-label="Move mode Mode &quot;idle&quot; up"');
    expect(view.bodyHtml).toContain('aria-label="Delete operating mode Mode &quot;idle&quot;"');
    expect(view.bodyHtml).toContain('aria-label="Add a test to Mode &quot;idle&quot;"');
    // Test row: rename, arrows, delete and the comment button carry the test name.
    expect(view.bodyHtml).toContain('aria-label="Test name: Radiated &lt;img&gt;"');
    expect(view.bodyHtml).toContain('aria-label="Move test Radiated &lt;img&gt; up"');
    expect(view.bodyHtml).toContain('aria-label="Move test Radiated &lt;img&gt; down"');
    expect(view.bodyHtml).toContain('aria-label="Delete test Radiated &lt;img&gt;"');
    expect(view.bodyHtml).toContain('aria-label="Comment on Radiated &lt;img&gt;: Check &lt;cable&gt;"');

    // A test without a note offers to add one, and still names the test.
    project.tests![test.id].notes = '';
    const plain = testsManageDialogView(project, { euts: {}, modes: {} });
    expect(plain.bodyHtml).toContain('aria-label="Add a comment to Radiated &lt;img&gt;"');

    const folded = testsManageDialogView(project, { euts: { [eut.id]: true }, modes: { [mode.id]: true } });
    expect(folded.bodyHtml).toContain('aria-label="Expand this EUT: EUT &lt;A&gt;"');
    expect(folded.bodyHtml).toContain('aria-label="Expand this operating mode: Mode &quot;idle&quot;"');
  });

  test('mode and EUT without tests show the empty rows', () => {
    const { project, eut, mode } = fixture();
    project.tests = {};
    project.runs = {};
    project.graphs = {};
    const view = testsManageDialogView(project, { euts: {}, modes: {} });
    expect(view.bodyHtml).toContain('No tests in this mode yet — the + Test row below adds one.');
    expect(view.bodyHtml).toContain('data-tg-add-test="' + mode.id + '"');
    expect(view.bodyHtml).toContain('0 tests');

    project.modes = {};
    const noModes = testsManageDialogView(project, { euts: {}, modes: {} });
    expect(noModes.bodyHtml).toContain('No modes.');
    expect(noModes.bodyHtml).toContain('data-tg-add-mode="' + eut.id + '"');
  });

  test('conducted test shows its conductor label', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'EUT', serial: '' });
    const mode = addMode(project, eut.id, { name: 'Mode' })!;
    addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Mains', standard: 'CISPR 32',
      rangeMin: 150, rangeMax: 30000, category: 'conducted', conductor: 'N',
    });
    const view = testsManageDialogView(project, { euts: {}, modes: {} });
    expect(view.bodyHtml).toContain('tg-cat-conducted');
    expect(view.bodyHtml).toContain('Neutral');
    expect(view.bodyHtml).toContain('Test type: Conducted · Neutral');
  });
});

describe('Runs dialog builder', () => {
  test('returns null without a current test', () => {
    expect(testsRunsDialogView(freshProject(), null)).toBeNull();
  });

  test('test with no runs explains how to start one', () => {
    const { project, test } = fixture();
    const view = testsRunsDialogView(project, test)!;
    expect(view.title).toBe('Runs · Radiated <img>');
    expect(view.bodyHtml).toContain('EUT &lt;A&gt; / Mode &quot;idle&quot; / Radiated &lt;img&gt; · 0 runs.');
    expect(view.bodyHtml).toContain('No runs yet. Add one, then import its traces.');
    expect(view.actionsHtml).toContain('id="tg-runs-add"');
    expect(view.wide).toBe(true);
  });

  test('run rows carry date, operator, views and per-view status', () => {
    const { project, test } = fixture();
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);
    const run = Object.values(project.runs!)[0];
    run.operator = 'Ada <op>';

    const view = testsRunsDialogView(project, test)!;
    expect(view.bodyHtml).toContain('1 run.');
    expect(view.bodyHtml).toContain('Horizontal');
    expect(view.bodyHtml).toContain(' · Ada &lt;op&gt;');
    expect(view.bodyHtml).toContain('Horizontal: + 20.0');
    expect(view.bodyHtml).toContain('data-tg-load-run="' + run.id + '"');
    expect(view.bodyHtml).toContain('data-tg-del-run="' + run.id + '"');
    // The two row buttons repeat for every run, so each names the run it acts on.
    expect(view.bodyHtml).toContain('aria-label="Load run ' + testsWhen(run.date) + '"');
    expect(view.bodyHtml).toContain('aria-label="Delete run ' + testsWhen(run.date) + '"');
  });
});
