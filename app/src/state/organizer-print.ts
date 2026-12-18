// Print and report helpers for the EUT -> mode -> test -> run organizer: scope fields
// resolved from records, the graph as a report page should see it, and the graph ids a
// "Print All" prints.
//
// Extracted from organizer.ts (item 018) to keep that module under the megafile limit.
// This module depends on organizer.ts for the reader helpers; organizer.ts does not
// import it back, so there is no cycle.

import type { Project, Graph, EmissionCategory, TestRecord, ViewKind } from '../types/project';
import { CONDUCTOR_LABELS, categoryLabel, categoryUnit, isConductor } from '../core/emission';
import { graphCategory, rangeLabel, testCategory, testViewOrder } from './organizer-views';
import {
  VIEW_LABELS,
  VIEW_SHORT,
  ensureOrganizer,
  isOrganized,
  scopeForGraph,
  sortedEuts,
  modesForEut,
  testsForMode,
} from './organizer';
import { testViewGraphId } from './organizer-selection';

export interface GraphScopeFields {
  testName: string;
  category: EmissionCategory;
  categoryLabel: string;
  unit: string;
  standard: string;
  range: string;
  eutName: string;
  modeName: string;
  runDate: string;
  viewLabel: string;
  polarity: string;
}

export function scopeFieldsForGraph(project: Project, graph: Graph): GraphScopeFields {
  const { test, run, mode, eut } = scopeForGraph(project, graph);
  const category = graphCategory(project, graph);
  return {
    testName: test ? test.name : '',
    category,
    categoryLabel: categoryLabel(category),
    unit: categoryUnit(category),
    standard: test ? test.standard : '',
    range: test ? rangeLabel(test) : '',
    eutName: eut ? eut.name : '',
    modeName: mode ? mode.name : '',
    runDate: run ? run.date : '',
    viewLabel: graph.viewKind ? VIEW_LABELS[graph.viewKind] : '',
    polarity: graph.viewKind && graph.viewKind !== 'ambient' ? VIEW_SHORT[graph.viewKind] : '',
  };
}

/**
 * The text a view's "Polarity" field prints. For a conducted test the polarity is the
 * mains conductor the test measures, not the detector lane the view shows; a radiated
 * view prints its antenna polarisation.
 */
function viewPolarityText(test: TestRecord | null, view: ViewKind): string {
  if (view === 'ambient') return 'Ambient';
  if (test && testCategory(test) === 'conducted') {
    return isConductor(test.conductor) ? CONDUCTOR_LABELS[test.conductor] : '';
  }
  return VIEW_SHORT[view] || '';
}

/** Copy the record values a graph has no local text for into its doc, so panels show scope. */
export function syncGraphScopeFields(project: Project, graphId: string): void {
  const graph = project.graphs[graphId];
  if (!graph || !graph.doc) return;
  const { test, run, mode, eut } = scopeForGraph(project, graph);
  const doc = graph.doc;
  const setIfEmpty = (key: string, value: string) => {
    if (!value) return;
    const current = doc[key];
    if (typeof current !== 'string' || current === '') doc[key] = value;
  };
  if (eut) {
    setIfEmpty('eut', eut.name);
    setIfEmpty('serialNumber', eut.serial);
    setIfEmpty('equipmentId', eut.model || eut.serial);
    setIfEmpty('client', eut.customer);
  }
  if (mode) {
    setIfEmpty('operatingMode', mode.name);
    setIfEmpty('operationCondition', mode.condition);
  }
  if (run) {
    setIfEmpty('operator', run.operator);
  }
  if (graph.viewKind) {
    doc.polarity = viewPolarityText(test, graph.viewKind);
  }
  if (test) {
    if (!graph.doc.notes && test.notes) graph.doc.notes = test.notes;
  }
}

/**
 * The graph as a report should see it: scope metadata resolved from records (canonical
 * per the plan), test/standard/run fields added as printed custom fields, and a name
 * that says which EUT/mode/test/view the page is.
 */
export function printGraphView(project: Project, graph: Graph): Graph {
  const { test, run, mode, eut } = scopeForGraph(project, graph);
  if (!test) return graph;
  const doc = Object.assign({}, graph.doc, { customFields: Object.assign({}, graph.doc.customFields) });
  if (eut) {
    doc.eut = eut.name;
    if (eut.serial) doc.serialNumber = eut.serial;
    if (eut.customer) doc.client = eut.customer;
  }
  if (mode) {
    doc.operatingMode = mode.name;
    if (mode.condition) doc.operationCondition = mode.condition;
  }
  if (run && run.operator) doc.operator = run.operator;
  if (graph.viewKind) {
    doc.polarity = viewPolarityText(test, graph.viewKind);
  }
  doc.customFields = Object.assign({}, doc.customFields, {
    Test: test.name,
    Category: categoryLabel(test.category),
    Standard: test.standard || '',
    'Test range': rangeLabel(test),
  });
  if (run) {
    doc.customFields['Run date'] = run.date ? new Date(run.date).toLocaleDateString() : '';
    if (run.operator) doc.customFields.Operator = run.operator;
  }
  if (graph.viewKind) doc.customFields.View = VIEW_LABELS[graph.viewKind];
  Object.keys(doc.customFields).forEach((key) => {
    if (!doc.customFields[key]) delete doc.customFields[key];
  });
  const name = [eut ? eut.name : '', mode ? mode.name : '', test.name, graph.viewKind ? VIEW_LABELS[graph.viewKind] : '']
    .filter(Boolean)
    .join(' / ');
  return Object.assign({}, graph, { doc, name: name || graph.name });
}

/**
 * Graph ids a "Print All" should print, in EUT -> mode -> test -> run-view order. Old
 * projects still print every tab in tab order; organized ones print the current run of
 * each view plus unassigned views, never historical runs.
 */
export function printGraphIds(project: Project): string[] {
  ensureOrganizer(project);
  if (!isOrganized(project)) return Object.keys(project.graphs);
  const out: string[] = [];
  sortedEuts(project).forEach((eut) => {
    modesForEut(project, eut.id).forEach((mode) => {
      testsForMode(project, mode.id).forEach((test) => {
        testViewOrder(test).forEach((view) => {
          const gid = testViewGraphId(project, test, view);
          if (gid && !out.includes(gid) && project.graphs[gid].traces.length > 0) out.push(gid);
        });
      });
    });
  });
  Object.keys(project.graphs).forEach((id) => {
    const g = project.graphs[id];
    if (!g.testId && g.traces.length > 0 && !out.includes(id)) out.push(id);
  });
  return out.length ? out : Object.keys(project.graphs);
}
