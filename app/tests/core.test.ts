import { describe, test, expect, vi } from 'vitest';
import {
  locateXIndex,
  getViewportSample,
  logInterpolate,
  computeAutoRange,
  mergeSortedPointsDedupeMax,
} from '../src/core/signal';
import { getLimitAtFreq } from '../src/core/limits';
import { calculatePeaksForTrace, calculatePeaksForPrint } from '../src/core/peaks';
import { escHtml, customFieldDomId, genId } from '../src/core/format';
import { pickTraceColor, traceColors } from '../src/core/color';

function makeTrace(freqs: number[], amps: number[], id = 'test-trace') {
  return { id, freqs: new Float64Array(freqs), amps: new Float64Array(amps) };
}

describe('locateXIndex', () => {
  test('returns 0 for an empty array', () => {
    expect(locateXIndex(new Float64Array([]), 100)).toBe(0);
  });
  test('returns the exact index when the target value is present', () => {
    const f = new Float64Array([30, 100, 300, 500, 1000]);
    expect(locateXIndex(f, 30)).toBe(0);
    expect(locateXIndex(f, 100)).toBe(1);
    expect(locateXIndex(f, 1000)).toBe(4);
  });
  test('returns insertion index between two elements', () => {
    const f = new Float64Array([30, 100, 300, 500, 1000]);
    expect(locateXIndex(f, 200)).toBe(2);
  });
  test('returns 0 below all elements, length above all', () => {
    expect(locateXIndex(new Float64Array([30, 100, 500]), 5)).toBe(0);
    expect(locateXIndex(new Float64Array([30, 100, 500]), 2000)).toBe(3);
  });
  test('single-element array — hit and miss', () => {
    expect(locateXIndex(new Float64Array([42]), 42)).toBe(0);
    expect(locateXIndex(new Float64Array([42]), 10)).toBe(0);
    expect(locateXIndex(new Float64Array([42]), 100)).toBe(1);
  });
});

describe('logInterpolate', () => {
  test('returns v1 at f1, v2 at f2', () => {
    expect(logInterpolate(30, 30, 50, 1000, 57)).toBeCloseTo(50, 10);
    expect(logInterpolate(1000, 30, 50, 1000, 57)).toBeCloseTo(57, 10);
  });
  test('degenerate anchors return max(v1, v2)', () => {
    expect(logInterpolate(100, 100, 40, 100 + 5e-7, 60)).toBe(60);
    expect(logInterpolate(100, 100, 60, 100 + 5e-7, 40)).toBe(60);
  });
  test('interpolates at the logarithmic midpoint', () => {
    expect(logInterpolate(100, 10, 0, 1000, 100)).toBeCloseTo(50, 5);
  });
});

describe('getLimitAtFreq', () => {
  test('CISPR 11 Class A 3 m: 50 below/at 230, 57 above', () => {
    const key = 'limit-cispr11-a-3m';
    expect(getLimitAtFreq(key, 30)).toBe(50);
    expect(getLimitAtFreq(key, 230)).toBe(50);
    expect(getLimitAtFreq(key, 231)).toBe(57);
    expect(getLimitAtFreq(key, 1000)).toBe(57);
  });
  test('CISPR 11 Class B is always 10 dB below Class A', () => {
    expect(getLimitAtFreq('limit-cispr11-b-3m', 100)).toBe(getLimitAtFreq('limit-cispr11-a-3m', 100) - 10);
    expect(getLimitAtFreq('limit-cispr11-b-3m', 500)).toBe(getLimitAtFreq('limit-cispr11-a-3m', 500) - 10);
  });
  test('DO-160 Category H: Infinity outside range, finite inside', () => {
    const key = 'limit-do160-h';
    expect(getLimitAtFreq(key, 0.01)).toBe(Infinity);
    expect(getLimitAtFreq(key, 10000)).toBe(Infinity);
    expect(getLimitAtFreq(key, 0.15)).toBeCloseTo(45.1, 3);
    expect(isFinite(getLimitAtFreq(key, 100))).toBe(true);
  });
  test('unknown key returns Infinity', () => {
    expect(getLimitAtFreq('unknown-standard', 100)).toBe(Infinity);
  });
  test('imported limit interpolates from supplied definitions', () => {
    const key = 'limit-imported-abc';
    const imported = { [key]: { label: 'X', data: [{ x: 100, y: 40 }, { x: 1000, y: 60 }] } };
    expect(getLimitAtFreq(key, 100, imported)).toBeCloseTo(40, 6);
    expect(getLimitAtFreq(key, 1000, imported)).toBeCloseTo(60, 6);
    expect(getLimitAtFreq(key, 50, imported)).toBe(Infinity); // below range
  });
  test('a shifted built-in line is measured from its own points', () => {
    const key = 'limit-cispr11-a-3m';
    const shifted = {
      [key]: {
        label: 'CISPR 11 A +3 dB',
        offsetDb: 3,
        data: [{ x: 30, y: 53 }, { x: 230, y: 53 }, { x: 230, y: 60 }, { x: 1000, y: 60 }],
      },
    };
    expect(getLimitAtFreq(key, 100, shifted)).toBe(53);
    expect(getLimitAtFreq(key, 500, shifted)).toBe(60);
  });
  test('a copied line is measured from its own points', () => {
    const key = 'limit-copy-abc';
    const copied = { [key]: { label: 'Copy', data: [{ x: 30, y: 33 }, { x: 1000, y: 33 }] } };
    expect(getLimitAtFreq(key, 100, copied)).toBe(33);
  });
});

describe('getViewportSample', () => {
  test('returns [] for empty/null freqs', () => {
    expect(getViewportSample(new Float64Array([]), new Float64Array([]), 30, 1000, 100)).toEqual([]);
    expect(getViewportSample(null as unknown as number[], null as unknown as number[], 30, 1000, 100)).toEqual([]);
  });
  test('returns points verbatim when count <= targetPoints', () => {
    const f = new Float64Array([30, 100, 300, 1000]);
    const a = new Float64Array([1, 2, 3, 4]);
    const result = getViewportSample(f, a, 30, 1000, 100);
    expect(result.length).toBe(4);
    expect(result[0]).toEqual({ x: 30, y: 1 });
  });
  test('downsamples when count > targetPoints, ascending x, in-window', () => {
    const n = 1000;
    const f = new Float64Array(Array.from({ length: n }, (_, i) => 30 + i));
    const a = new Float64Array(Array.from({ length: n }, (_, i) => Math.sin(i)));
    const result = getViewportSample(f, a, 30, 1000, 50);
    expect(result.length).toBeLessThan(n);
    for (let i = 1; i < result.length; i++) expect(result[i].x).toBeGreaterThanOrEqual(result[i - 1].x);
    expect(result[0].x).toBeGreaterThanOrEqual(30);
    expect(result[result.length - 1].x).toBeLessThanOrEqual(1029);
    result.forEach((p) => {
      expect(p).toHaveProperty('x');
      expect(p).toHaveProperty('y');
    });
  });
});

describe('calculatePeaksForTrace', () => {
  test('[] when all amplitudes below the active limit', () => {
    const trace = makeTrace(
      Array.from({ length: 200 }, (_, i) => 30 + i),
      Array.from({ length: 200 }, () => 10),
    );
    expect(calculatePeaksForTrace(trace, ['limit-cispr11-a-3m'])).toEqual([]);
  });
  test('[] when no limit keys are active', () => {
    const trace = makeTrace(
      Array.from({ length: 200 }, (_, i) => 30 + i),
      Array.from({ length: 200 }, () => 100),
    );
    expect(calculatePeaksForTrace(trace, [])).toEqual([]);
  });
  test('detects a single local-max spike above CISPR 11 Class A, fields + margin', () => {
    const freqs = Array.from({ length: 200 }, (_, i) => 30 + i);
    const amps = Array.from({ length: 200 }, () => 10);
    amps[100] = 80; // spike well above 50 dBµV
    const peaks = calculatePeaksForTrace(makeTrace(freqs, amps), ['limit-cispr11-a-3m']);
    expect(peaks).toHaveLength(1);
    const p = peaks[0];
    expect(p).toHaveProperty('trace');
    expect(p).toHaveProperty('freq');
    expect(p).toHaveProperty('amp');
    expect(p).toHaveProperty('limitVal');
    expect(p.margin).toBeCloseTo(p.amp - p.limitVal, 10);
    expect(p.amp).toBe(80);
  });
  test('two spikes within one neighborhood — only the taller returned', () => {
    const freqs = Array.from({ length: 300 }, (_, i) => 30 + i);
    const amps = Array.from({ length: 300 }, () => 10);
    amps[100] = 70;
    amps[120] = 80; // within 40 of index 100
    const peaks = calculatePeaksForTrace(makeTrace(freqs, amps), ['limit-cispr11-a-3m']);
    expect(peaks).toHaveLength(1);
    expect(peaks[0].amp).toBe(80);
  });
  test('two spikes farther apart than neighborhood — both returned', () => {
    const freqs = Array.from({ length: 400 }, (_, i) => 30 + i);
    const amps = Array.from({ length: 400 }, () => 10);
    amps[100] = 70;
    amps[250] = 75;
    const peaks = calculatePeaksForTrace(makeTrace(freqs, amps), ['limit-cispr11-a-3m']);
    expect(peaks).toHaveLength(2);
  });
  test('a supplied polyline overrides the compiled-in table', () => {
    const freqs = Array.from({ length: 200 }, (_, i) => 30 + i);
    const amps = Array.from({ length: 200 }, () => 10);
    amps[100] = 55; // above Class A's 50, below the shifted line's 60
    const trace = makeTrace(freqs, amps);
    expect(calculatePeaksForTrace(trace, ['limit-cispr11-a-3m'])).toHaveLength(1);
    const shifted = { 'limit-cispr11-a-3m': [{ f: 30, v: 60 }, { f: 300, v: 60 }] };
    expect(calculatePeaksForTrace(trace, ['limit-cispr11-a-3m'], shifted)).toEqual([]);
  });
});

describe('calculatePeaksForPrint', () => {
  const limits = {
    'limit-imported-a': {
      label: 'Test Limit',
      color: '#f00',
      data: [
        { x: 30, y: 40 },
        { x: 1000, y: 60 },
      ],
    },
  };

  test('[] when no freqs/amps', () => {
    expect(calculatePeaksForPrint({}, limits, { 'limit-imported-a': true })).toEqual([]);
  });

  test('[] when the limit is not checked', () => {
    const trace = { freqs: [30, 500, 1000], amps: [100, 100, 100] };
    expect(calculatePeaksForPrint(trace, limits, { 'limit-imported-a': false })).toEqual([]);
  });

  test('every sample above the interpolated limit is reported (no local-max gate)', () => {
    const trace = { freqs: [30, 500, 515, 1000], amps: [100, 100, 100, 100] };
    const peaks = calculatePeaksForPrint(trace, limits, { 'limit-imported-a': true });
    // Unlike calculatePeaksForTrace, adjacent exceedances are NOT collapsed to one.
    expect(peaks).toHaveLength(4);
    expect(peaks[0].limitVal).toBeCloseTo(40, 10);
    expect(peaks[0].margin).toBeCloseTo(60, 10);
  });

  test('samples below the limit are not reported', () => {
    const trace = { freqs: [30, 1000], amps: [10, 10] };
    expect(calculatePeaksForPrint(trace, limits, { 'limit-imported-a': true })).toEqual([]);
  });
});

describe('computeAutoRange', () => {
  test('spans all points with 10% y padding', () => {
    const r = computeAutoRange([{ data: [{ x: 30, y: 20 }, { x: 1000, y: 60 }] }]);
    expect(r.xMin).toBe(30);
    expect(r.xMax).toBe(1000);
    expect(r.yMin).toBeCloseTo(20 - 4, 6);
    expect(r.yMax).toBeCloseTo(60 + 4, 6);
  });
  test('falls back to defaults when there are no points', () => {
    const r = computeAutoRange([{ data: [] }]);
    expect(r.xMin).toBe(30);
    expect(r.xMax).toBe(1000);
  });
});

describe('mergeSortedPointsDedupeMax', () => {
  test('sorts by x ascending', () => {
    const { freqs, amps } = mergeSortedPointsDedupeMax([
      { x: 30, y: 1 },
      { x: 10, y: 2 },
      { x: 20, y: 3 },
    ]);
    expect(Array.from(freqs)).toEqual([10, 20, 30]);
    expect(Array.from(amps)).toEqual([2, 3, 1]);
  });
  test('collapses exact-x duplicates keeping the max y', () => {
    const { freqs, amps } = mergeSortedPointsDedupeMax([
      { x: 10, y: 5 },
      { x: 10, y: 9 },
      { x: 10, y: 3 },
    ]);
    expect(Array.from(freqs)).toEqual([10]);
    expect(Array.from(amps)).toEqual([9]);
  });
  test('empty input returns empty arrays', () => {
    const { freqs, amps } = mergeSortedPointsDedupeMax([]);
    expect(freqs.length).toBe(0);
    expect(amps.length).toBe(0);
  });
});

describe('genId', () => {
  test('inserts exactly one separator before the random suffix', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234567890);
    vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
    try {
      expect(genId('trace_', '_', 4)).toBe('trace_1234567890_' + (0.123456789).toString(36).slice(2, 6));
      expect(genId('limit-imported-', '-', 4)).toBe(
        'limit-imported-1234567890-' + (0.123456789).toString(36).slice(2, 6),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('randLen controls the random suffix length', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.987654321);
    try {
      const id = genId('proj_', '_', 8);
      const suffix = id.split('_').pop()!;
      expect(suffix.length).toBe(8);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('two calls produce different ids', () => {
    expect(genId('trace_', '_', 4)).not.toBe(genId('trace_', '_', 4));
  });
});

describe('format', () => {
  test('escHtml escapes all five entities and handles null/undefined', () => {
    expect(escHtml(`<a href="x" data-b='y'>&`)).toBe('&lt;a href=&quot;x&quot; data-b=&#39;y&#39;&gt;&amp;');
    expect(escHtml(null)).toBe('');
    expect(escHtml(undefined)).toBe('');
  });
  test('customFieldDomId collapses whitespace so collisions are caught', () => {
    expect(customFieldDomId('Test Date')).toBe('meta-custom-Test_Date');
    expect(customFieldDomId('Test  Date')).toBe(customFieldDomId('Test Date'));
  });
  test('customFieldDomId strips non-id characters to keep DOM ids safe', () => {
    expect(customFieldDomId("<script>alert(1)</script>")).toBe('meta-custom-script_alert_1_script');
    expect(customFieldDomId('a!b@c#d')).toBe('meta-custom-a_b_c_d');
    expect(customFieldDomId('   ')).toBe('meta-custom-field');
    expect(customFieldDomId(null)).toBe('meta-custom-field');
    expect(customFieldDomId('a_b')).toBe(customFieldDomId('a b'));
  });
});

describe('color', () => {
  test('pickTraceColor cycles the palette by count', () => {
    expect(pickTraceColor(0)).toBe(traceColors[0]);
    expect(pickTraceColor(traceColors.length)).toBe(traceColors[0]);
    expect(pickTraceColor(3)).toBe(traceColors[3]);
  });
});
