// Add-run dialog markup: pure builder for the title, view checkboxes, default
// operator and dialog body/actions. The viewer shows the result and wires the
// Cancel / Create run buttons plus the create handler.

import { escHtml } from '../core/format';
import type { Graph, Project, TestRecord, ViewKind } from '../types/project';
import { polarityForView, VIEW_LABELS } from '../state/organizer';
import { testLanes } from '../state/organizer-views';
import { testsCardPath, testsLocalInputValue } from './tests-card';

export interface AddRunRole {
  view: ViewKind;
  checkboxId: string;
  label: string;
}

export interface AddRunDialogView {
  title: string;
  bodyHtml: string;
  actionsHtml: string;
  wide: boolean;
  /** Prefilled operator: the open graph's, else the project's shared value. */
  operator: string;
  roles: AddRunRole[];
}

/** The DOM id of a view's checkbox in the Add-run dialog (tg-run-h, tg-run-qp…). */
export function addRunViewCheckboxId(view: ViewKind): string {
  const polarity = polarityForView(view);
  return 'tg-run-' + String(polarity || view).toLowerCase();
}

/** Operator prefilled in a new run: the open view's doc, else the project's shared doc. */
export function addRunDefaultOperator(
  project: Project,
  graph: Graph | null | undefined,
): string {
  return (graph && graph.doc && graph.doc.operator) || project.sharedDoc.operator || '';
}

/** The checked view roles a new run gets for a test, in the test's lane order. */
export function addRunRoles(test: TestRecord): AddRunRole[] {
  return testLanes(test).map((view) => ({
    view,
    checkboxId: addRunViewCheckboxId(view),
    label: VIEW_LABELS[view] || view,
  }));
}

/** The whole Add-run dialog for a test and the currently open graph. */
export function addRunDialogView(
  project: Project,
  test: TestRecord,
  graph?: Graph | null,
): AddRunDialogView {
  const operator = addRunDefaultOperator(project, graph);
  const roles = addRunRoles(test);
  const roleChecks = roles.map((role) => {
    return '<label><input type="checkbox" id="' + escHtml(role.checkboxId) + '" checked> '
      + escHtml(role.label) + '</label>';
  }).join('');
  const body = '<p class="tg-note">' + escHtml(testsCardPath(project, test))
    + '. The run gets the checked views; an unchecked view stays as the planned empty view. Checking Ambient adds its view to the test.</p>'
    + '<div class="tg-form-grid">'
    + '<div class="tg-field"><label for="tg-run-date">Date and time</label><input type="datetime-local" id="tg-run-date" value="' + escHtml(testsLocalInputValue()) + '"></div>'
    + '<div class="tg-field"><label for="tg-run-operator">Operator</label><input id="tg-run-operator" value="' + escHtml(operator) + '"></div>'
    + '<div class="tg-field tg-span2" role="group" aria-labelledby="tg-run-views-label"><label id="tg-run-views-label">Views measured in this run</label><div class="tg-check-row">'
    + roleChecks
    + '<label><input type="checkbox" id="tg-run-a"> Ambient</label>'
    + '</div></div>'
    + '<div class="tg-field tg-span2"><label for="tg-run-notes">Notes</label><textarea id="tg-run-notes"></textarea></div>'
    + '</div>';
  return {
    title: 'Add run · ' + test.name,
    bodyHtml: body,
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-run-cancel">Cancel</button>'
      + '<button class="btn" type="button" id="tg-run-create">Create run</button>',
    wide: true,
    operator,
    roles,
  };
}
