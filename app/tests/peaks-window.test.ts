// The ±40-sample local-maximum gate is now a sliding-window maximum (monotonic
// index deque). These cases pin it to the brute-force window scan it replaced —
// ties, plateaus, narrow spikes, short traces and NaN amplitudes all included.
import { describe, test, expect } from 'vitest';
import { calculatePeaksForTrace } from '../src/core/peaks';

const NH = 40;
const LIMIT = 30;
const KEYS = ['k'];
const CUSTOM = { k: [{ f: 0.1, v: LIMIT }, { f: 100000, v: LIMIT }] };

/** Pre-change algorithm: scan all 81 neighbours for every exceeding sample. */
function naivePeaks(freqs: Float64Array, amps: Float64Array) {
  const peaks: any[] = [];
  for (let i = NH; i < freqs.length - NH; i++) {
    const ampVal = amps[i];
    if (!(ampVal > LIMIT)) continue;
    let isLocalMax = true;
    for (let w = -NH; w <= NH; w++) {
      if (amps[i + w] > ampVal) {
        isLocalMax = false;
        break;
      }
    }
    if (isLocalMax) {
      peaks.push({ trace: 't', freq: freqs[i], amp: ampVal, limitVal: LIMIT, margin: ampVal - LIMIT });
      i += NH;
    }
  }
  return peaks;
}

function trace(n: number, fn: (i: number) => number) {
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    freqs[i] = 0.1 + i * 0.05;
    amps[i] = fn(i);
  }
  return { freqs, amps };
}

function check(name: string, freqs: Float64Array, amps: Float64Array) {
  const got = calculatePeaksForTrace({ id: 't', freqs, amps }, KEYS, CUSTOM);
  expect(got, name).toEqual(naivePeaks(freqs, amps));
}

describe('sliding-window local max matches the brute-force scan', () => {
  test('ties and plateaus', () => {
    // Flat top: every sample of the plateau is "a" local max, none strictly higher.
    check('plateau', ...(() => { const t = trace(400, (i) => (i >= 100 && i <= 180 ? 50 : 10)); return [t.freqs, t.amps] as const; })());
    check('all equal above limit', ...(() => { const t = trace(300, () => 50); return [t.freqs, t.amps] as const; })());
    check('two equal peaks inside one window', ...(() => {
      const t = trace(300, (i) => (i === 100 || i === 120 ? 55 : 10));
      return [t.freqs, t.amps] as const;
    })());
  });

  test('narrow spikes, ramps and alternating values', () => {
    check('1-sample spikes every 37', ...(() => { const t = trace(1000, (i) => (i % 37 === 0 ? 60 : 10)); return [t.freqs, t.amps] as const; })());
    check('3-sample spikes', ...(() => { const t = trace(1000, (i) => (i % 211 < 3 ? 45 : 10)); return [t.freqs, t.amps] as const; })());
    check('growing ramp above limit', ...(() => { const t = trace(600, (i) => 35 + i * 0.01); return [t.freqs, t.amps] as const; })());
    check('alternating 31/32', ...(() => { const t = trace(500, (i) => (i % 2 ? 31 : 32)); return [t.freqs, t.amps] as const; })());
    check('peak exactly on the first and last eligible index', ...(() => {
      const t = trace(200, (i) => (i === NH || i === 199 - NH ? 70 : 10));
      return [t.freqs, t.amps] as const;
    })());
  });

  test('traces shorter than or barely longer than the window', () => {
    for (const n of [0, 1, 40, 80, 81, 82, 121]) {
      const t = trace(n, (i) => 20 + ((i * 7) % 50));
      check('n=' + n, t.freqs, t.amps);
    }
  });

  test('NaN amplitudes never block a peak', () => {
    const t = trace(300, (i) => (i === 60 ? NaN : i === 100 ? 55 : 10));
    check('NaN before the peak', t.freqs, t.amps);
    const t2 = trace(300, (i) => (i === 100 ? 55 : i === 150 ? NaN : 10));
    check('NaN after the peak', t2.freqs, t2.amps);
  });

  test('random traces agree after the skip-ahead jump', () => {
    let seed = 987654321;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let r = 0; r < 60; r++) {
      const n = 81 + Math.floor(rnd() * 500);
      const t = trace(n, () => Math.round(rnd() * 8) * 5); // coarse values → many ties
      check('random ' + r, t.freqs, t.amps);
    }
  });
});
