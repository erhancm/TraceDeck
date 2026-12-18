// Parity guard for a hand-mirrored pair.
//
// The chart does NOT call this module: the sampling that renders traces runs inside the
// embedded Web Worker string in graph_viewer.html, while app/src/core/signal.ts is the
// tested twin. Nothing else enforces that the two stay equal (the same drift class that
// shipped a stale TIL parser in commit 9fb8f93). This test executes BOTH copies — the
// real worker source extracted from the HTML, and the TypeScript module — on identical
// inputs and requires identical output.
import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractFn } from './worker-harness';
import {
  buildTraceEnvelope,
  getEnvelopeSample,
  getViewportSample,
  locateXIndex,
  packEnvelopeSample,
} from '../src/core/signal';

const HTML_PATH = resolve(__dirname, '../../graph_viewer.html');
const html = readFileSync(HTML_PATH, 'utf8');
const workerSrc = [
  extractFn(html, 'locateXIndex'),
  extractFn(html, 'getViewportSample'),
  extractFn(html, 'nextPowerOfTwo'),
  extractFn(html, 'buildTraceEnvelope'),
  extractFn(html, 'walkEnvelopeSample'),
  extractFn(html, 'packEnvelopeSample'),
].join('\n');
const worker = new Function(
  `${workerSrc}; return { locateXIndex, getViewportSample, buildTraceEnvelope, packEnvelopeSample };`,
)() as {
  locateXIndex: typeof locateXIndex;
  getViewportSample: typeof getViewportSample;
  buildTraceEnvelope: typeof buildTraceEnvelope;
  packEnvelopeSample: typeof packEnvelopeSample;
};

function sameInt32(a: Int16Array | Int32Array, b: Int16Array | Int32Array): boolean {
  return (
    a.length === b.length &&
    Buffer.compare(
      Buffer.from(a.buffer, a.byteOffset, a.byteLength),
      Buffer.from(b.buffer, b.byteOffset, b.byteLength),
    ) === 0
  );
}

// Deterministic PRNG so a failure is reproducible.
function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000);
}

function uniform(n: number, f0: number, f1: number, rnd: () => number) {
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    freqs[i] = f0 + ((f1 - f0) * i) / Math.max(1, n - 1);
    amps[i] = 40 + 20 * Math.sin(i / 97) + 5 * rnd();
  }
  return { freqs, amps };
}

describe('worker copy <-> app/src/core/signal.ts parity', () => {
  test('locateXIndex matches on random probes', () => {
    const rnd = prng(12345);
    const { freqs } = uniform(500, 2, 6000, rnd);
    for (let i = 0; i < 300; i++) {
      const target = 2 + rnd() * 6000;
      expect(worker.locateXIndex(freqs, target)).toBe(locateXIndex(freqs, target));
    }
  });

  test('getViewportSample matches across linear, band-segmented and degenerate inputs', () => {
    const rnd = prng(999);
    const cases: Array<{ freqs: ArrayLike<number>; amps: ArrayLike<number>; lo: number; hi: number; t: number }> = [];

    // plain uniform sweeps over several spans (incl. the log-heavy 2-6000 MHz case)
    for (const [f0, f1] of [[2, 6000], [30, 1000], [2, 30], [0.15, 6000]] as Array<[number, number]>) {
      for (const n of [1, 2, 50, 2201, 20000]) {
        const { freqs, amps } = uniform(n, f0, f1, rnd);
        for (const t of [1, 2, 2200, 5000]) cases.push({ freqs, amps, lo: f0, hi: f1, t });
      }
    }

    // band-segmented like Tile! (equal-length bands covering very different bandwidths)
    {
      const bands: Array<[number, number]> = [[2, 30], [30, 100], [100, 1000], [1000, 6000]];
      const f: number[] = [], a: number[] = [];
      for (const [b0, b1] of bands) {
        const { freqs, amps } = uniform(20000, b0, b1, rnd);
        f.push(...freqs);
        a.push(...amps);
      }
      cases.push({ freqs: Float64Array.from(f), amps: Float64Array.from(a), lo: 2, hi: 6000, t: 2200 });
      cases.push({ freqs: Float64Array.from(f), amps: Float64Array.from(a), lo: 2, hi: 30, t: 2200 });
    }

    // degenerate / hostile inputs
    cases.push({ freqs: new Float64Array([]), amps: new Float64Array([]), lo: 2, hi: 6000, t: 100 });
    cases.push({ freqs: new Float64Array([0, 0, 0]), amps: new Float64Array([1, 2, 3]), lo: 0, hi: 0, t: 2 });
    cases.push({ freqs: new Float64Array([-5, -1, 0, 1, 2]), amps: new Float64Array([1, 2, 3, 4, 5]), lo: -5, hi: 2, t: 2 });
    cases.push({ freqs: new Float64Array([30, 30.0000000001, 30.0000000002]), amps: new Float64Array([1, 9, 2]), lo: 30, hi: 30.0000000002, t: 1 });
    cases.push({ freqs: new Float64Array([100, 50, 200, 25, 400]), amps: new Float64Array([1, 2, 3, 4, 5]), lo: 25, hi: 400, t: 2 });
    cases.push({ freqs: new Float64Array([1, 2, NaN, 4, 5, 6]), amps: new Float64Array([1, 2, 3, 4, 5, 6]), lo: 1, hi: 6, t: 2 });
    cases.push({ freqs: new Float64Array([1, 2, 3, 4, 5, 6]), amps: new Float64Array([1, NaN, 3, 4, 5, 6]), lo: 1, hi: 6, t: 2 });

    for (const c of cases) {
      const mine = worker.getViewportSample(c.freqs, c.amps, c.lo, c.hi, c.t);
      const theirs = getViewportSample(c.freqs, c.amps, c.lo, c.hi, c.t);
      expect(JSON.stringify(mine)).toBe(JSON.stringify(theirs));
    }
  });

  test('the envelope index and the samples read from it match, window for window', () => {
    const rnd = prng(31337);
    const shapes: Array<{ freqs: ArrayLike<number>; amps: ArrayLike<number> }> = [];
    for (const [f0, f1] of [[2, 6000], [30, 1000], [0.15, 6000]] as Array<[number, number]>) {
      for (const n of [1, 2, 50, 2201, 20000]) {
        const { freqs, amps } = uniform(n, f0, f1, rnd);
        shapes.push({ freqs, amps });
      }
    }
    {
      // band-segmented like Tile!: equal-length bands over very different bandwidths
      const bands: Array<[number, number]> = [[2, 30], [30, 100], [100, 1000], [1000, 6000]];
      const f: number[] = [], a: number[] = [];
      for (const [b0, b1] of bands) {
        const { freqs, amps } = uniform(20000, b0, b1, rnd);
        f.push(...freqs);
        a.push(...amps);
      }
      shapes.push({ freqs: Float64Array.from(f), amps: Float64Array.from(a) });
    }
    shapes.push({ freqs: new Float64Array([]), amps: new Float64Array([]) });
    shapes.push({ freqs: new Float64Array([0, 0, 0]), amps: new Float64Array([1, 2, 3]) });
    shapes.push({ freqs: new Float64Array([100, 50, 200, 25, 400]), amps: new Float64Array([1, 2, 3, 4, 5]) });
    shapes.push({ freqs: new Float64Array([1, 2, NaN, 4, 5, 6]), amps: new Float64Array([6, 5, 4, 3, 2, 1]) });

    for (const shape of shapes) {
      const mine = worker.buildTraceEnvelope(shape.freqs, shape.amps);
      const theirs = buildTraceEnvelope(shape.freqs, shape.amps);
      expect(mine.sliceCount).toBe(theirs.sliceCount);
      expect(mine.logLo).toBe(theirs.logLo);
      expect(mine.logHi).toBe(theirs.logHi);
      expect(mine.levels.length).toBe(theirs.levels.length);
      for (let l = 0; l < theirs.levels.length; l++) {
        expect(mine.levels[l].slicesPerBucket).toBe(theirs.levels[l].slicesPerBucket);
        expect(sameInt32(mine.levels[l].min, theirs.levels[l].min)).toBe(true);
        expect(sameInt32(mine.levels[l].max, theirs.levels[l].max)).toBe(true);
      }

      const windows: Array<[number, number, number]> = [
        [0.1, 6000, 2200], [2, 30, 2200], [30, 1000, 1], [500, 520, 2200], [30, 6000, 5000],
      ];
      for (const [lo, hi, t] of windows) {
        // The packed writer (what the worker reply uses) must match the app module's copy,
        // with and without an envelope (the latter falls back to the walk).
        const bufFloats = (Math.max(1, t) * 2 + 6) * 2;
        const packBufW = new Float32Array(bufFloats);
        const packBufM = new Float32Array(bufFloats);
        const countW = worker.packEnvelopeSample(shape.freqs, shape.amps, mine, lo, hi, t, packBufW, 0);
        const countM = packEnvelopeSample(shape.freqs, shape.amps, theirs, lo, hi, t, packBufM, 0);
        expect(countW).toBe(countM);
        expect(
          Buffer.compare(
            Buffer.from(packBufW.buffer, 0, countW * 8),
            Buffer.from(packBufM.buffer, 0, countM * 8),
          ),
        ).toBe(0);

        const noEnvW = worker.packEnvelopeSample(shape.freqs, shape.amps, undefined, lo, hi, t, packBufW, 0);
        const noEnvM = packEnvelopeSample(shape.freqs, shape.amps, undefined, lo, hi, t, packBufM, 0);
        expect(noEnvW).toBe(noEnvM);
        expect(
          Buffer.compare(
            Buffer.from(packBufW.buffer, 0, noEnvW * 8),
            Buffer.from(packBufM.buffer, 0, noEnvM * 8),
          ),
        ).toBe(0);
        expect(noEnvW).toBe(getEnvelopeSample(shape.freqs, shape.amps, undefined, lo, hi, t).length);
      }
    }
  });

  test('output stays bounded even for oscillating frequencies', () => {
    const rnd = prng(7);
    const n = 5000;
    const freqs = new Float64Array(n);
    const amps = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      freqs[i] = i % 2 === 0 ? 10 + rnd() : 5000 + rnd(); // deliberately non-monotonic
      amps[i] = rnd() * 60;
    }
    const out = worker.getViewportSample(freqs, amps, 10, 5001, 2200);
    expect(out.length).toBeLessThanOrEqual(2200 * 2 + 6);
  });
});
