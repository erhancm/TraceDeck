// Add-test dialog draft helpers: build the initial draft from an optional
// prefill, derive the category's view roles, validate step 1, merge template
// defaults when stepping to setup, and expand the draft into one test record
// per mains conductor. Pure draft logic; the viewer owns DOM, alerts, repaint
// and the organizer writes.

import {
  CONDUCTOR_LABELS,
  categoryDefaultViews,
  categoryPolarities,
  categoryViews,
  inferEmissionCategory,
  isConductor,
  isEmissionCategory,
} from '../core/emission';
import { polarityForView } from '../state/organizer';
import {
  applyTestTemplateToDraft,
  testTemplateDefaults,
  testTemplateOrder,
  type TestTemplateDraft,
} from '../state/test-templates';
import type {
  Conductor,
  EmissionCategory,
  Project,
  TestPolarity,
  TestViewKind,
} from '../types/project';

export interface AddTestPrefill {
  eutId?: string | null;
  modeId?: string | null;
  rangeMin?: number;
  rangeMax?: number;
  category?: string | null;
  standard?: string | null;
  name?: string | null;
  antenna?: string | null;
  distance?: string | null;
  detector?: string | null;
  limitKey?: string | null;
  expectedPols?: TestPolarity[];
}

export interface AddTestDraft extends TestTemplateDraft {
  step: 1 | 2;
  category: EmissionCategory;
  template: string;
  eutId: string;
  modeId: string;
  newEutName: string;
  newEutSerial: string;
  newEutModel: string;
  newEutCustomer: string;
  newModeName: string;
  newModeCondition: string;
  name: string;
  standard: string;
  rangeMin: number;
  rangeMax: number;
  antenna: string;
  distance: string;
  detector: string;
  limitKey: string;
  lanes: TestViewKind[];
  limits: Record<string, string>;
  conductors: Conductor[];
  expectedPols: TestPolarity[];
  notes: string;
}

export interface AddTestDraftContext {
  project: Project;
  selectedEutId?: string | null;
  selectedModeId?: string | null;
}

/** The draft a fresh Add-test dialog opens with, seeded from an optional prefill. */
export function createAddTestDraft(
  prefill: AddTestPrefill | null | undefined,
  ctx: AddTestDraftContext,
): AddTestDraft {
  const p = prefill || {};
  const project = ctx.project;
  const euts = project.euts || {};
  const modes = project.modes || {};
  const eut = p.eutId && euts[p.eutId] ? euts[p.eutId] : null;
  const mode = p.modeId && modes[p.modeId] ? modes[p.modeId] : null;
  const rangeMin = Number.isFinite(Number(p.rangeMin)) ? Number(p.rangeMin) : 30;
  const rangeMax = Number.isFinite(Number(p.rangeMax)) ? Number(p.rangeMax) : 1000;
  const category: EmissionCategory = isEmissionCategory(p.category)
    ? p.category
    : inferEmissionCategory({
      text: p.standard || '',
      rangeMin,
      rangeMax,
    });
  const template = p.standard === 'DO-160G Cat H'
    ? 'do160g'
    : (category === 'conducted' ? 'custom' : 'custom');
  const t = testTemplateDefaults(template, category);
  const lanes = (t.lanes || categoryDefaultViews(category)).slice();
  const draft: AddTestDraft = {
    step: 1,
    category,
    template,
    eutId: eut ? eut.id : (ctx.selectedEutId || '__new__'),
    modeId: mode ? mode.id : (ctx.selectedModeId || '__new__'),
    newEutName: '', newEutSerial: '', newEutModel: '', newEutCustomer: '',
    newModeName: '', newModeCondition: '',
    name: p.name || p.standard || t.name || '',
    standard: p.standard || t.standard || '',
    rangeMin: p.rangeMin || t.rangeMin || rangeMin,
    rangeMax: p.rangeMax || t.rangeMax || rangeMax,
    antenna: p.antenna || t.antenna || '',
    distance: p.distance || t.distance || '',
    detector: p.detector || t.detector || 'QP',
    limitKey: p.limitKey || t.limitKey || '',
    lanes,
    limits: { ...(t.limits || {}) },
    conductors: category === 'conducted' ? ['L', 'N'] : [],
    expectedPols: lanes
      .map((view) => polarityForView(view))
      .filter((pol): pol is TestPolarity => pol !== null),
    notes: '',
  };
  if (p.expectedPols && p.expectedPols.length) {
    draft.expectedPols = p.expectedPols.slice();
  }
  return draft;
}

/** View roles the draft's test type plans, in display order. */
export function addTestDialogRoles(category: EmissionCategory): TestViewKind[] {
  return category === 'conducted'
    ? categoryDefaultViews(category)
    : categoryViews(category);
}

/** Drop expected polarities the category cannot measure; reset to its full set when none remain. */
export function normalizeAddTestExpectedPols(draft: TestTemplateDraft): void {
  if (!draft.category) return;
  const validPols = categoryPolarities(draft.category);
  if (
    !Array.isArray(draft.expectedPols)
    || !draft.expectedPols.some((pol) => validPols.indexOf(pol) !== -1)
  ) {
    draft.expectedPols = validPols.slice();
  }
}

/** The alert message that blocks Next on step 1, or null when the scope is complete. */
export function addTestStep1Error(draft: AddTestDraft): string | null {
  const newEut = draft.eutId === '__new__';
  const newMode = draft.modeId === '__new__';
  if (newEut && !draft.newEutName.trim()) return 'Give the new EUT a name.';
  if (newMode && !draft.newModeName.trim()) return 'Give the new operating mode a name.';
  if (!newEut && !draft.eutId) return 'Choose an EUT.';
  if (!newMode && !draft.modeId) return 'Choose an operating mode.';
  return null;
}

/** Apply the chosen template's defaults to the draft as Next moves to setup. */
export function applyAddTestNextDefaults(draft: AddTestDraft): void {
  const t = testTemplateDefaults(draft.template, draft.category);
  if (!draft.name.trim()) draft.name = t.name || 'Test';
  if (draft.template !== 'custom') {
    draft.standard = t.standard;
    draft.rangeMin = t.rangeMin;
    draft.rangeMax = t.rangeMax;
    draft.antenna = draft.antenna || t.antenna;
    draft.distance = draft.distance || t.distance;
    draft.detector = t.detector;
    draft.limitKey = draft.limitKey || t.limitKey;
  }
  if (!draft.standard) draft.standard = t.standard || draft.standard;
  draft.expectedPols = draft.expectedPols && draft.expectedPols.length
    ? draft.expectedPols
    : categoryPolarities(draft.category);
}

export interface AddTestCreateEntry {
  name: string;
  conductor?: Conductor;
  limitKeys: Record<string, string>;
}

export interface AddTestCreatePlan {
  /** Alert text when the draft cannot be created yet, else null. */
  error: string | null;
  expected: TestPolarity[];
  entries: AddTestCreateEntry[];
}

/** Expand the draft into one test record per mains conductor (or one for radiated). */
export function addTestCreatePlan(draft: AddTestDraft): AddTestCreatePlan {
  const validPols = categoryPolarities(draft.category);
  const expected = (draft.expectedPols || []).filter((pol) => validPols.indexOf(pol) !== -1);
  if (!expected.length) {
    return { error: 'Choose at least one expected view.', expected, entries: [] };
  }
  const conductors: Array<Conductor | null> = draft.category === 'conducted'
    ? ((draft.conductors && draft.conductors.length)
      ? draft.conductors.filter(isConductor)
      : ['L'])
    : [null];
  const source = draft.category === 'conducted' && conductors.length === 0
    ? ['L' as Conductor]
    : conductors;
  const laneLimits: Record<string, string> = {};
  if (draft.category === 'conducted') {
    Object.keys(draft.limits || {}).forEach((view) => { laneLimits[view] = draft.limits[view]; });
  }
  const entries = source.map((conductor) => {
    // The conductor is part of the test's name even when it is the only one: the
    // tree shows the name, and "CISPR 11 Class B · Neutral" must not read as Line.
    const suffix = conductor ? ' · ' + CONDUCTOR_LABELS[conductor] : '';
    return {
      name: draft.name + suffix,
      ...(conductor ? { conductor } : {}),
      limitKeys: { ...laneLimits },
    };
  });
  return { error: null, expected, entries };
}

/** Template preset chosen first when the reader switches the test type. */
function addTestFirstTemplate(category: EmissionCategory): string {
  return testTemplateOrder(category)[0];
}

/** Re-apply a category's first template after switching the test type in step 1. */
export function applyAddTestCategory(draft: AddTestDraft, category: EmissionCategory): void {
  draft.category = category;
  draft.template = addTestFirstTemplate(category);
  draft.expectedPols = categoryPolarities(category);
  applyTestTemplateToDraft(draft, draft.template);
}
