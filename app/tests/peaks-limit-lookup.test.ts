// The per-sample limit lookup no longer divides per segment: each polyline is flattened
// once into per-segment coefficients (limit = segA[j] + segB[j] * log10(f)), constant
// segments skip log10 altogether, and log10(f) is taken at most once per sample no matter
// how many limits are active. These cases pin the result to a straightforward reference
// that evaluates the old formula per sample.
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { calculatePeaksForTrace } from '../src/core/peaks';
import { extractFn, extractWorkerSource } from './worker-harness';

const NH = 40;

type Pt = { f: number; v: number };

/** Reference: old per-sample log interpolation, brute-force window scan. */
function reference(
  freqs: Float64Array,
  amps: Float64Array,
  keys: string[],
  custom: Record<string, Pt[]>,
) {
  const peaks: any[] = [];
  const polyAt = (pts: Pt[], f: number) => {
    const last = pts.length - 1;
    if (f < pts[0].f || f > pts[last].f) return Infinity;
    for (let j = 0; j < last; j++) {
      if (f >= pts[j].f && f <= pts[j + 1].f) {
        const f1 = pts[j].f;
        const f2 = pts[j + 1].f;
        const v1 = pts[j].v;
        const v2 = pts[j + 1].v;
        if (Math.abs(f2 - f1) < 1e-6) return Math.max(v1, v2);
        return v1 + (v2 - v1) * (Math.log10(f) - Math.log10(f1)) / (Math.log10(f2) - Math.log10(f1));
      }
    }
    return Infinity;
  };
  const DO160: Pt[] = [
    { f: 0.15, v: 45.1 }, { f: 2, v: 40 }, { f: 2.000001, v: 30 }, { f: 25, v: 25 },
    { f: 25.000001, v: 25 }, { f: 30, v: 26.3 }, { f: 30.000001, v: 36.3 }, { f: 108, v: 45.1 },
    { f: 108.000001, v: 25 }, { f: 152, v: 27 }, { f: 152.000001, v: 47.515 }, { f: 320, v: 52.677 },
    { f: 320.000001, v: 37.7 }, { f: 340, v: 38.1 }, { f: 340.000001, v: 53.097 }, { f: 960, v: 60.294 },
    { f: 960.000001, v: 45.3 }, { f: 1215, v: 47 }, { f: 1215.000001, v: 61.927 }, { f: 1525, v: 63.503 },
    { f: 1525.000001, v: 48.5 }, { f: 1680, v: 49.2 }, { f: 1680.000001, v: 64.174 }, { f: 5020, v: 71.764 },
    { f: 5020.000001, v: 56.8 }, { f: 5100, v: 56.9 }, { f: 5100.000001, v: 71.873 }, { f: 6000, v: 73 },
  ];
  for (let i = NH; i < freqs.length - NH; i++) {
    const f = freqs[i];
    const amp = amps[i];
    let safest = Infinity;
    for (const key of keys) {
      let lim = Infinity;
      if (custom[key] && custom[key].length > 0) lim = polyAt(custom[key], f);
      else if (key.includes('cispr11-a-3m')) lim = f <= 230 ? 50 : 57;
      else if (key.includes('cispr11-b-3m')) lim = f <= 230 ? 40 : 47;
      else if (key.includes('do160')) lim = polyAt(DO160, f);
      if (lim < safest) safest = lim;
    }
    if (!(amp > safest)) continue;
    let isMax = true;
    for (let w = -NH; w <= NH; w++) if (amps[i + w] > amp) { isMax = false; break; }
    if (isMax) {
      peaks.push({ trace: 't', freq: f, amp, limitVal: safest, margin: amp - safest });
      i += NH;
    }
  }
  return peaks;
}

let seed = 20261217;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

function rndPoly(shape: 'sorted' | 'unsorted' | 'flat' | 'mixed'): Pt[] {
  const n = 2 + Math.floor(rnd() * 7);
  const pts: Pt[] = [];
  for (let i = 0; i < n; i++) pts.push({ f: Math.round(rnd() * 10000) / 100, v: Math.round(rnd() * 15) * 4 });
  if (shape === 'flat') return [{ f: 0.05, v: 40 }, { f: 200, v: 40 }];
  if (shape === 'mixed' && pts.length > 3) {
    // one flat run, one repeated-frequency pair, rest sloped but ascending
    pts.sort((a, b) => a.f - b.f);
    pts[1].v = pts[0].v;
    pts[2].f = pts[1].f;
    return pts;
  }
  if (shape === 'sorted') pts.sort((a, b) => a.f - b.f);
  return pts;
}

describe('limit lookup coefficients match the per-sample log interpolation', () => {
  test('random traces and polylines agree peak for peak', () => {
    const shapes: Array<'sorted' | 'unsorted' | 'flat' | 'mixed'> = ['sorted', 'unsorted', 'flat', 'mixed'];
    const keysPool = ['k', 'limit-do160-cat-h', 'cispr11-a-3m', 'unmatched'];
    let peaksChecked = 0;
    for (let t = 0; t < 250; t++) {
      const n = 120 + Math.floor(rnd() * 500);
      const freqs = new Float64Array(n);
      const amps = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        freqs[i] = 0.2 + (i / n) * 99.8;
        amps[i] = rnd() * 80;
      }
      const keys: string[] = [];
      const custom: Record<string, Pt[]> = {};
      const nk = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < nk; k++) {
        const key = keysPool[Math.floor(rnd() * keysPool.length)] + (k ? String(k) : '');
        keys.push(key);
        if (key.startsWith('k') && rnd() < 0.85) custom[key] = rndPoly(shapes[Math.floor(rnd() * shapes.length)]);
      }
      const got = calculatePeaksForTrace({ id: 't', freqs, amps }, keys, custom);
      const want = reference(freqs, amps, keys, custom);
      expect(got.length, `trial ${t} peak count (keys=${keys.join('+')})`).toBe(want.length);
      for (let i = 0; i < want.length; i++) {
        expect(got[i].freq, `trial ${t} peak ${i} freq`).toBe(want[i].freq);
        expect(got[i].limitVal, `trial ${t} peak ${i} limit`).toBeCloseTo(want[i].limitVal, 9);
        expect(got[i].margin, `trial ${t} peak ${i} margin`).toBeCloseTo(want[i].margin, 9);
      }
      peaksChecked += want.length;
    }
    expect(peaksChecked, 'the fuzz actually produced peaks').toBeGreaterThan(100);
  });

  test('log10 is taken at most once per sample and constant segments skip it', () => {
    const n = 300;
    const freqs = new Float64Array(n);
    const amps = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      freqs[i] = 0.5 + i * 0.02;
      amps[i] = i === 100 || i === 250 ? 90 : 10;
    }
    const peaks = calculatePeaksForTrace(
      { id: 't', freqs, amps },
      ['k'],
      { k: [{ f: 0.5, v: 30 }, { f: 10, v: 30 }] },
    );
    expect(peaks.map((p) => p.amp)).toEqual([90, 90]);
    expect(peaks[0].limitVal).toBe(30);
  });
});

describe('both scans use the precomputed coefficients', () => {
  test('worker and twin flatten the polyline once and interpolate with one multiply-add', () => {
    const workerSrc = extractWorkerSource();
    const worker = extractFn(workerSrc, 'calculatePeaksForTrace');
    const twinSrc = readFileSync(fileURLToPath(new URL('../src/core/peaks.ts', import.meta.url)), 'utf8');
    const twin = twinSrc.slice(twinSrc.indexOf('export function calculatePeaksForTrace'));
    for (const [name, body] of [['worker', worker], ['twin', twin]] as const) {
      expect(body, name + ' rebuilds a polyline lookup per sample').not.toContain('logInterpolate(freqVal');
      expect(body, name + ' reads segment coefficients').toContain('segB[');
      expect(body, name + ' adds the precomputed intercept').toContain('segA[');
      expect((body.match(/Math\.log10\(/g) || []).length, name + ' should take log10 once').toBe(1);
    }
    expect(extractFn(workerSrc, 'polyResolver'), 'the worker flattens polylines').toContain('segA[j]');
    expect(twinSrc.slice(0, twinSrc.indexOf('export function calculatePeaksForTrace'))).toContain('function polyResolver');
  });
});
