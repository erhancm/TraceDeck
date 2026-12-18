// Tests card context strip view model: the breadcrumb, run picker, status pill and
// Runs-button visibility for the currently open graph. Pure — the viewer applies the
// fields to its elements and keeps the change listeners.

import { escHtml } from '../core/format';
import type { Graph, Project, ViewKind } from '../types/project';
import { VIEW_LABELS, VIEW_SHORT, scopeForGraph } from '../state/organizer';
import { runsForTest } from '../state/organizer-selection';
import { testViewLimitKey } from '../state/organizer-views';
import { evaluateGraphStatus } from '../state/organizer-status';
import {
  testsCardPath,
  testsOptionHtml,
  testsStatusClass,
  testsStatusCompact,
  testsStatusIcon,
  testsStatusText,
  testsWhenShort,
} from './tests-card';

export interface TestsContextStripView {
  crumbHtml: string;
  crumbTitle: string;
  runSelectHtml: string;
  runSelectDisabled: boolean;
  pillClass: string;
  pillText: string;
  /** Short phone-width wording; the full pillText stays for desktop. */
  pillShortText: string;
  /** Null when no graph is open: the viewer leaves the previous tooltip untouched. */
  pillTitle: string | null;
  runsButtonDisplay: string;
}

/** Everything `tgRenderContextStrip` paints for the open graph (or none). */
export function testsContextStripView(
  project: Project,
  graph: Graph | null | undefined,
): TestsContextStripView {
  const scope = graph ? scopeForGraph(project, graph) : { test: null, run: null, mode: null, eut: null };
  const test = scope.test;
  const view = graph ? (graph.viewKind || null) : null;

  let crumbHtml: string;
  let crumbTitle: string;
  let runSelectHtml: string;
  let runSelectDisabled: boolean;
  let pillClass: string;
  let pillText: string;
  let pillShortText: string;
  let pillTitle: string | null = null;

  if (test) {
    const parts = [scope.eut ? scope.eut.name : '', scope.mode ? scope.mode.name : '', test.name].filter(Boolean);
    crumbHtml = parts.map(escHtml).join(' <span class="tg-crumb-muted">/</span> ')
      + (view ? ' <span class="tg-crumb-muted">· ' + escHtml(VIEW_LABELS[view]) + '</span>' : '');
    crumbTitle = testsCardPath(project, test) + (view ? ' / ' + VIEW_LABELS[view] : '');
  } else {
    crumbHtml = 'Unassigned view <span class="tg-crumb-muted">· ' + escHtml(graph ? graph.name : '') + '</span>';
    crumbTitle = 'This view is not attached to a test. Use the Tests card or Manage → Assign existing views.';
  }

  if (!test || !view) {
    runSelectHtml = '<option value="">—</option>';
    runSelectDisabled = true;
  } else {
    const runs = runsForTest(project, test.id).filter((run) => !!run.views[view]);
    const currentId = graph && graph.runId ? graph.runId : '';
    let html = '';
    if (!currentId) html += '<option value="" selected>No run (planned view)</option>';
    html += runs.map((run) => {
      const tag = VIEW_SHORT[view] || '?';
      return testsOptionHtml(
        run.id,
        testsWhenShort(run.date) + ' · ' + tag + (run.operator ? ' · ' + run.operator : ''),
        currentId,
      );
    }).join('');
    if (!runs.length && currentId) {
      html += '<option value="' + escHtml(currentId) + '" selected>Run missing</option>';
    }
    runSelectHtml = html;
    runSelectDisabled = runs.length === 0 && !currentId;
  }

  if (!graph) {
    pillClass = 'tg-pill';
    pillText = '';
    pillShortText = '';
  } else {
    const status = evaluateGraphStatus(
      graph,
      test ? testViewLimitKey(test, (graph.viewKind || 'ambient') as ViewKind) : undefined,
    );
    pillClass = 'tg-pill ' + testsStatusClass(status.status);
    pillText = testsStatusIcon(status.status) + ' ' + testsStatusText(status);
    pillShortText = testsStatusIcon(status.status) + ' ' + testsStatusCompact(status);
    pillTitle = status.traceCount + ' trace' + (status.traceCount === 1 ? '' : 's') + ' on this view';
  }

  return {
    crumbHtml,
    crumbTitle,
    runSelectHtml,
    runSelectDisabled,
    pillClass,
    pillText,
    pillShortText,
    pillTitle,
    runsButtonDisplay: test ? '' : 'none',
  };
}
