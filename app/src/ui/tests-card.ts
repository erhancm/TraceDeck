// Tests card view model: status/time/label formatters and the HTML/text pieces the
// Tests card paints (summary line, EUT/mode selects, test rows, empty state, import
// target). Pure — no DOM, no store singleton: the viewer looks up the elements, applies
// these fields and wires the row/listeners, so the rendered output stays unchanged.

import { escHtml } from '../core/format';
import { CATEGORY_LABELS } from '../core/emission';
import { rangeLabel } from '../state/organizer-views';
import { evaluateGraphStatus } from '../state/organizer-status';
import type { StatusInfo, StatusKind } from '../state/organizer-status';
import type { CoverageSummary } from '../state/organizer-coverage';
import { coverageMatrix } from '../state/organizer-coverage';
import {
  isOrganized,
  polarityForView,
  scopeForTest,
  testLaneOrder,
  testsForMode,
  testViewLimitKey,
  VIEW_LABELS,
  VIEW_SHORT,
} from '../state/organizer';
import { testViewGraphId } from '../state/organizer-selection';
import type {
  EutRecord,
  OperatingModeRecord,
  Project,
  TestRecord,
  ViewKind,
} from '../types/project';

// --- Labels and dates ---------------------------------------------------------

export function testsPlural(n: number, one: string, many?: string): string {
  return n + ' ' + (n === 1 ? one : (many || one + 's'));
}

export function testsOptionHtml(
  value: unknown,
  label: unknown,
  selected: unknown,
  disabled?: boolean,
): string {
  return '<option value="' + escHtml(String(value)) + '"'
    + (String(value) === String(selected) ? ' selected' : '')
    + (disabled ? ' disabled' : '') + '>'
    + escHtml(String(label)) + '</option>';
}

export function testsWhen(iso: string | null | undefined): string {
  if (!iso) return 'no date';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function testsWhenShort(iso: string | null | undefined): string {
  if (!iso) return 'no date';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function testsLocalInputValue(iso?: string | null): string {
  const d = iso ? new Date(iso) : new Date();
  const safe = isNaN(d.getTime()) ? new Date() : d;
  return new Date(safe.getTime() - safe.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

// --- Status wording and classes ----------------------------------------------

export function testsStatusText(info: StatusInfo | null | undefined): string {
  if (!info) return '—';
  if (info.status === 'pass') return 'Pass' + (info.marginDb == null ? '' : ' · +' + info.marginDb.toFixed(1) + ' dB');
  if (info.status === 'fail') return 'Fail · ' + (info.marginDb == null ? '' : info.marginDb.toFixed(1) + ' dB over');
  if (info.status === 'pending') return 'Measured · no checked limit';
  if (info.status === 'notRun') return 'Not run';
  if (info.status === 'notPlanned') return 'Not planned';
  return info.status;
}

/** Shorter status wording for the phone context strip, keeping the number. */
export function testsStatusCompact(info: StatusInfo | null | undefined): string {
  if (!info) return '—';
  if (info.status === 'pass') return 'Pass' + (info.marginDb == null ? '' : ' +' + info.marginDb.toFixed(1) + ' dB');
  if (info.status === 'fail') return 'Fail · ' + (info.marginDb == null ? '' : info.marginDb.toFixed(1) + ' dB over');
  if (info.status === 'pending') return 'No limit';
  if (info.status === 'notRun') return 'Not run';
  if (info.status === 'notPlanned') return 'Not planned';
  return info.status;
}

export function testsStatusShort(info: StatusInfo | null | undefined): string {
  if (!info) return '—';
  if (info.status === 'pass') return '+ ' + (info.marginDb == null ? 'pass' : info.marginDb.toFixed(1));
  if (info.status === 'fail') return (info.marginDb == null ? 'fail' : info.marginDb.toFixed(1) + ' over');
  if (info.status === 'pending') return 'no limit';
  if (info.status === 'notRun') return 'not run';
  if (info.status === 'notPlanned') return '—';
  return info.status;
}

export function testsStatusIcon(status: string | null | undefined): string {
  return status === 'pass' ? '✓' : status === 'fail' ? '✕' : status === 'pending' ? '◔' : status === 'notRun' ? '○' : '—';
}

export function testsStatusClass(status: string | null | undefined): string {
  return status === 'pass' ? 'tg-pass' : status === 'fail' ? 'tg-fail' : status === 'pending' ? 'tg-pending' : 'tg-notRun';
}

export function testsOverallStatus(
  statuses: Array<StatusInfo | null | undefined> | null | undefined,
): StatusKind {
  const list = (statuses || []).map((info) => info && info.status);
  if (list.indexOf('fail') !== -1) return 'fail';
  if (list.indexOf('pending') !== -1) return 'pending';
  if (list.indexOf('notRun') !== -1) return 'notRun';
  if (list.every((s) => s === 'notPlanned')) return 'notPlanned';
  return 'pass';
}

export interface TestSlotStatus {
  view: ViewKind;
  status: StatusInfo;
}

export interface TestCardStatus {
  views: TestSlotStatus[];
  overall: StatusKind;
}

/** The per-lane statuses a Tests-card row shows for one test. */
export function testsCardStatus(project: Project, test: TestRecord): TestCardStatus {
  const slots = testLaneOrder(test).map((view) => {
    const polarity = polarityForView(view);
    const status: StatusInfo = !polarity || test.expectedPols.indexOf(polarity) === -1
      ? { status: 'notPlanned', marginDb: null, traceCount: 0 }
      : evaluateGraphStatus(
        project.graphs[testViewGraphId(project, test, view) || ''],
        testViewLimitKey(test, view),
      );
    return { view, status };
  });
  return {
    views: slots,
    overall: testsOverallStatus(slots.map((slot) => slot.status)),
  };
}

/** The human path of a test: "EUT / mode / test name". */
export function testsCardPath(project: Project, test: TestRecord | null | undefined): string {
  if (!test) return 'No test';
  const scope = scopeForTest(project, test);
  return [scope.eut ? scope.eut.name : '', scope.mode ? scope.mode.name : '', test.name]
    .filter(Boolean).join(' / ');
}

// --- Tests card markup --------------------------------------------------------

export function testsCardSummaryHtml(
  summary: Pick<CoverageSummary, 'euts' | 'tests' | 'measured' | 'planned' | 'failing' | 'open'>,
): string {
  return '<strong>' + summary.euts + '</strong> ' + (summary.euts === 1 ? 'EUT' : 'EUTs')
    + ' · <strong>' + summary.tests + '</strong> ' + (summary.tests === 1 ? 'test' : 'tests')
    + ' · <strong>' + summary.measured + '/' + summary.planned + '</strong> measured · '
    + '<strong>' + summary.failing + '</strong> failing · <strong>' + summary.open + '</strong> open';
}

function testsCardRoleButtonsHtml(test: TestRecord, status: TestCardStatus): string {
  return status.views.map((slot) => {
    const polarity = polarityForView(slot.view);
    const disabled = !polarity || test.expectedPols.indexOf(polarity) === -1;
    const role = VIEW_SHORT[slot.view];
    const title = VIEW_LABELS[slot.view] + ': ' + testsStatusText(slot.status);
    return '<button type="button" class="tg-hv-btn ' + (disabled ? 'tg-notplanned' : testsStatusClass(slot.status.status))
      + '" data-open-view="' + slot.view + '" data-test-id="' + escHtml(test.id) + '" '
      + (disabled ? 'disabled' : '') + ' title="' + escHtml(title) + '" aria-label="'
      + escHtml(title + ' — ' + test.name) + '">'
      + escHtml(role) + '</button>';
  }).join('');
}

/** One `.tg-test-row` for a test (active/idle state, category, meta line, role buttons). */
export function testsCardRowHtml(project: Project, test: TestRecord, activeTest: TestRecord | null | undefined): string {
  const status = testsCardStatus(project, test);
  const active = !!activeTest && activeTest.id === test.id;
  const runCount = test.runIds.length;
  const category = CATEGORY_LABELS[test.category] || 'Radiated';
  const meta = [test.standard || 'Custom test', rangeLabel(test), testsPlural(runCount, 'run')].join(' · ');
  const roleButtons = testsCardRoleButtonsHtml(test, status);
  return '<div class="tg-test-row' + (active ? ' tg-active' : '') + '" data-test-id="' + escHtml(test.id)
    + '" role="button" tabindex="0" aria-selected="' + (active ? 'true' : 'false')
    + '" aria-label="' + escHtml(test.name + ' — ' + category + ', ' + meta)
    + '" title="Open this test — double-click to rename">'
    + '<span class="tg-test-main"><span class="tg-test-name" data-rename-test="' + escHtml(test.id) + '">'
    + escHtml(test.name) + '</span>'
    + '<span class="tg-test-meta"><span class="tg-cat tg-cat-' + escHtml(test.category) + '">'
    + escHtml(category) + '</span> · ' + escHtml(meta) + '</span></span>'
    + '<span class="tg-hv">' + roleButtons
    + '</span></div>';
}

export function testsCardListHtml(project: Project, tests: TestRecord[], activeTest: TestRecord | null | undefined): string {
  return tests.map((test) => testsCardRowHtml(project, test, activeTest)).join('');
}

export interface TestsCardContext {
  viewOnly?: boolean;
  selectedEutId?: string | null;
  selectedModeId?: string | null;
  activeTest?: TestRecord | null;
}

export interface TestsCardView {
  summaryHtml: string;
  bannerHidden: boolean;
  unassignedHidden: boolean;
  unassignedText: string;
  noTestsHidden: boolean;
  noTestsText: string;
  eutSelectHtml: string;
  eutSelectDisabled: boolean;
  modeSelectHtml: string;
  modeSelectDisabled: boolean;
  listHtml: string;
  emptyHidden: boolean;
  emptyText: string;
  importTargetHtml: string;
}

/**
 * Everything the Tests card DOM shows for the current selection: the caller only assigns
 * these fields to its elements and keeps the click/keydown wiring. `euts` and `modes` are
 * the already-filtered lists tgRender picked for `selectedEutId`.
 */
export function testsCardView(
  project: Project,
  euts: EutRecord[],
  modes: OperatingModeRecord[],
  context: TestsCardContext = {},
): TestsCardView {
  const coverage = coverageMatrix(project);
  const viewOnly = context.viewOnly === true;
  const selectedEutId = context.selectedEutId ?? null;
  const selectedModeId = context.selectedModeId ?? null;
  const activeTest = context.activeTest ?? null;

  const legacy = !isOrganized(project) && (Object.keys(project.graphs).length > 1
    || Object.keys(project.graphs).some((gid) => (project.graphs[gid].traces || []).length > 0));
  const loose = Object.keys(project.graphs).filter((gid) => {
    const g = project.graphs[gid];
    return !g.testId && (g.traces || []).length > 0;
  });
  const tests = selectedModeId ? testsForMode(project, selectedModeId) : [];

  return {
    summaryHtml: testsCardSummaryHtml(coverage.summary),
    bannerHidden: !legacy || viewOnly,
    unassignedHidden: !(loose.length > 0 && !viewOnly),
    unassignedText: 'Unassigned traces (' + loose.length + ' view' + (loose.length === 1 ? '' : 's') + ')',
    noTestsHidden: coverage.tests.length > 0,
    noTestsText: euts.length === 0
      ? 'No tests yet. Add a test to create the first EUT, operating mode and planned view set.'
      : 'No tests yet. Add a test for this EUT, or organize the existing views.',
    eutSelectHtml: euts.length
      ? euts.map((eut) => testsOptionHtml(eut.id, eut.name + (eut.serial ? ' · ' + eut.serial : ''), selectedEutId)).join('')
      : '<option value="">No EUTs</option>',
    eutSelectDisabled: euts.length === 0,
    modeSelectHtml: modes.length
      ? modes.map((mode) => testsOptionHtml(mode.id, mode.name, selectedModeId)).join('')
      : '<option value="">' + (euts.length ? 'No modes' : '—') + '</option>',
    modeSelectDisabled: modes.length === 0,
    listHtml: testsCardListHtml(project, tests, activeTest),
    emptyHidden: tests.length > 0,
    emptyText: !selectedModeId
      ? (euts.length ? 'Choose an operating mode.' : 'No EUTs yet — Add test creates one.')
      : 'No tests in this mode. Use + Add test.',
    importTargetHtml: activeTest
      ? 'Import Traces targets <strong>' + escHtml(testsCardPath(project, activeTest)) + '</strong>'
      : 'Import Traces lands as unassigned views until you choose a test.',
  };
}
