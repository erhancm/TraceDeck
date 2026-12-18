// Manage and Runs dialogs markup: pure builders for the tests tree, the manage totals
// and the Runs list. The viewer shows the result and wires the data-* buttons.

import { escHtml } from '../core/format';
import { CATEGORY_LABELS, conductorLabel } from '../core/emission';
import type { Project, TestRecord, ViewKind } from '../types/project';
import {
  modesForEut,
  sortedEuts,
  testsForMode,
  VIEW_LABELS,
} from '../state/organizer';
import { runsForTest } from '../state/organizer-selection';
import { testCategory, testViewLimitKey } from '../state/organizer-views';
import { evaluateGraphStatus } from '../state/organizer-status';
import {
  testsCardPath,
  testsPlural,
  testsStatusShort,
  testsWhen,
} from './tests-card';

export interface ManageCollapsed {
  euts: Record<string, boolean>;
  modes: Record<string, boolean>;
}

export interface TestsDialogView {
  title: string;
  bodyHtml: string;
  actionsHtml: string;
  wide: boolean;
}

/** The Manage tests dialog for a (usually staged) project and its folded-node map. */
export function testsManageDialogView(project: Project, collapsed: ManageCollapsed): TestsDialogView {
  const euts = sortedEuts(project);
  let body = '<p class="tg-note">Rename here or double-click a test row. ↑ ↓ set the order used by the Tests card, Coverage and print. '
    + 'Click an arrow to fold an EUT or operating mode, or a comment to write one. '
    + '<strong>Done</strong> keeps these changes; <strong>×</strong> throws them away.</p>';
  // What the project holds, at a glance, before the tree starts.
  const modeTotal = Object.keys(project.modes || {}).length;
  const testTotal = Object.keys(project.tests || {}).length;
  const runTotal = Object.keys(project.runs || {}).length;
  const viewTotal = Object.keys(project.graphs || {}).filter((gid) => {
    return project.graphs[gid] && project.graphs[gid].testId;
  }).length;
  body += '<div class="tg-manage-summary" aria-label="Project totals">'
    + '<span><strong>' + euts.length + '</strong> ' + (euts.length === 1 ? 'EUT' : 'EUTs') + '</span>'
    + '<span><strong>' + modeTotal + '</strong> ' + (modeTotal === 1 ? 'operating mode' : 'operating modes') + '</span>'
    + '<span><strong>' + testTotal + '</strong> ' + (testTotal === 1 ? 'test' : 'tests') + '</span>'
    + '<span><strong>' + runTotal + '</strong> ' + (runTotal === 1 ? 'run' : 'runs') + '</span>'
    + '<span><strong>' + viewTotal + '</strong> ' + (viewTotal === 1 ? 'filed view' : 'filed views') + '</span>'
    + '</div>';
  body += '<div class="tg-list">';
  if (!euts.length) body += '<div class="tg-empty tg-empty-pad-10">No EUTs yet. Add one from + Add test.</div>';
  euts.forEach((eut) => {
    const eutCollapsed = !!collapsed.euts[eut.id];
    const modes = modesForEut(project, eut.id);
    const eutTestCount = modes.reduce((sum, mode) => sum + testsForMode(project, mode.id).length, 0);
    const eutBodyId = 'tg-manage-eut-' + eut.id;
    const eutName = escHtml(eut.name);
    body += '<div class="tg-manage-node" data-tg-manage-node="eut" data-id="' + escHtml(eut.id) + '" data-collapsed="' + (eutCollapsed ? 'true' : 'false') + '">'
      + '<div class="tg-list-row"><button class="tg-manage-toggle" type="button" data-tg-manage-toggle="eut" data-id="' + escHtml(eut.id) + '" aria-expanded="' + (eutCollapsed ? 'false' : 'true') + '" aria-controls="' + escHtml(eutBodyId) + '" title="' + (eutCollapsed ? 'Expand this EUT' : 'Collapse this EUT') + '" aria-label="' + (eutCollapsed ? 'Expand this EUT: ' : 'Collapse this EUT: ') + eutName + '"><span class="tg-manage-caret" aria-hidden="true"></span></button>'
      + '<input type="text" data-tg-rename="eut" data-id="' + escHtml(eut.id) + '" value="' + escHtml(eut.name) + '" aria-label="EUT name: ' + eutName + '">'
      + '<span class="tg-manage-meta">' + testsPlural(modes.length, 'mode') + ' · ' + testsPlural(eutTestCount, 'test') + '</span>'
      + '<button class="tg-mini-btn" type="button" data-tg-move="eut" data-id="' + escHtml(eut.id) + '" data-dir="-1" title="Move up" aria-label="Move EUT ' + eutName + ' up">↑</button>'
      + '<button class="tg-mini-btn" type="button" data-tg-move="eut" data-id="' + escHtml(eut.id) + '" data-dir="1" title="Move down" aria-label="Move EUT ' + eutName + ' down">↓</button>'
      + '<button class="tg-mini-btn" type="button" data-tg-del="eut" data-id="' + escHtml(eut.id) + '" title="Delete EUT" aria-label="Delete EUT ' + eutName + '">✕</button></div>'
      + '<div class="tg-manage-sub" id="' + escHtml(eutBodyId) + '">';
    modes.forEach((mode) => {
      const modeCollapsed = !!collapsed.modes[mode.id];
      const tests = testsForMode(project, mode.id);
      const modeBodyId = 'tg-manage-mode-' + mode.id;
      const modeName = escHtml(mode.name);
      body += '<div class="tg-manage-node" data-tg-manage-node="mode" data-id="' + escHtml(mode.id) + '" data-collapsed="' + (modeCollapsed ? 'true' : 'false') + '">'
        + '<div class="tg-list-row"><button class="tg-manage-toggle" type="button" data-tg-manage-toggle="mode" data-id="' + escHtml(mode.id) + '" aria-expanded="' + (modeCollapsed ? 'false' : 'true') + '" aria-controls="' + escHtml(modeBodyId) + '" title="' + (modeCollapsed ? 'Expand this operating mode' : 'Collapse this operating mode') + '" aria-label="' + (modeCollapsed ? 'Expand this operating mode: ' : 'Collapse this operating mode: ') + modeName + '"><span class="tg-manage-caret" aria-hidden="true"></span></button>'
        + '<input type="text" data-tg-rename="mode" data-id="' + escHtml(mode.id) + '" value="' + escHtml(mode.name) + '" aria-label="Mode name: ' + modeName + '">'
        + (mode.condition ? '<span class="tg-manage-meta" title="' + escHtml(mode.condition) + '">' + escHtml(mode.condition) + '</span>' : '')
        + '<button class="tg-mini-btn" type="button" data-tg-move="mode" data-id="' + escHtml(mode.id) + '" data-dir="-1" title="Move up" aria-label="Move mode ' + modeName + ' up">↑</button>'
        + '<button class="tg-mini-btn" type="button" data-tg-move="mode" data-id="' + escHtml(mode.id) + '" data-dir="1" title="Move down" aria-label="Move mode ' + modeName + ' down">↓</button>'
        + '<button class="tg-mini-btn" type="button" data-tg-del="mode" data-id="' + escHtml(mode.id) + '" title="Delete operating mode" aria-label="Delete operating mode ' + modeName + '">✕</button></div>'
        + '<div class="tg-manage-sub" id="' + escHtml(modeBodyId) + '"><div class="tg-manage-tests">';
      tests.forEach((test) => {
        const category = testCategory(test);
        const categoryLabel = CATEGORY_LABELS[category] || 'Radiated';
        const conductor = category === 'conducted' ? conductorLabel(test.conductor) : '';
        const runs = runsForTest(project, test.id);
        const views = Object.keys(project.graphs || {}).filter((gid) => {
          return project.graphs[gid] && project.graphs[gid].testId === test.id;
        }).length;
        const note = String(test.notes || '').trim();
        const testName = escHtml(test.name);
        const facts = [test.standard || 'Custom test', testsPlural(runs.length, 'run'), testsPlural(views, 'view')].join(' · ');
        body += '<div class="tg-manage-test" data-test-id="' + escHtml(test.id) + '">'
          + '<div class="tg-list-row tg-manage-test-row"><input type="text" data-tg-rename="test" data-id="' + escHtml(test.id) + '" value="' + escHtml(test.name) + '" aria-label="Test name: ' + testName + '">'
          + '<button class="tg-mini-btn" type="button" data-tg-move="test" data-id="' + escHtml(test.id) + '" data-dir="-1" title="Move up" aria-label="Move test ' + testName + ' up">↑</button>'
          + '<button class="tg-mini-btn" type="button" data-tg-move="test" data-id="' + escHtml(test.id) + '" data-dir="1" title="Move down" aria-label="Move test ' + testName + ' down">↓</button>'
          + '<button class="tg-mini-btn" type="button" data-tg-del="test" data-id="' + escHtml(test.id) + '" title="Delete test" aria-label="Delete test ' + testName + '">✕</button></div>'
          + '<div class="tg-manage-test-meta">'
          + '<span class="tg-cat tg-cat-' + escHtml(category) + '" title="' + escHtml('Test type: ' + categoryLabel + (conductor ? ' · ' + conductor : '')) + '">' + escHtml(categoryLabel) + (conductor ? ' · ' + escHtml(conductor) : '') + '</span>'
          + '<span>' + escHtml(facts) + '</span>'
          + '<button class="tg-manage-comment" type="button" data-tg-comment="' + escHtml(test.id) + '" data-has-note="' + (note ? 'true' : 'false') + '" title="' + (note ? escHtml(note) : 'Add a comment to this test') + '" aria-label="' + (note ? 'Comment on ' + testName + ': ' + escHtml(note) : 'Add a comment to ' + testName) + '">' + (note ? escHtml(note) : '＋ Comment') + '</button>'
          + '</div></div>';
      });
      if (!tests.length) {
        body += '<div class="tg-manage-empty">No tests in this mode yet — the + Test row below adds one.</div>';
      }
      body += '</div><div class="tg-list-row"><span class="tg-manage-foot-note">' + testsPlural(tests.length, 'test') + '</span>'
        + '<button class="tg-mini-btn" type="button" data-tg-add-test="' + escHtml(mode.id) + '" title="Add a test to this operating mode" aria-label="Add a test to ' + modeName + '">+ Test</button></div></div></div>';
    });
    if (!modes.length) body += '<div class="tg-empty tg-empty-pad-sm">No modes.</div>';
    body += '</div>'
      + '<div class="tg-list-row tg-manage-foot"><span class="tg-manage-foot-note">' + (modes.length ? testsPlural(modes.length, 'mode') : '') + '</span>'
      + '<button class="tg-mini-btn" type="button" data-tg-add-mode="' + escHtml(eut.id) + '" aria-label="Add an operating mode to ' + eutName + '">+ Mode</button></div></div>';
  });
  body += '</div>';
  return {
    title: 'Manage tests',
    bodyHtml: body,
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-manage-assign">Assign existing views…</button>'
      + '<button class="btn btn-secondary" type="button" id="tg-manage-add-eut">+ EUT</button>'
      + '<button class="btn" type="button" id="tg-manage-done">Done</button>',
    wide: true,
  };
}

/** The Runs dialog for a test, or null when the project has no current test. */
export function testsRunsDialogView(project: Project, test: TestRecord | null | undefined): TestsDialogView | null {
  if (!test) return null;
  const runs = runsForTest(project, test.id);
  let body = '<p class="tg-note">' + escHtml(testsCardPath(project, test)) + ' · ' + testsPlural(runs.length, 'run') + '. Loading a run changes the view, never the tab count.</p>';
  if (!runs.length) {
    body += '<div class="tg-empty">No runs yet. Add one, then import its traces.</div>';
  } else {
    body += '<div class="tg-list">';
    runs.forEach((run) => {
      const views = Object.keys(run.views).map((view) => VIEW_LABELS[view as ViewKind]).join(', ');
      const statuses = Object.keys(run.views).map((view) => {
        const info = evaluateGraphStatus(
          project.graphs[run.views[view as ViewKind] || ''],
          testViewLimitKey(test, view as ViewKind),
        );
        return VIEW_LABELS[view as ViewKind] + ': ' + testsStatusShort(info);
      }).join(' · ');
      const runLabel = escHtml(testsWhen(run.date));
      body += '<div class="tg-run-row"><div><div class="tg-run-title">' + runLabel + '</div>'
        + '<div class="tg-run-meta">' + escHtml(views || 'No views') + (run.operator ? ' · ' + escHtml(run.operator) : '') + '</div>'
        + '<div class="tg-run-meta">' + escHtml(statuses) + '</div></div>'
        + '<div class="tg-run-actions"><button class="btn" type="button" data-tg-load-run="' + escHtml(run.id) + '" aria-label="Load run ' + runLabel + '">Load</button>'
        + '<button class="btn btn-secondary" type="button" data-tg-del-run="' + escHtml(run.id) + '" aria-label="Delete run ' + runLabel + '">Delete</button></div></div>';
    });
    body += '</div>';
  }
  return {
    title: 'Runs · ' + test.name,
    bodyHtml: body,
    actionsHtml: '<button class="btn btn-secondary tg-left" type="button" id="tg-runs-cancel">Close</button>'
      + '<button class="btn" type="button" id="tg-runs-add">+ Add run</button>',
    wide: true,
  };
}
