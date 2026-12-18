import { describe, expect, test } from 'vitest';
import { limitDataEqual, limitStyleKey } from '../src/report/limit-picker';

const line = (overrides: Record<string, unknown> = {}) => ({
  label: 'CISPR 11 Class A (3m)',
  color: '#ef4444',
  thickness: 2,
  dashType: 'dashed',
  offsetDb: 0,
  data: [{ x: 30, y: 50 }, { x: 230, y: 57.5 }],
  ...overrides,
});

describe('export limit picker identity', () => {
  test('the style key ignores the points but keeps every identifying field', () => {
    const base = line();
    expect(limitStyleKey(base)).toBe(limitStyleKey(line()));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ label: 'Other' })));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ color: '#f59e0b' })));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ thickness: 3 })));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ dashType: 'solid' })));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ offsetDb: -3 })));
    expect(limitStyleKey(base)).not.toBe(limitStyleKey(line({ data: [{ x: 30, y: 50 }] })));
  });

  test('the style key applies the same defaults as the picker', () => {
    expect(limitStyleKey({})).toBe(limitStyleKey({
      label: '', color: '#ef4444', thickness: 2, dashType: 'dashed', offsetDb: 0, data: [],
    }));
    expect(limitStyleKey({ label: 'x', thickness: 0, offsetDb: '' }))
      .toBe(limitStyleKey({ label: 'x', thickness: 2, offsetDb: 0 }));
    expect(limitStyleKey(null)).toBe(limitStyleKey({}));
  });

  test('point lists have to match exactly, point by point', () => {
    const base = line();
    expect(limitDataEqual(base.data, line().data)).toBe(true);
    expect(limitDataEqual(base.data, [{ x: 30, y: 50 }, { x: 230, y: 57.5 }])).toBe(true);
    expect(limitDataEqual(base.data, [{ x: 30, y: 50 }, { x: 230, y: 58 }])).toBe(false);
    expect(limitDataEqual(base.data, [{ x: 30, y: 50 }])).toBe(false);
    expect(limitDataEqual(base.data, [{ x: 30, y: 50 }, { x: 230, y: 57.5 }, { x: 1000, y: 57.5 }])).toBe(false);
  });

  test('the coercions match the picker: numeric strings, missing points and NaN', () => {
    expect(limitDataEqual([{ x: '30', y: '50' }], [{ x: 30, y: 50 }])).toBe(true);
    expect(limitDataEqual([null], [{ x: 0, y: 0 }])).toBe(true);
    expect(limitDataEqual([{}, {}], [{ x: NaN, y: NaN }, { x: NaN, y: NaN }])).toBe(true);
    expect(limitDataEqual(undefined, [])).toBe(true);
    expect(limitDataEqual([{ x: 0, y: 1 }], [{ x: -0, y: 1 }])).toBe(true);
  });
});
