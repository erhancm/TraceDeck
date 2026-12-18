// Coverage cell-detail inspector: the side panel shown when a matrix cell is
// selected (kicker, test header, scope/change/range/status rows, extra tests in
// the same cell, and the compare/open/runs/import actions). Pure data shaping
// plus HTML string builder with explicit state — no DOM or globals, so callers
// pass the current comparison picks and read-only flag in.

import { escHtml } from '../core/format';
import {
  CATEGORY_LABELS,
  CONDUCTOR_LABELS,
  categoryViews,
  conductorLabel,
} from '../core/emission';
import { coverageMatrix, testColumnKey } from '../state/organizer-coverage';
import { scopeForTest, testsForMode, VIEW_LABELS, VIEW_SHORT } from '../state/organizer';
import { testViewLimitKey, rangeLabel } from '../state/organizer-views';
import { runsForTest, testViewGraphId } from '../state/organizer-selection';
import { evaluateGraphStatus, type StatusInfo } from '../state/organizer-status';
import type { Project, TestViewKind } from '../types/project';
import {
  coverageDate,
  coveragePlural,
  coverageStatusClass,
  coverageStatusIcon,
  coverageStatusText,
} from './coverage-matrix';

/** The selected cell: its test, view lane and (optionally) its matrix column. */
export interface CoverageCellTarget {
  testId: string;
  view: TestViewKind;
  colKey?: string;
}

/** Viewer state that affects the inspector's compare markers and actions. */
export interface CoverageCellDetailContext {
  compare: Array<{ testId: string; view: string }>;
  viewOnly: boolean;
}

export interface CoverageCellDetailView {
  view: string;
  label: string;
  on: boolean;
}

export interface CoverageCellDetailExtraTest {
  testId: string;
  name: string;
  views: CoverageCellDetailView[];
}

/** Everything the inspector renders, derived once from the project and cell. */
export interface CoverageCellDetailState {
  testId: string;
  testName: string;
  testNotes: string;
  category: string;
  categoryLabel: string;
  standard: string;
  conductor: string | null;
  conductorTitle: string;
  conductorLabel: string;
  eutName: string;
  modeName: string;
  rangeLabel: string;
  view: string;
  viewLabel: string;
  status: StatusInfo;
  latestDate: string | null;
  runCount: number;
  traceCount: number;
  extraTests: CoverageCellDetailExtraTest[];
  compareOn: boolean;
  viewOnly: boolean;
}

/** Derive the inspector state for a selected cell; null when the test is gone. */
export function coverageCellDetailState(
  project: Project,
  target: CoverageCellTarget,
  context: CoverageCellDetailContext,
): CoverageCellDetailState | null {
  const test = project.tests ? project.tests[target.testId] : undefined;
  if (!test) return null;
  const scope = scopeForTest(project, test);
  const graphId = testViewGraphId(project, test, target.view);
  const graph = graphId ? project.graphs[graphId] : null;
  const status = evaluateGraphStatus(graph, testViewLimitKey(test, target.view));
  const runs = runsForTest(project, test.id);
  const latest = runs.length ? runs[0] : null;
  const colKey = target.colKey || testColumnKey(test);
  const matrix = coverageMatrix(project);
  const col = matrix.columns.find((c) => c.key === colKey) || null;
  const cellTests = testsForMode(project, test.modeId).filter((t) => testColumnKey(t) === colKey);
  const extraTests = cellTests.filter((t) => t.id !== test.id);
  const compareOn = context.compare.some((pick) => pick.testId === test.id && pick.view === target.view);
  return {
    testId: test.id,
    testName: test.name,
    testNotes: test.notes || '',
    category: test.category,
    categoryLabel: CATEGORY_LABELS[test.category] || 'Radiated',
    standard: test.standard || (col ? col.label : 'Custom test'),
    conductor: col && col.conductor ? col.conductor : null,
    conductorTitle: col && col.conductor ? CONDUCTOR_LABELS[col.conductor] || String(col.conductor) : '',
    conductorLabel: col && col.conductor ? conductorLabel(col.conductor) : '',
    eutName: scope.eut ? scope.eut.name : '',
    modeName: scope.mode ? scope.mode.name : '',
    rangeLabel: col ? rangeLabel(col) : rangeLabel(test),
    view: target.view,
    viewLabel: VIEW_LABELS[target.view] || '',
    status,
    latestDate: latest ? latest.date : null,
    runCount: runs.length,
    traceCount: graph ? graph.traces.length : 0,
    extraTests: extraTests.map((t) => ({
      testId: t.id,
      name: t.name,
      views: categoryViews(t.category).map((view) => ({
        view,
        label: VIEW_SHORT[view] || '',
        on: context.compare.some((pick) => pick.testId === t.id && pick.view === view),
      })),
    })),
    compareOn,
    viewOnly: context.viewOnly,
  };
}

/** The inspector's inner HTML for one selected cell. */
export function coverageCellDetailHtml(state: CoverageCellDetailState): string {
  let extraHtml = '';
  if (state.extraTests.length) {
    extraHtml = '<div class="tg-detail-row tg-detail-row-spaced"><strong>'
      + state.extraTests.length + (state.extraTests.length === 1 ? ' more test' : ' more tests')
      + ' in this cell</strong></div>'
      + state.extraTests.map((test) => (
        '<div class="tg-detail-extra">'
        + '<span title="' + escHtml(test.name) + '">' + escHtml(test.name) + '</span>'
        + test.views.map((view) => {
          const longLabel = VIEW_LABELS[view.view as keyof typeof VIEW_LABELS] || view.label;
          const label = (view.on ? 'Remove ' : 'Add ') + longLabel + ' for ' + test.name
            + (view.on ? ' from' : ' to') + ' comparison';
          return '<button class="btn btn-secondary' + (view.on ? ' is-on' : '') + '" type="button" data-tg-compare-mini="1" aria-pressed="' + (view.on ? 'true' : 'false') + '" data-test="' + escHtml(test.testId) + '" data-view="' + escHtml(view.view) + '" title="' + escHtml(label) + '" aria-label="' + escHtml(label) + '">' + escHtml(view.label) + '</button>';
        }).join('')
        + '</div>'
      )).join('');
  }
  return '<div class="tg-detail-kicker">'
    + '<span class="tg-cat tg-cat-' + escHtml(state.category) + '">' + escHtml(state.categoryLabel) + '</span>'
    + '<span>' + escHtml(state.standard) + '</span>'
    + (state.conductor ? '<span class="tg-conductor" title="' + escHtml(state.conductorTitle) + '">' + escHtml(state.conductorLabel) + '</span>' : '')
    + '</div>'
    + '<div class="tg-detail-head"><h4 id="tg-cell-detail-title">' + escHtml(state.testName) + '</h4>'
    + '<button class="tg-detail-close" type="button" data-tg-detail-close="1" title="Close the cell detail" aria-label="Close the cell detail">×</button></div>'
    + '<div class="tg-detail-row"><strong>' + escHtml(state.eutName) + '</strong> / ' + escHtml(state.modeName) + '</div>'
    + (state.testNotes ? '<div class="tg-detail-row tg-detail-change">Change: <strong>' + escHtml(state.testNotes) + '</strong></div>' : '')
    + '<div class="tg-detail-row">' + escHtml(state.rangeLabel) + '</div>'
    + '<div class="tg-detail-row">' + escHtml(state.viewLabel) + '</div>'
    + '<div class="tg-detail-row"><span class="tg-pill ' + coverageStatusClass(state.status.status) + '">'
    + coverageStatusIcon(state.status.status) + ' ' + escHtml(coverageStatusText(state.status)) + '</span></div>'
    + '<div class="tg-detail-row">Latest run: <strong>'
    + (state.latestDate ? escHtml(coverageDate(state.latestDate)) : 'not run') + '</strong></div>'
    + '<div class="tg-detail-row">' + coveragePlural(state.runCount, 'run') + ' · ' + coveragePlural(state.traceCount, 'trace') + '</div>'
    + extraHtml
    + '<div class="tg-detail-actions">'
    + '<button class="btn btn-secondary" type="button" data-tg-detail-compare="1" aria-pressed="' + (state.compareOn ? 'true' : 'false') + '" data-test="' + escHtml(state.testId) + '" data-view="' + escHtml(state.view) + '">'
    + (state.compareOn ? '✓ In comparison · ' : 'Compare · ') + escHtml(state.viewLabel) + '</button>'
    + '<button class="btn" type="button" data-tg-detail-open="' + escHtml(state.testId) + '" data-view="' + escHtml(state.view) + '">Open in Spectrum</button>'
    + '<button class="btn btn-secondary" type="button" data-tg-detail-runs="' + escHtml(state.testId) + '">Runs…</button>'
    + (state.viewOnly ? '' : '<button class="btn btn-secondary" type="button" data-tg-detail-import="' + escHtml(state.testId) + '">Import traces</button>')
    + '</div>';
}
