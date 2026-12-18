// Test templates for the Tests card's Add-test dialog: the per-category standard
// presets (range, antenna/LISN, detector, limit keys) and the draft mutation that
// applies one. Pure data + draft helpers — no DOM or store singleton.

import { categoryDefaultViews } from '../core/emission';
import { polarityForView } from './organizer';
import type {
  EmissionCategory,
  TestPolarity,
  TestViewKind,
} from '../types/project';

export interface TestTemplate {
  standard: string;
  name: string;
  rangeMin: number;
  rangeMax: number;
  antenna: string;
  distance: string;
  detector: string;
  limitKey: string;
  lanes?: TestViewKind[];
  limits?: Record<string, string>;
}

// Test templates are per emission category: a radiated test has an antenna and a
// 30 MHz+ band, a conducted one has a LISN and the 150 kHz–30 MHz mains band. The
// category picker decides which set the dialog offers.
export const TEST_TEMPLATES: Record<EmissionCategory, Record<string, TestTemplate>> = {
  radiated: {
    cispr11b: {
      standard: 'CISPR 11 Class B (3 m)', name: 'CISPR 11 Class B (3 m)',
      rangeMin: 30, rangeMax: 1000, antenna: 'Biconical / log-periodic', distance: '3 m',
      detector: 'QP', limitKey: 'limit-cispr11-b-3m',
    },
    cispr11a: {
      standard: 'CISPR 11 Class A (3 m)', name: 'CISPR 11 Class A (3 m)',
      rangeMin: 30, rangeMax: 1000, antenna: 'Biconical / log-periodic', distance: '3 m',
      detector: 'QP', limitKey: 'limit-cispr11-a-3m',
    },
    do160g: {
      standard: 'DO-160G Cat H', name: 'DO-160G Cat H',
      rangeMin: 30, rangeMax: 6000, antenna: 'Rod / loop / horn', distance: '1 m',
      detector: 'Peak', limitKey: 'limit-do160-cat-h',
    },
    custom: {
      standard: '', name: '', rangeMin: 30, rangeMax: 1000, antenna: '', distance: '',
      detector: 'QP', limitKey: '',
    },
  },
  conducted: {
    // A conducted test is one mains conductor with one view per detector. The
    // template carries both CISPR 11 staircases, so the QP tab opens with the QP
    // limit and the Average tab with the Average limit: no limit setup by hand.
    cispr11b: {
      standard: 'CISPR 11 Class B (CE)', name: 'CISPR 11 Class B (CE)',
      rangeMin: 0.15, rangeMax: 30, antenna: 'LISN (50 Ω / 50 µH)', distance: '',
      detector: 'QP', limitKey: '',
      lanes: ['qp', 'avg'],
      limits: { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' },
    },
    cispr11a: {
      standard: 'CISPR 11 Class A (CE)', name: 'CISPR 11 Class A (CE)',
      rangeMin: 0.15, rangeMax: 30, antenna: 'LISN (50 Ω / 50 µH)', distance: '',
      detector: 'QP', limitKey: '',
      lanes: ['qp', 'avg'],
      limits: { qp: 'limit-cispr11-a-qp-ce', avg: 'limit-cispr11-a-avg-ce' },
    },
    cispr32b: {
      standard: 'CISPR 32 Class B (CE)', name: 'CISPR 32 Class B (CE)',
      rangeMin: 0.15, rangeMax: 30, antenna: 'LISN (50 Ω / 50 µH)', distance: '',
      detector: 'QP', limitKey: '',
      lanes: ['qp', 'avg'],
      limits: { qp: 'limit-cispr32-b-qp-ce', avg: 'limit-cispr32-b-avg-ce' },
    },
    custom: {
      standard: '', name: '', rangeMin: 0.15, rangeMax: 30, antenna: 'LISN', distance: '',
      detector: 'QP', limitKey: '', lanes: ['qp', 'avg'], limits: {},
    },
  },
};

export const TEST_TEMPLATE_ORDER: Record<EmissionCategory, string[]> = {
  radiated: ['cispr11b', 'cispr11a', 'do160g', 'custom'],
  conducted: ['cispr11b', 'cispr11a', 'cispr32b', 'custom'],
};

export interface TestTemplateDraft {
  category: EmissionCategory;
  template?: string | null;
  standard?: string;
  name?: string;
  rangeMin?: number;
  rangeMax?: number;
  antenna?: string;
  distance?: string;
  detector?: string;
  limitKey?: string;
  lanes?: TestViewKind[];
  limits?: Record<string, string>;
  conductors?: string[];
  expectedPols?: TestPolarity[];
}

/** Resolve a template key within a category, falling back to that category's blank. */
export function testTemplateDefaults(
  key: string | null | undefined,
  category: string | null | undefined,
): TestTemplate {
  const set = (TEST_TEMPLATES as Record<string, Record<string, TestTemplate>>)[String(category)]
    || TEST_TEMPLATES.radiated;
  return (key ? set[key] : undefined) || set.custom || TEST_TEMPLATES.radiated.custom;
}

/** Label shown in the template picker; the blank preset has its own wording. */
export function testTemplateLabel(
  key: string,
  category: string | null | undefined,
): string {
  if (key === 'custom') return 'Custom / blank';
  const t = testTemplateDefaults(key, category);
  return t.name || key;
}

/** Template keys the Add-test dialog offers for a category, in display order. */
export function testTemplateOrder(category: string | null | undefined): string[] {
  return (TEST_TEMPLATE_ORDER as Record<string, string[]>)[String(category)]
    || TEST_TEMPLATE_ORDER.radiated;
}

/** Fill the draft's setup from a template, keeping the category's roles. */
export function applyTestTemplateToDraft(
  d: TestTemplateDraft,
  templateKey?: string | null,
): void {
  const t = testTemplateDefaults(templateKey || d.template, d.category);
  d.standard = t.standard || '';
  d.rangeMin = t.rangeMin;
  d.rangeMax = t.rangeMax;
  d.antenna = t.antenna || '';
  d.distance = t.distance || '';
  d.detector = t.detector || 'QP';
  d.limitKey = t.limitKey || '';
  d.lanes = (t.lanes || categoryDefaultViews(d.category)).slice();
  d.limits = { ...(t.limits || {}) };
  d.expectedPols = d.lanes
    .map((view) => polarityForView(view))
    .filter((p): p is TestPolarity => p !== null);
  if (d.category === 'conducted') {
    if (!Array.isArray(d.conductors) || !d.conductors.length) d.conductors = ['L', 'N'];
  } else {
    d.conductors = [];
  }
  if (t.name) d.name = t.name;
}
