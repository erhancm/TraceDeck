import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { planLegacyMigration } from '../src/state/organizer-migration';
import type { MigrationPlan } from '../src/state/organizer-migration';
import { organizeDialogView, organizeGroupHtml } from '../src/ui/tests-organize';
import type { Project } from '../src/types/project';

function freshProject(): Project {
  const project = normalizeProjectShape(new ProjectState().project);
  Object.keys(project.graphs).forEach((gid) => { delete project.graphs[gid]; });
  return project;
}

function group(patch: Partial<MigrationPlan['groups'][number]> = {}): MigrationPlan['groups'][number] {
  return {
    eutName: 'Oven',
    modeName: 'Cooking',
    category: 'radiated',
    standard: 'CISPR 11',
    testName: 'CISPR 11',
    rangeMin: 30,
    rangeMax: 1000,
    runs: [{ views: { horizontal: 'g1', vertical: 'g2' }, date: '2026-12-17T00:00:00.000Z', operator: '' }],
    graphIds: ['g1', 'g2'],
    ...patch,
  };
}

describe('Organize dialog builder', () => {
  test('group rows show escaped names, range and run/view counts', () => {
    const html = organizeGroupHtml(group({
      eutName: 'Oven <A>', modeName: 'Mode "hot"', testName: 'Test & <b>',
      runs: [
        { views: { horizontal: 'g1', vertical: 'g2' }, date: '', operator: '' },
        { views: { ambient: 'g3' }, date: '', operator: '' },
      ],
    }));
    expect(html).toContain('<strong>Oven &lt;A&gt; / Mode &quot;hot&quot; / Test &amp; &lt;b&gt;</strong>');
    expect(html).toContain('CISPR 11 · 30–1000 MHz · 2 runs · 3 views</span>');
  });

  test('one run and one view read singular', () => {
    const html = organizeGroupHtml(group({
      runs: [{ views: { horizontal: 'g1' }, date: '', operator: '' }],
    }));
    expect(html).toContain('1 run · 1 view</span>');
  });

  test('dialog previews every group and enables Create organization', () => {
    const project = freshProject();
    const view = organizeDialogView(project, {
      groups: [group(), group({ eutName: 'Second', testName: 'Second test' })],
      unassignedGraphIds: [],
    });
    expect(view.title).toBe('Organize existing views');
    expect(view.wide).toBe(true);
    expect(view.groupCount).toBe(2);
    expect(view.bodyHtml).toContain('<div class="tg-migration-list">');
    expect(view.bodyHtml).toContain('Nothing is moved or deleted');
    expect(view.bodyHtml).toContain('Second test</strong>');
    expect(view.bodyHtml).not.toContain('tg-empty');
    expect(view.bodyHtml).not.toContain('cannot be classified');
    expect(view.actionsHtml).toContain('id="tg-organize-cancel"');
    expect(view.actionsHtml).not.toMatch(/disabled/);
  });

  test('nothing to group shows the manual fallback and disables Create', () => {
    const project = freshProject();
    const view = organizeDialogView(project, { groups: [], unassignedGraphIds: [] });
    expect(view.groupCount).toBe(0);
    expect(view.bodyHtml).toContain('No graphs could be grouped automatically. Use Manage → Assign existing views to do it by hand.');
    expect(view.bodyHtml).not.toContain('tg-migration-list');
    expect(view.actionsHtml).toMatch(/id="tg-organize-go" disabled/);
  });

  test('unassigned views are named (escaped) and unknown ids fall back to the id', () => {
    const project = freshProject();
    const g = createGraphShape('kept', 'Kept <img>', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    project.graphs['kept'] = g;
    const view = organizeDialogView(project, { groups: [], unassignedGraphIds: ['kept', 'ghost'] });
    expect(view.bodyHtml).toContain('2 views cannot be classified automatically and will stay unassigned: Kept &lt;img&gt;, ghost.');
    expect(view.actionsHtml).toMatch(/id="tg-organize-go" disabled/);
  });

  test('one unassigned view reads singular and leaves groups enabled', () => {
    const project = freshProject();
    const view = organizeDialogView(project, { groups: [group()], unassignedGraphIds: ['ghost'] });
    expect(view.bodyHtml).toContain('1 view cannot be classified automatically');
    expect(view.actionsHtml).not.toMatch(/disabled/);
  });

  test('a real legacy migration plan renders its inferred group', () => {
    const project = freshProject();
    const h = createGraphShape('legacy-h', '[H] CISPR 11', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    h.doc.eut = 'Legacy <EUT>';
    h.doc.operatingMode = 'Cooking';
    h.doc.polarity = 'H';
    const v = createGraphShape('legacy-v', '[V] CISPR 11', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    v.doc.eut = 'Legacy <EUT>';
    v.doc.operatingMode = 'Cooking';
    v.doc.polarity = 'V';
    project.graphs['legacy-h'] = h;
    project.graphs['legacy-v'] = v;

    const plan = planLegacyMigration(project);
    const view = organizeDialogView(project, plan);
    expect(view.groupCount).toBe(1);
    expect(view.bodyHtml).toContain('Legacy &lt;EUT&gt; / Cooking / CISPR 11</strong>');
    expect(view.bodyHtml).toContain('1 run · 2 views</span>');
  });
});
