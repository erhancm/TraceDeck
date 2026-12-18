// The worker's peak scan and the TypeScript twin must return the same peaks.
//
// The worker keeps its own copy of calculatePeaksForTrace inside the embedded string, so
// an optimisation on one side can silently drift from the other. The worker copy was
// rewritten for speed (the DO-160 table was rebuilt as a 30-object array on every sample;
// overflow 200 x 20k traces cost 1.5 s on the first limit toggle), and this test pins the
// result to the twin across sorted/unsorted traces, every built-in limit family, and
// supplied polylines that are sorted, unsorted or have repeated frequencies.
import { describe, test, expect } from 'vitest';
import { calculatePeaksForTrace } from '../src/core/peaks';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractFn, makeWorker, extractWorkerSource } from './worker-harness';

let seed = 424242;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}

function makeTrace(n: number, sorted: boolean) {
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    freqs[i] = sorted ? 0.1 + (i / n) * 99.9 : rnd() * 100;
    amps[i] = rnd() * 80;
  }
  return { freqs, amps };
}

function rndPoly() {
  const n = 2 + Math.floor(rnd() * 8);
  const pts: Array<{ f: number; v: number }> = [];
  for (let i = 0; i < n; i++) pts.push({ f: Math.round(rnd() * 10000) / 100, v: Math.round(rnd() * 80) });
  if (rnd() < 0.7) pts.sort((a, b) => a.f - b.f);
  return pts;
}

const KEYS = ['limit-do160-cat-h', 'cispr11-a-3m', 'cispr11-b-3m', 'limit-imported-x', 'mystery-key', 'do160-custom'];

describe('worker peaks match the TypeScript twin', () => {
  test('300 randomised scans agree peak for peak', () => {
    const w = makeWorker();
    for (let t = 0; t < 300; t++) {
      const sorted = rnd() < 0.85;
      const n = 200 + Math.floor(rnd() * 400);
      const { freqs, amps } = makeTrace(n, sorted);
      const id = 'tr' + t;
      const keys: string[] = [];
      const nk = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < nk; k++) keys.push(KEYS[Math.floor(rnd() * KEYS.length)]);
      const custom: Record<string, Array<{ f: number; v: number }>> = {};
      for (const k of keys) if (rnd() < 0.5) custom[k] = rndPoly();

      w.send('CLEAR_TRACES');
      w.send('ADD_TRACE', { id, freqs: freqs.buffer, amps: amps.buffer });
      w.send('REQUEST_VIEWPORT_DATA', {
        xMin: 0, xMax: 100, targetPoints: 200, activeLimitKeys: keys, customLimitsData: custom,
      });
      const got = w.last('RENDER_DATA').payload.peaks;
      const want = calculatePeaksForTrace({ id, freqs, amps }, keys, custom);
      expect(got, `trial ${t} (sorted=${sorted}, keys=${keys.join('+')})`).toEqual(want);
    }
  });

  test('a polyline with repeated frequencies picks the same segment', () => {
    const w = makeWorker();
    const freqs = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const amps = new Float64Array([10, 10, 90, 10, 90, 10, 90, 10, 90, 10]);
    const poly = [{ f: 2, v: 20 }, { f: 2, v: 60 }, { f: 2, v: 30 }, { f: 10, v: 45 }];
    const keys = ['k'];
    const custom = { k: poly };
    w.send('ADD_TRACE', { id: 'dup', freqs: freqs.buffer, amps: amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', { xMin: 0, xMax: 20, targetPoints: 50, activeLimitKeys: keys, customLimitsData: custom });
    expect(w.last('RENDER_DATA').payload.peaks).toEqual(calculatePeaksForTrace({ id: 'dup', freqs, amps }, keys, custom));
  });

  test('the DO-160 table is hoisted out of the per-sample loop', () => {
    const src = extractWorkerSource();
    const body = extractFn(src, 'calculatePeaksForTrace');
    expect(body, 'no 30-object table rebuilt inside the scan').not.toContain('{f:0.15');
    expect(src, 'the table lives once at worker scope').toContain('const DO160_LIMIT_PTS = [{f:0.15');
    expect(body, 'the scan resolves limits once, not per sample').toContain('limitResolvers(activeLimitKeys');
  });

  test('the TypeScript twin resolves limits once per scan too', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/core/peaks.ts', import.meta.url)), 'utf8');
    const body = src.slice(src.indexOf('export function calculatePeaksForTrace'));
    expect(body, 'the twin no longer resolves limits per sample').not.toContain('activeLimitKeys.forEach');
    expect(body, 'the twin uses the same limit resolvers as the worker').toContain('limitResolvers(activeLimitKeys');
  });

  test('both scans keep the sliding-window maximum, not the 81-neighbour loop', () => {
    const worker = extractFn(extractWorkerSource(), 'calculatePeaksForTrace');
    const twin = readFileSync(fileURLToPath(new URL('../src/core/peaks.ts', import.meta.url)), 'utf8');
    const twinBody = twin.slice(twin.indexOf('export function calculatePeaksForTrace'));
    for (const [name, body] of [['worker', worker], ['twin', twinBody]]) {
      expect(body, name + ' is back to scanning ±40 neighbours per sample').not.toContain('isLocalMax');
      expect(body, name + ' advances the monotonic deque').toContain('dqVal[');
    }
  });
});
