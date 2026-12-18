import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape } from '../src/state/store';
import { addEut, addMode } from '../src/state/organizer-create';
import { createAddTestDraft } from '../src/ui/tests-add-test';
import {
  addTestDialogView,
  addTestScopeHtml,
  addTestSetupHtml,
} from '../src/ui/tests-add-test-markup';
import type { Project } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function projectWithEut() {
  const project = freshProject();
  const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' })!;
  const mode = addMode(project, eut.id, { name: 'Mode "idle"' })!;
  return { project, eut, mode };
}

describe('Add-test dialog markup builders', () => {
  test('step 1 offers the EUT/mode pickers, new fields and type cards', () => {
    const { project, eut, mode } = projectWithEut();
    const d = createAddTestDraft(null, { project, selectedEutId: eut.id, selectedModeId: mode.id });
    const html = addTestScopeHtml(d, project);
    expect(html).toContain('id="tg-add-eut"');
    expect(html).toContain('name="tg-add-type"');
    expect(html).toContain('data-tg-add-type="radiated"');
    expect(html).toContain('data-tg-add-type="conducted"');
    expect(html).toContain('id="tg-add-template"');
    expect(html).not.toContain('id="tg-add-eut-name"');
    expect(html).not.toContain('data-tg-add-conductor');
  });

  test('step 1 escapes names and opens the new-EUT fields for the placeholder EUT', () => {
    const { project } = projectWithEut();
    const d = createAddTestDraft(null, { project, selectedEutId: '__new__', selectedModeId: '__new__' });
    d.newEutName = 'EUT <script>';
    const html = addTestScopeHtml(d, project);
    expect(html).toContain('EUT &lt;A&gt;');
    expect(html).toContain('id="tg-add-eut-name"');
    expect(html).toContain('value="EUT &lt;script&gt;"');
    expect(html).toContain('id="tg-add-mode-name"');
    expect(html).not.toContain('EUT <script>');
  });

  test('step 1 shows conductors and per-view limits for a conducted draft', () => {
    const { project } = projectWithEut();
    const d = createAddTestDraft({ category: 'conducted' }, { project });
    d.template = 'cispr11b';
    d.limits = { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' };
    const html = addTestScopeHtml(d, project);
    expect(html).toContain('data-tg-add-conductor="L"');
    expect(html).toContain('data-tg-add-conductor="N"');
    expect(html).toContain('data-tg-add-conductor="PE"');
    expect(html).toContain('A test is one mains conductor');
    // Every checkbox group is a named group, not loose checkboxes beside an unlinked caption.
    expect(html).toContain('role="group" aria-labelledby="tg-add-conductors-label"');
    expect(html).toContain('<label id="tg-add-conductors-label">Conductors</label>');

    const setup = addTestSetupHtml(d, project);
    expect(setup).toContain('Limit per view');
    expect(setup).toContain('role="group" aria-labelledby="tg-add-limit-per-view-label"');
    expect(setup).toContain('<label id="tg-add-limit-per-view-label">Limit per view</label>');
    expect(setup).toContain('QP:');
    expect(setup).toContain('id="tg-add-antenna"');
    expect(setup).not.toContain('id="tg-add-distance"');
    expect(setup).toContain('data-tg-add-pol="QP"');
  });

  test('step 2 lists limits, keeps the chosen expected views and hides distance when conducted', () => {
    const { project, eut, mode } = projectWithEut();
    const d = createAddTestDraft({ rangeMin: 30, rangeMax: 1000, standard: 'CISPR 11' }, {
      project, selectedEutId: eut.id, selectedModeId: mode.id,
    });
    d.step = 2;
    d.expectedPols = ['H'];
    const html = addTestSetupHtml(d, project);
    expect(html).toContain('id="tg-add-range-min"');
    expect(html).toContain('value="30"');
    expect(html).toContain('id="tg-add-distance"');
    expect(html).toContain('id="tg-add-detector"');
    expect(html).toContain('<option value="QP" selected>QP</option>');
    expect(html).toContain('data-tg-add-pol="H" checked');
    expect(html).toContain('data-tg-add-pol="V"');
    expect(html).toContain('role="group" aria-labelledby="tg-add-expected-views-label"');
    expect(html).toContain('<label id="tg-add-expected-views-label">Expected views</label>');
    expect(html).toContain('EUT &lt;A&gt;');
  });

  test('dialog view names each step and its footer actions', () => {
    const { project, eut, mode } = projectWithEut();
    const d = createAddTestDraft(null, { project, selectedEutId: eut.id, selectedModeId: mode.id });
    const step1 = addTestDialogView(d, project);
    expect(step1.title).toBe('Add test · 1 of 2 · Scope');
    expect(step1.actionsHtml).toContain('id="tg-add-next"');
    expect(step1.wide).toBe(true);
    d.step = 2;
    const step2 = addTestDialogView(d, project);
    expect(step2.title).toBe('Add test · 2 of 2 · Setup');
    expect(step2.actionsHtml).toContain('id="tg-add-back"');
    expect(step2.actionsHtml).toContain('id="tg-add-create"');
    expect(step2.wide).toBe(true);
  });
});
