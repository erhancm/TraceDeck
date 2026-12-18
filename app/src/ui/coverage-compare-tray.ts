// Coverage comparison tray: the compare-mode button, kind badge, picked-measurement
// chips, hint and Compare/Clear button state shown above the Coverage matrix. Pure
// view-model plus chip HTML string builder with explicit state — no DOM or globals, so
// the caller passes the ordered picks and active flag and applies the result.

import { escHtml } from '../core/format';
import { CATEGORY_LABELS, CATEGORY_UNITS } from '../core/emission';
import {
  comparisonColorClass,
  comparisonPickName,
} from '../compare/model';
import { comparisonPickKey, type ComparisonPick } from '../state/organizer-compare';
import { testCategory } from '../state/organizer-views';
import type { EmissionCategory, Project } from '../types/project';

export interface CoverageCompareTrayContext {
  active: boolean;
}

export interface CoverageCompareTrayPick {
  index: number;
  key: string;
  name: string;
  colorClass: string;
}

export interface CoverageCompareTrayKind {
  categoryKey: EmissionCategory;
  category: string;
  unit: string;
}

export interface CoverageCompareTrayState {
  active: boolean;
  trayHidden: boolean;
  modeText: string;
  hintHidden: boolean;
  hintText: string;
  kind: CoverageCompareTrayKind | null;
  picks: CoverageCompareTrayPick[];
  runDisabled: boolean;
  runTitle: string;
  runText: string;
  clearDisabled: boolean;
}

/** Derive every rendered value of the comparison tray from the current picks. */
export function coverageCompareTrayState(
  project: Project,
  picks: ComparisonPick[],
  context: CoverageCompareTrayContext,
): CoverageCompareTrayState {
  const list = Array.isArray(picks) ? picks : [];
  const tests = project.tests || {};
  const firstTest = list.length ? tests[list[0].testId] : null;
  const categoryKey = firstTest ? testCategory(firstTest) : null;
  const category = categoryKey ? (CATEGORY_LABELS[categoryKey] || 'Radiated') : '';
  const unit = categoryKey ? (CATEGORY_UNITS[categoryKey] || '') : '';

  const categories: Record<string, boolean> = {};
  list.forEach((pick) => {
    const test = tests[pick.testId];
    if (test) categories[test.category] = true;
  });
  const mixed = Object.keys(categories).length > 1;

  return {
    active: context.active,
    trayHidden: !(context.active || list.length > 0),
    modeText: context.active ? '✓ Compare mode' : '⇄ Compare',
    hintHidden: !context.active && list.length === 0,
    hintText: context.active
      ? 'Compare mode: click a role cell (H/V or L/N) to add it; click one again to take it out.'
        + (category ? ' Comparing ' + category + ' measurements · ' + unit + '.' : '')
      : 'Tip: Ctrl/⌘-click a cell, or turn on Compare mode, to pick measurements for the overlay.',
    kind: categoryKey
      ? { categoryKey, category, unit }
      : null,
    picks: list.map((pick, index) => ({
      index,
      key: comparisonPickKey(pick.testId, pick.view),
      name: comparisonPickName(project, pick),
      colorClass: comparisonColorClass(index),
    })),
    runDisabled: list.length < 2 || mixed,
    runTitle: mixed
      ? 'Radiated and conducted measurements cannot share a comparison.'
      : 'Overlay the picked measurements',
    runText: 'Compare' + (list.length ? ' ' + list.length : ''),
    clearDisabled: list.length === 0,
  };
}

/** The inner HTML of the chips container: kind badge plus one removable chip per pick. */
export function coverageCompareTrayChipsHtml(state: CoverageCompareTrayState): string {
  if (!state.picks.length) {
    return '<span class="tg-compare-chip-empty">No measurements picked yet — click a role cell (H/V or L/N).</span>';
  }
  const kind = state.kind
    ? '<span class="tg-compare-kind tg-compare-kind-' + escHtml(state.kind.categoryKey) + '"><span class="tg-compare-kind-dot"></span>'
      + escHtml(state.kind.category) + ' · ' + escHtml(state.kind.unit) + '</span>'
    : '';
  return kind + state.picks.map((pick) => (
    '<span class="tg-compare-chip" title="' + escHtml(pick.name) + '">'
    + '<span class="tg-compare-dot ' + pick.colorClass + '"></span>'
    + '<span class="tg-compare-chip-label">' + escHtml(pick.name) + '</span>'
    + '<button type="button" data-tg-compare-remove="' + escHtml(pick.key) + '" title="' + escHtml('Remove ' + pick.name + ' from comparison') + '" aria-label="' + escHtml('Remove ' + pick.name + ' from comparison') + '">×</button>'
    + '</span>'
  )).join('');
}
