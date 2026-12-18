import { describe, expect, test } from 'vitest';
import {
  TEST_TEMPLATES,
  TEST_TEMPLATE_ORDER,
  testTemplateDefaults,
  testTemplateLabel,
  testTemplateOrder,
  applyTestTemplateToDraft,
  type TestTemplateDraft,
} from '../src/state/test-templates';

describe('test template table', () => {
  test('each category offers its own ordered presets', () => {
    expect(TEST_TEMPLATE_ORDER.radiated).toEqual(['cispr11b', 'cispr11a', 'do160g', 'custom']);
    expect(TEST_TEMPLATE_ORDER.conducted).toEqual(['cispr11b', 'cispr11a', 'cispr32b', 'custom']);
    expect(Object.keys(TEST_TEMPLATES.radiated).sort())
      .toEqual([...TEST_TEMPLATE_ORDER.radiated].sort());
    expect(Object.keys(TEST_TEMPLATES.conducted).sort())
      .toEqual([...TEST_TEMPLATE_ORDER.conducted].sort());
  });

  test('radiated and conducted presets keep their ranges and limit keys', () => {
    expect(TEST_TEMPLATES.radiated.cispr11b).toMatchObject({
      standard: 'CISPR 11 Class B (3 m)', rangeMin: 30, rangeMax: 1000,
      antenna: 'Biconical / log-periodic', distance: '3 m', detector: 'QP',
      limitKey: 'limit-cispr11-b-3m',
    });
    expect(TEST_TEMPLATES.radiated.do160g).toMatchObject({
      standard: 'DO-160G Cat H', rangeMin: 30, rangeMax: 6000, distance: '1 m',
      detector: 'Peak', limitKey: 'limit-do160-cat-h',
    });
    expect(TEST_TEMPLATES.conducted.cispr11b).toMatchObject({
      standard: 'CISPR 11 Class B (CE)', rangeMin: 0.15, rangeMax: 30,
      antenna: 'LISN (50 Ω / 50 µH)', lanes: ['qp', 'avg'],
      limits: { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' },
    });
    expect(TEST_TEMPLATES.conducted.cispr32b.limits)
      .toEqual({ qp: 'limit-cispr32-b-qp-ce', avg: 'limit-cispr32-b-avg-ce' });
  });
});

describe('testTemplateDefaults', () => {
  test('resolves a known preset in the chosen category', () => {
    expect(testTemplateDefaults('cispr11a', 'radiated').standard).toBe('CISPR 11 Class A (3 m)');
    expect(testTemplateDefaults('cispr11a', 'conducted').standard).toBe('CISPR 11 Class A (CE)');
  });

  test('the same key can mean different presets per category', () => {
    expect(testTemplateDefaults('cispr11b', 'radiated').antenna).toBe('Biconical / log-periodic');
    expect(testTemplateDefaults('cispr11b', 'conducted').antenna).toBe('LISN (50 Ω / 50 µH)');
  });

  test('an unknown key falls back to the category blank template', () => {
    expect(testTemplateDefaults('ghost', 'radiated')).toEqual(TEST_TEMPLATES.radiated.custom);
    expect(testTemplateDefaults('ghost', 'conducted')).toEqual(TEST_TEMPLATES.conducted.custom);
  });

  test('a missing key or unknown category falls back safely', () => {
    expect(testTemplateDefaults(null, 'radiated')).toEqual(TEST_TEMPLATES.radiated.custom);
    expect(testTemplateDefaults('cispr11b', 'acoustic')).toEqual(TEST_TEMPLATES.radiated.cispr11b);
  });
});

describe('testTemplateLabel', () => {
  test('the blank preset has a stable wording', () => {
    expect(testTemplateLabel('custom', 'radiated')).toBe('Custom / blank');
    expect(testTemplateLabel('custom', 'conducted')).toBe('Custom / blank');
  });

  test('a preset uses its name; an unknown key shows itself', () => {
    expect(testTemplateLabel('do160g', 'radiated')).toBe('DO-160G Cat H');
    expect(testTemplateLabel('do160g', 'conducted')).toBe('do160g');
  });
});

describe('testTemplateOrder', () => {
  test('known categories return their own order; unknown falls back to radiated', () => {
    expect(testTemplateOrder('conducted')).toEqual(['cispr11b', 'cispr11a', 'cispr32b', 'custom']);
    expect(testTemplateOrder('acoustic')).toEqual(TEST_TEMPLATE_ORDER.radiated);
  });
});

describe('applyTestTemplateToDraft', () => {
  test('a radiated preset fills the setup and its H/V roles', () => {
    const d = {
      category: 'radiated' as const, template: 'cispr11b',
      name: 'Old name', standard: 'old', rangeMin: 1, rangeMax: 2,
      antenna: 'old', distance: 'old', detector: 'AVG', limitKey: 'old',
      lanes: ['qp' as const], limits: { qp: 'stale' }, conductors: ['L'],
      expectedPols: ['QP' as const],
    };
    applyTestTemplateToDraft(d, 'do160g');
    expect(d).toEqual({
      category: 'radiated', template: 'cispr11b',
      name: 'DO-160G Cat H', standard: 'DO-160G Cat H', rangeMin: 30, rangeMax: 6000,
      antenna: 'Rod / loop / horn', distance: '1 m', detector: 'Peak',
      limitKey: 'limit-do160-cat-h',
      lanes: ['horizontal', 'vertical'], limits: {}, conductors: [],
      expectedPols: ['H', 'V'],
    });
  });

  test('a conducted preset fills both lanes and the per-view limits', () => {
    const d = {
      category: 'conducted' as const, template: 'custom',
      name: 'Custom', standard: '', rangeMin: 0, rangeMax: 0,
      antenna: '', distance: '', detector: 'QP', limitKey: '',
      lanes: undefined, limits: undefined, conductors: undefined, expectedPols: undefined,
    };
    applyTestTemplateToDraft(d, 'cispr11b');
    expect(d).toEqual({
      category: 'conducted', template: 'custom',
      name: 'CISPR 11 Class B (CE)', standard: 'CISPR 11 Class B (CE)',
      rangeMin: 0.15, rangeMax: 30, antenna: 'LISN (50 Ω / 50 µH)', distance: '',
      detector: 'QP', limitKey: '',
      lanes: ['qp', 'avg'],
      limits: { qp: 'limit-cispr11-b-qp-ce', avg: 'limit-cispr11-b-avg-ce' },
      conductors: ['L', 'N'],
      expectedPols: ['QP', 'AVG'],
    });
  });

  test('conducted keeps a chosen conductor list but the blank radiated preset clears it', () => {
    const d: TestTemplateDraft = {
      category: 'conducted', template: 'custom',
      name: '', standard: '', rangeMin: 0, rangeMax: 0, antenna: '', distance: '',
      detector: 'QP', limitKey: '', lanes: ['qp' as const],
      limits: { qp: 'x' }, conductors: ['PE'], expectedPols: ['QP' as const],
    };
    applyTestTemplateToDraft(d, 'cispr11a');
    expect(d.conductors).toEqual(['PE']);
    expect(d.limits).toEqual({ qp: 'limit-cispr11-a-qp-ce', avg: 'limit-cispr11-a-avg-ce' });
    d.category = 'radiated';
    applyTestTemplateToDraft(d, 'custom');
    expect(d.conductors).toEqual([]);
    expect(d.lanes).toEqual(['horizontal', 'vertical']);
    expect(d.limits).toEqual({});
    // The blank preset has no name of its own, so the previous name stays.
    expect(d.name).toBe('CISPR 11 Class A (CE)');
  });

  test('omitting the key uses the draft template; a blank preset keeps its own name', () => {
    const d = {
      category: 'radiated' as const, template: 'cispr11a',
      name: 'My test', standard: '', rangeMin: 0, rangeMax: 0,
      antenna: '', distance: '', detector: 'QP', limitKey: '',
      lanes: undefined, limits: undefined, conductors: undefined, expectedPols: undefined,
    };
    applyTestTemplateToDraft(d);
    expect(d.standard).toBe('CISPR 11 Class A (3 m)');
    expect(d.name).toBe('CISPR 11 Class A (3 m)');
    const blank = { ...d, template: 'custom', name: 'Keep me' };
    applyTestTemplateToDraft(blank);
    expect(blank.name).toBe('Keep me');
    expect(blank.limitKey).toBe('');
  });
});
