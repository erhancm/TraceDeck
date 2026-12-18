import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape } from '../src/state/store';
import { addEut, addMode } from '../src/state/organizer-create';
import {
  addTestCreatePlan,
  addTestDialogRoles,
  addTestStep1Error,
  applyAddTestCategory,
  applyAddTestNextDefaults,
  createAddTestDraft,
  normalizeAddTestExpectedPols,
} from '../src/ui/tests-add-test';
import type { Project } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function draftFor(prefill?: Parameters<typeof createAddTestDraft>[0], project = freshProject()) {
  return createAddTestDraft(prefill, { project, selectedEutId: 'eut_sel', selectedModeId: 'mode_sel' });
}

describe('Add-test draft builder', () => {
  test('opens a radiated draft with the default range, template and roles', () => {
    const d = draftFor();
    expect(d.step).toBe(1);
    expect(d.category).toBe('radiated');
    expect(d.template).toBe('custom');
    expect(d.eutId).toBe('eut_sel');
    expect(d.modeId).toBe('mode_sel');
    expect(d.rangeMin).toBe(30);
    expect(d.rangeMax).toBe(1000);
    expect(d.detector).toBe('QP');
    expect(d.lanes).toEqual(['horizontal', 'vertical']);
    expect(d.conductors).toEqual([]);
    expect(d.expectedPols).toEqual(['H', 'V']);
    expect(d.notes).toBe('');
  });

  test('infers conducted from a mains-band prefill and keeps its conductors and template', () => {
    const d = draftFor({ standard: 'CISPR 11 Class B (CE)', rangeMin: 0.15, rangeMax: 30 });
    expect(d.category).toBe('conducted');
    expect(d.template).toBe('custom');
    expect(d.lanes).toEqual(['qp', 'avg']);
    expect(d.conductors).toEqual(['L', 'N']);
    expect(d.expectedPols).toEqual(['QP', 'AVG']);
  });

  test('resolves existing EUT/mode ids and falls back to __new__ for unknown ones', () => {
    const project = freshProject();
    const eut = addEut(project, { name: 'Oven' });
    const mode = addMode(project, eut.id, { name: 'Bake' })!;
    const known = draftFor({ eutId: eut.id, modeId: mode.id }, project);
    expect(known.eutId).toBe(eut.id);
    expect(known.modeId).toBe(mode.id);
    const unknown = draftFor({ eutId: 'missing', modeId: 'missing' }, project);
    expect(unknown.eutId).toBe('eut_sel');
    expect(unknown.modeId).toBe('mode_sel');
  });

  test('DO-160G prefill selects its preset and carries expected polarities', () => {
    const d = draftFor({
      standard: 'DO-160G Cat H',
      name: 'DO-160G Cat H',
      rangeMin: 30,
      rangeMax: 6000,
      expectedPols: ['H'],
    });
    expect(d.template).toBe('do160g');
    expect(d.lanes).toEqual(['horizontal', 'vertical']);
    expect(d.expectedPols).toEqual(['H']);
    expect(d.standard).toBe('DO-160G Cat H');
  });

  test('role list follows the category, default views for conducted', () => {
    expect(addTestDialogRoles('radiated')).toEqual(['horizontal', 'vertical']);
    expect(addTestDialogRoles('conducted')).toEqual(['qp', 'avg']);
  });

  test('normalizes expected polarities to the category when invalid', () => {
    const d = draftFor();
    d.expectedPols = ['QP' as never];
    normalizeAddTestExpectedPols(d);
    expect(d.expectedPols).toEqual(['H', 'V']);
    d.expectedPols = ['H'];
    normalizeAddTestExpectedPols(d);
    expect(d.expectedPols).toEqual(['H']);
  });
});

describe('Add-test step transitions', () => {
  test('blocks step 1 when the new EUT or mode has no name', () => {
    const d = draftFor();
    d.eutId = '__new__';
    expect(addTestStep1Error(d)).toBe('Give the new EUT a name.');
    d.newEutName = 'Oven';
    expect(addTestStep1Error(d)).toBeNull();
    d.eutId = 'eut_sel';
    d.modeId = '__new__';
    expect(addTestStep1Error(d)).toBe('Give the new operating mode a name.');
    d.newModeName = 'Bake';
    expect(addTestStep1Error(d)).toBeNull();
  });

  test('blocks step 1 when an existing EUT or mode is not chosen', () => {
    const d = draftFor();
    d.eutId = '';
    expect(addTestStep1Error(d)).toBe('Choose an EUT.');
    d.eutId = 'eut_sel';
    d.modeId = '';
    expect(addTestStep1Error(d)).toBe('Choose an operating mode.');
  });

  test('Next applies the selected template without overwriting a custom name', () => {
    const d = draftFor();
    d.template = 'cispr11b';
    applyAddTestNextDefaults(d);
    expect(d.name).toBe('CISPR 11 Class B (3 m)');
    expect(d.standard).toBe('CISPR 11 Class B (3 m)');
    expect(d.rangeMin).toBe(30);
    expect(d.rangeMax).toBe(1000);
    expect(d.detector).toBe('QP');
    expect(d.limitKey).toBe('limit-cispr11-b-3m');

    const named = draftFor({ name: 'Chamber 2' });
    named.template = 'cispr11b';
    applyAddTestNextDefaults(named);
    expect(named.name).toBe('Chamber 2');
  });

  test('Next keeps a custom draft blank and fills the category polarities', () => {
    const d = draftFor();
    d.name = '  ';
    d.expectedPols = [];
    applyAddTestNextDefaults(d);
    expect(d.name).toBe('Test');
    expect(d.standard).toBe('');
    expect(d.expectedPols).toEqual(['H', 'V']);
  });

  test('switching the test type resets the template and roles', () => {
    const d = draftFor();
    applyAddTestCategory(d, 'conducted');
    expect(d.category).toBe('conducted');
    expect(d.template).toBe('cispr11b');
    expect(d.rangeMin).toBe(0.15);
    expect(d.rangeMax).toBe(30);
    expect(d.lanes).toEqual(['qp', 'avg']);
    expect(d.expectedPols).toEqual(['QP', 'AVG']);
    expect(d.conductors).toEqual(['L', 'N']);
  });
});

describe('Add-test creation plan', () => {
  test('requires at least one valid expected view', () => {
    const d = draftFor();
    d.expectedPols = ['QP' as never];
    const plan = addTestCreatePlan(d);
    expect(plan.error).toBe('Choose at least one expected view.');
    expect(plan.entries).toEqual([]);
  });

  test('radiated draft yields one test with no conductor and no lane limits', () => {
    const d = draftFor({ name: 'Radiated sweep' });
    d.expectedPols = ['H', 'V', 'QP' as never];
    const plan = addTestCreatePlan(d);
    expect(plan.error).toBeNull();
    expect(plan.expected).toEqual(['H', 'V']);
    expect(plan.entries).toEqual([{ name: 'Radiated sweep', limitKeys: {} }]);
  });

  test('conducted draft yields one test per conductor with the lane limits copied', () => {
    const d = draftFor();
    applyAddTestCategory(d, 'conducted');
    d.name = 'Mains';
    d.conductors = ['L', 'PE'];
    const plan = addTestCreatePlan(d);
    expect(plan.error).toBeNull();
    expect(plan.entries).toEqual([
      {
        name: 'Mains · Line',
        conductor: 'L',
        limitKeys: { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' },
      },
      {
        name: 'Mains · Protective earth',
        conductor: 'PE',
        limitKeys: { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' },
      },
    ]);
  });

  test('conducted draft defaults to Line when no conductor is ticked', () => {
    const d = draftFor({ standard: 'CISPR 11 Class B (CE)', rangeMin: 0.15, rangeMax: 30, name: 'Mains' });
    d.conductors = [];
    const plan = addTestCreatePlan(d);
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0].name).toBe('Mains · Line');
    expect(plan.entries[0].conductor).toBe('L');
  });
});
