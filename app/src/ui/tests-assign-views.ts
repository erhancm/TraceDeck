// Assign-existing-views dialog markup: pure builders for the unattached views
// list, the target test / run / view-role pickers and the dialog view. The
// viewer shows the result and wires the test-change refill and the Assign click.

import { escHtml } from '../core/format';
import { CATEGORY_LABELS } from '../core/emission';
import type { Project, TestRecord } from '../types/project';
import { VIEW_LABELS, sortedTests } from '../state/organizer';
import { runsForTest } from '../state/organizer-selection';
import { testLaneOrder } from '../state/organizer-views';
import { testsCardPath, testsOptionHtml, testsPlural, testsWhen } from './tests-card';

export interface AssignViewsDialogView {
  title: string;
  bodyHtml: string;
  actionsHtml: string;
  wide: boolean;
  /** Ids of the views without a test, in project order — the rows the dialog lists. */
  graphIds: string[];
}

/** Existing views not attached to any test, in the order the project stores them. */
export function assignableViews(project: Project): { id: string; name: string; traceCount: number }[] {
  return Object.keys(project.graphs)
    .filter((gid) => !project.graphs[gid].testId)
    .map((gid) => ({
      id: gid,
      name: project.graphs[gid].name || '',
      traceCount: (project.graphs[gid].traces || []).length,
    }));
}

/** Test picker options: "Category · EUT / mode / test"; the first test is the default. */
export function assignTestOptions(project: Project): string {
  const tests = sortedTests(project);
  if (!tests.length) return '<option value="">No tests — create one first</option>';
  return tests.map((test) => testsOptionHtml(
    test.id,
    (CATEGORY_LABELS[test.category] || 'Radiated') + ' · ' + testsCardPath(project, test),
    '',
  )).join('');
}

/** Run picker options for the chosen test; its newest run is preselected, else "new run". */
export function assignRunOptions(project: Project, testId: string): string {
  const runs = testId ? runsForTest(project, testId) : [];
  return testsOptionHtml('new', 'New run for these views', '')
    + runs.map((run) => testsOptionHtml(
      run.id,
      testsWhen(run.date) + ' · ' + Object.keys(run.views).length + ' views',
      run.id,
    )).join('');
}

/** View-role options for the chosen test: Auto, its lanes in order, Ambient. */
export function assignViewRoleOptions(
  test: TestRecord | null | undefined,
  current?: string,
): string {
  const auto = testsOptionHtml('auto', 'Auto from polarity / name', current);
  if (!test) {
    return auto
      + testsOptionHtml('horizontal', 'Horizontal', current)
      + testsOptionHtml('vertical', 'Vertical', current)
      + testsOptionHtml('ambient', 'Ambient', current);
  }
  return auto
    + testLaneOrder(test).map((view) => testsOptionHtml(view, VIEW_LABELS[view], current)).join('')
    + testsOptionHtml('ambient', 'Ambient', current);
}

/** The whole Assign-existing-views dialog: unattached view rows plus target pickers. */
export function assignViewsDialogView(project: Project): AssignViewsDialogView {
  const graphs = assignableViews(project);
  const tests = sortedTests(project);
  let body = '<p class="tg-note">Attach an existing tab to a test/run without moving or rewriting its traces. This is also the fallback for a view left orphaned by a delete.</p>';
  if (!graphs.length) {
    body += '<div class="tg-empty">Every view already belongs to a test.</div>';
  } else {
    body += '<div class="tg-list" role="group" aria-label="Views without a test">';
    graphs.forEach((graph) => {
      body += '<label class="tg-list-row"><input type="checkbox" class="tg-assign-cb" data-tg-assign-graph="' + escHtml(graph.id) + '">'
        + '<span class="tg-assign-name"><strong>' + escHtml(graph.name) + '</strong><span class="tg-run-meta"> '
        + testsPlural(graph.traceCount, 'trace') + '</span></span></label>';
    });
    body += '</div>';
  }
  const firstTest = tests[0] || null;
  body += '<div class="tg-form-grid tg-form-grid-top">'
    + '<div class="tg-field"><label for="tg-assign-test">Test</label><select id="tg-assign-test">'
    + assignTestOptions(project)
    + '</select></div>'
    + '<div class="tg-field"><label for="tg-assign-run">Run</label><select id="tg-assign-run">'
    + assignRunOptions(project, firstTest ? firstTest.id : '')
    + '</select></div>'
    + '<div class="tg-field"><label for="tg-assign-view">View role</label><select id="tg-assign-view">'
    + assignViewRoleOptions(firstTest, 'auto')
    + '</select></div></div>';
  return {
    title: 'Assign existing views',
    bodyHtml: body,
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-assign-cancel">Cancel</button>'
      + '<button class="btn" type="button" id="tg-assign-go" ' + (graphs.length && tests.length ? '' : 'disabled') + '>Assign</button>',
    wide: true,
    graphIds: graphs.map((graph) => graph.id),
  };
}
