// Creation helpers for the EUT -> mode -> test organizer: adding a new EUT,
// operating mode, or test with unique names and category-derived defaults, plus
// the unique-name helpers used by creation and rename.
// Extracted from organizer.ts (items 020 and 021) to keep that module under the
// megafile limit. This module depends on organizer.ts for ensureOrganizer and the
// lookup helpers; organizer.ts does not import it back, so there is no cycle.

import type {
  Project,
  EutRecord,
  OperatingModeRecord,
  TestRecord,
  EmissionCategory,
  TestPolarity,
  TestViewKind,
  Conductor,
} from '../types/project';
import { genId } from '../core/format';
import {
  categoryDefaultViews,
  categoryPolarities,
  inferEmissionCategory,
  isConductor,
  isEmissionCategory,
} from '../core/emission';
import {
  ensureOrganizer,
  modesForEut,
  testsForMode,
} from './organizer';
import {
  POLARITY_VIEW,
  VIEW_POLARITY,
  coerceViewForCategory,
} from './organizer-views';

function uniqueName(existing: string[], desired: string, fallback: string): string {
  const base = (desired || '').trim() || fallback;
  const taken = new Set(existing.map((n) => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`.toLowerCase())) n++;
  return `${base} (${n})`;
}

export function uniqueEutName(project: Project, desired: string, excludeId?: string): string {
  const p = ensureOrganizer(project);
  return uniqueName(
    Object.keys(p.euts).filter((id) => id !== excludeId).map((id) => p.euts[id].name),
    desired,
    'EUT',
  );
}

export function uniqueModeName(project: Project, eutId: string, desired: string, excludeId?: string): string {
  const p = ensureOrganizer(project);
  return uniqueName(
    Object.keys(p.modes)
      .filter((id) => id !== excludeId && p.modes[id].eutId === eutId)
      .map((id) => p.modes[id].name),
    desired,
    'Mode',
  );
}

export function uniqueTestName(project: Project, modeId: string, desired: string, excludeId?: string): string {
  const p = ensureOrganizer(project);
  return uniqueName(
    Object.keys(p.tests)
      .filter((id) => id !== excludeId && p.tests[id].modeId === modeId)
      .map((id) => p.tests[id].name),
    desired,
    'Test',
  );
}

export interface AddEutInput {
  name?: string;
  model?: string;
  serial?: string;
  config?: string;
  firmware?: string;
  customer?: string;
  notes?: string;
}

export function addEut(project: Project, input: AddEutInput = {}): EutRecord {
  const p = ensureOrganizer(project);
  const eut: EutRecord = {
    id: genId('eut_', '_', 6),
    name: uniqueEutName(project, input.name || ''),
    model: input.model || '',
    serial: input.serial || '',
    config: input.config || '',
    firmware: input.firmware || '',
    customer: input.customer || '',
    notes: input.notes || '',
    order: p.euts ? Object.keys(p.euts).length : 0,
    modeIds: [],
  };
  p.euts[eut.id] = eut;
  return eut;
}

export interface AddModeInput {
  name?: string;
  condition?: string;
  notes?: string;
}

export function addMode(project: Project, eutId: string, input: AddModeInput = {}): OperatingModeRecord | null {
  const p = ensureOrganizer(project);
  if (!p.euts[eutId]) return null;
  const mode: OperatingModeRecord = {
    id: genId('mode_', '_', 6),
    eutId,
    name: uniqueModeName(project, eutId, input.name || ''),
    condition: input.condition || '',
    notes: input.notes || '',
    order: modesForEut(project, eutId).length,
  };
  p.modes[mode.id] = mode;
  const eut = p.euts[eutId];
  if (!eut.modeIds.includes(mode.id)) eut.modeIds.push(mode.id);
  return mode;
}

export interface AddTestInput {
  eutId: string;
  modeId: string;
  name?: string;
  category?: EmissionCategory;
  standard?: string;
  rangeMin?: number;
  rangeMax?: number;
  antenna?: string;
  distance?: string;
  detector?: string;
  limitKey?: string;
  expectedPols?: TestPolarity[];
  /** Conducted only: which mains conductor this test measures. Defaults to Line. */
  conductor?: Conductor;
  /** Per-view limit keys, e.g. the QP and Average staircases a CISPR 11 template brings. */
  limitKeys?: Partial<Record<TestViewKind, string>>;
  notes?: string;
}

export function addTest(project: Project, input: AddTestInput): TestRecord | null {
  const p = ensureOrganizer(project);
  if (!p.euts[input.eutId] || !p.modes[input.modeId]) return null;
  if (p.modes[input.modeId].eutId !== input.eutId) return null;
  const modeTests = testsForMode(project, input.modeId);
  const rangeMin = Number.isFinite(Number(input.rangeMin)) ? Number(input.rangeMin) : 30;
  const rangeMax = Number.isFinite(Number(input.rangeMax)) ? Number(input.rangeMax) : 1000;
  const standard = (input.standard || '').trim();
  const category = isEmissionCategory(input.category)
    ? input.category
    : inferEmissionCategory({
      text: [standard, input.name || ''].filter(Boolean).join(' '),
      rangeMin,
      rangeMax,
    });
  const allowedPols = categoryPolarities(category);
  const defaultPols = categoryDefaultViews(category)
    .map((view) => VIEW_POLARITY[view])
    .filter((pol): pol is TestPolarity => !!pol);
  const expected: TestPolarity[] = [];
  (input.expectedPols || []).forEach((pol) => {
    const view = POLARITY_VIEW[pol];
    if (!view) return;
    const coerced = coerceViewForCategory(view, category);
    const next = VIEW_POLARITY[coerced];
    if (next && allowedPols.indexOf(next) !== -1 && expected.indexOf(next) === -1) expected.push(next);
  });
  const test: TestRecord = {
    id: genId('test_', '_', 6),
    eutId: input.eutId,
    modeId: input.modeId,
    name: uniqueTestName(project, input.modeId, input.name || standard || ''),
    category,
    standard,
    rangeMin,
    rangeMax: rangeMax > rangeMin ? rangeMax : rangeMin,
    antenna: input.antenna || '',
    distance: input.distance || '',
    detector: input.detector || '',
    limitKey: input.limitKey || '',
    expectedPols: expected.length ? expected : defaultPols,
    ...(category === 'conducted'
      ? {
        conductor: isConductor(input.conductor) ? input.conductor : 'L',
        limitKeys: input.limitKeys && typeof input.limitKeys === 'object' ? { ...input.limitKeys } : {},
      }
      : {}),
    notes: input.notes || '',
    order: modeTests.length,
    runIds: [],
    selectedRunByView: {},
  };
  p.tests[test.id] = test;
  if (!p.currentTestId) p.currentTestId = test.id;
  return test;
}

