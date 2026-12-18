import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import {
  addRunDefaultOperator,
  addRunDialogView,
  addRunRoles,
  addRunViewCheckboxId,
} from '../src/ui/tests-add-run';
import type { Graph, Project } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function fixture(options: { conducted?: boolean; expectedPols?: Array<'H' | 'V' | 'QP' | 'AVG'> } = {}) {
  const project = freshProject();
  const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' });
  const mode = addMode(project, eut.id, { name: 'Mode "idle"' })!;
  const test = addTest(project, options.conducted
    ? {
      eutId: eut.id, modeId: mode.id, name: 'Conducted Line', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
      expectedPols: options.expectedPols || [],
    }
    : {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      category: 'radiated', rangeMin: 30, rangeMax: 1000,
      expectedPols: options.expectedPols || ['H', 'V'],
    })!;
  return { project, test };
}

describe('Add-run dialog builder', () => {
  test('default operator prefers the open graph doc, then the shared doc, else empty', () => {
    const { project } = fixture();
    const graph = createGraphShape('g', 'G');

    expect(addRunDefaultOperator(project, graph)).toBe('');
    project.sharedDoc.operator = 'Grace';
    expect(addRunDefaultOperator(project, null)).toBe('Grace');
    graph.doc.operator = 'Ada';
    expect(addRunDefaultOperator(project, graph)).toBe('Ada');
  });

  test('role checkboxes follow the test lanes, with polarity ids and labels', () => {
    const { test } = fixture();
    expect(addRunRoles(test)).toEqual([
      { view: 'horizontal', checkboxId: 'tg-run-h', label: 'Horizontal' },
      { view: 'vertical', checkboxId: 'tg-run-v', label: 'Vertical' },
    ]);
    expect(addRunViewCheckboxId('horizontal')).toBe('tg-run-h');
    expect(addRunViewCheckboxId('vertical')).toBe('tg-run-v');
    expect(addRunViewCheckboxId('qp')).toBe('tg-run-qp');
    expect(addRunViewCheckboxId('avg')).toBe('tg-run-avg');
    expect(addRunViewCheckboxId('pk')).toBe('tg-run-pk');
    expect(addRunViewCheckboxId('ambient')).toBe('tg-run-ambient');
  });

  test('radiated dialog shows escaped path, prefilled operator and checked lanes', () => {
    const { project, test } = fixture();
    const graph: Graph = createGraphShape('g', 'G');
    graph.doc.operator = 'Ada & <Bob>';

    const view = addRunDialogView(project, test, graph);
    expect(view.title).toBe('Add run · Radiated <img>');
    expect(view.wide).toBe(true);
    expect(view.operator).toBe('Ada & <Bob>');
    expect(view.bodyHtml).toContain('EUT &lt;A&gt; / Mode &quot;idle&quot; / Radiated &lt;img&gt;');
    expect(view.bodyHtml).toContain('Checking Ambient adds its view to the test.');
    expect(view.bodyHtml).toContain('<input type="datetime-local" id="tg-run-date" value="2026-');
    expect(view.bodyHtml).toContain('<input id="tg-run-operator" value="Ada &amp; &lt;Bob&gt;">');
    expect(view.bodyHtml).toContain('<label><input type="checkbox" id="tg-run-h" checked> Horizontal</label>');
    expect(view.bodyHtml).toContain('<label><input type="checkbox" id="tg-run-v" checked> Vertical</label>');
    expect(view.bodyHtml).toContain('<label><input type="checkbox" id="tg-run-a"> Ambient</label>');
    expect(view.bodyHtml).not.toContain('id="tg-run-qp"');
    // The checkbox run is one named group (its caption is a plain span-like label otherwise).
    expect(view.bodyHtml).toContain('role="group" aria-labelledby="tg-run-views-label"');
    expect(view.bodyHtml).toContain('<label id="tg-run-views-label">Views measured in this run</label>');
    expect(view.actionsHtml).toContain('id="tg-run-cancel"');
    expect(view.actionsHtml).toContain('id="tg-run-create"');
  });

  test('conducted dialog checks the QP and Average lanes and keeps the shared operator', () => {
    const { project, test } = fixture({ conducted: true });
    project.sharedDoc.operator = 'Grace';

    const view = addRunDialogView(project, test, null);
    expect(view.operator).toBe('Grace');
    expect(view.bodyHtml).toContain('id="tg-run-operator" value="Grace"');
    expect(view.bodyHtml).toContain('<label><input type="checkbox" id="tg-run-qp" checked> QP</label>');
    expect(view.bodyHtml).toContain('<label><input type="checkbox" id="tg-run-avg" checked> Average</label>');
    expect(view.bodyHtml).not.toContain('id="tg-run-pk"');
    expect(view.bodyHtml).toContain('id="tg-run-a"');
  });

  test('explicit lane subset is respected in the dialog', () => {
    const { project, test } = fixture({ expectedPols: ['V'] });
    const view = addRunDialogView(project, test);
    expect(view.roles.map((r) => r.view)).toEqual(['vertical']);
    expect(view.bodyHtml).toContain('id="tg-run-v"');
    expect(view.bodyHtml).not.toContain('id="tg-run-h"');
  });

  test('no operator anywhere leaves the field empty', () => {
    const { project, test } = fixture();
    const view = addRunDialogView(project, test, createGraphShape('g', 'G'));
    expect(view.operator).toBe('');
    expect(view.bodyHtml).toContain('<input id="tg-run-operator" value="">');
  });
});
