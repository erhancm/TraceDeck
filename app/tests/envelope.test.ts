// The amplitude envelope: what a viewport sample must never lose, and what it must cost.
//
// `getEnvelopeSample` replaced a walk over every sample in the window (5.2 ms for a single
// 300k-point sweep, asked for again on every frame of a drag) with a read from an index
// built once per trace. Speed is not the contract that can break a measurement report,
// though, so these tests pin the two things the reader relies on:
//
//   * the highest and the lowest sample inside a bucket always survive — a narrow peak that
//     a coarser read would step over must still be drawn, and drawn at its own frequency;
//   * every returned point is an actual sample of the trace, never an average or an
//     interpolation, and the count stays inside the budget the caller asked for.
import { describe, test, expect } from 'vitest';
import {
  buildTraceEnvelope,
  getEnvelopeSample,
  getViewportSample,
  locateXIndex,
  packEnvelopeSample,
} from '../src/core/signal';

/** A Tile!-shaped trace: equal-length bands covering very different bandwidths. */
function bandedTrace(bands: Array<[number, number]>, perBand = 4000) {
  const freqs: number[] = [];
  const amps: number[] = [];
  for (const [f0, f1] of bands) {
    const l0 = Math.log10(f0);
    const l1 = Math.log10(f1);
    for (let i = 0; i < perBand; i++) {
      freqs.push(Math.pow(10, l0 + ((l1 - l0) * i) / (perBand - 1)));
      amps.push(40 + 10 * Math.sin(i / 31));
    }
  }
  return { freqs: Float64Array.from(freqs), amps: Float64Array.from(amps) };
}

/** The samples the sampler is allowed to look at for this window (it takes one either side). */
function windowIndices(freqs: ArrayLike<number>, xMin: number, xMax: number) {
  const start = Math.max(0, locateXIndex(freqs, xMin) - 1);
  const end = Math.min(freqs.length - 1, locateXIndex(freqs, xMax) + 1);
  return { start, end };
}

function windowsToCheck(freqs: Float64Array) {
  const f0 = freqs[0];
  const f1 = freqs[freqs.length - 1];
  const geom = (t: number) => Math.pow(10, Math.log10(f0) + (Math.log10(f1) - Math.log10(f0)) * t);
  return [
    [f0, f1],
    [f0, geom(0.05)],
    [geom(0.4), geom(0.6)],
    [geom(0.49), geom(0.51)],
    [geom(0.9), f1],
  ] as Array<[number, number]>;
}

describe('amplitude envelope', () => {
  test('a window keeps the extremes of every bucket, at their own frequency', () => {
    const cases = [
      bandedTrace([[2, 30], [30, 100], [100, 1000], [1000, 6000]]),
      bandedTrace([[0.15, 6000]], 60000),
      bandedTrace([[30, 1000]], 200000),
    ];

    for (const { freqs, amps } of cases) {
      const envelope = buildTraceEnvelope(freqs, amps);
      expect(envelope.levels.length).toBeGreaterThan(0);
      const samples = new Set<string>();
      for (let i = 0; i < freqs.length; i++) samples.add(`${freqs[i]}:${amps[i]}`);

      for (const [xMin, xMax] of windowsToCheck(freqs)) {
        const { start, end } = windowIndices(freqs, xMin, xMax);
        let trueMax = -Infinity;
        let trueMin = Infinity;
        for (let i = start; i <= end; i++) {
          if (amps[i] > trueMax) trueMax = amps[i];
          if (amps[i] < trueMin) trueMin = amps[i];
        }

        const points = getEnvelopeSample(freqs, amps, envelope, xMin, xMax, 2200);
        expect(points.length).toBeGreaterThan(0);
        const gotMax = Math.max(...points.map((p) => p.y));
        const gotMin = Math.min(...points.map((p) => p.y));
        expect(gotMax, `window ${xMin}-${xMax} must not lose the peak`).toBe(trueMax);
        expect(gotMin, `window ${xMin}-${xMax} must not lose the trough`).toBe(trueMin);

        // Every point is a real sample, at its real frequency — never an average.
        // (Bands share their end/start frequency, so an x value alone does not identify a
        // sample: the pair does.)
        for (const p of points) {
          expect(samples.has(`${p.x}:${p.y}`), `${p.x}/${p.y} is not a sample`).toBe(true);
        }
      }
    }
  });

  test('a peak narrower than a bucket still reaches the chart', () => {
    const { freqs, amps } = bandedTrace([[30, 6000]], 200000);
    const spike = 123456;
    amps[spike] = 96.5; // one sample, far above its neighbours
    const envelope = buildTraceEnvelope(freqs, amps);

    // the whole sweep, a window around the spike, and one far from it
    const windows = [
      [30, 6000],
      [freqs[spike - 5000], freqs[spike + 5000]],
      [freqs[spike] * 0.999, freqs[spike] * 1.001],
    ] as Array<[number, number]>;
    for (const [xMin, xMax] of windows) {
      const points = getEnvelopeSample(freqs, amps, envelope, xMin, xMax, 2200);
      const hit = points.find((p) => p.y === 96.5);
      expect(hit, `spike must survive in window ${xMin}-${xMax}`).toBeTruthy();
      expect(hit!.x).toBe(freqs[spike]);
    }
  });

  test('the answer stays inside the point budget it was asked for', () => {
    const { freqs, amps } = bandedTrace([[2, 30], [30, 1000], [1000, 6000]], 30000);
    const envelope = buildTraceEnvelope(freqs, amps);
    for (const target of [1, 10, 500, 2200]) {
      const points = getEnvelopeSample(freqs, amps, envelope, 2, 6000, target);
      expect(points.length).toBeLessThanOrEqual(target * 2 + 6);
    }
  });

  test('a small window is answered from the raw samples, exactly as the walk would', () => {
    const { freqs, amps } = bandedTrace([[30, 1000]], 40000);
    const envelope = buildTraceEnvelope(freqs, amps);
    const narrow = getEnvelopeSample(freqs, amps, envelope, 500.1, 500.9, 2200);
    expect(narrow).toEqual(getViewportSample(freqs, amps, 500.1, 500.9, 2200));
  });

  test('the packed writer gives exactly the same points, at the offset it was given', () => {
    const { freqs, amps } = bandedTrace([[2, 30], [30, 1000], [1000, 6000]], 30000);
    const envelope = buildTraceEnvelope(freqs, amps);
    const out = new Float64Array(5000 * 2 + 7).fill(-1);
    for (const [lo, hi, t] of [
      [2, 6000, 2200],
      [30, 100, 2200],
      [500.1, 500.9, 2200],
      [2, 6000, 200],
    ] as Array<[number, number, number]>) {
      const points = getEnvelopeSample(freqs, amps, envelope, lo, hi, t);
      const count = packEnvelopeSample(freqs, amps, envelope, lo, hi, t, out, 5);
      expect(count).toBe(points.length);
      expect(count).toBeLessThanOrEqual(Math.max(1, t) * 2 + 6);
      for (let i = 0; i < 5; i++) expect(out[i]).toBe(-1);
      for (let i = 0; i < count; i++) {
        expect(out[5 + i * 2]).toBe(points[i].x);
        expect(out[5 + i * 2 + 1]).toBe(points[i].y);
      }
    }
    // No envelope: the walk's points are packed too.
    const fallback = getViewportSample(freqs, amps, 500.1, 500.9, 2200);
    const fallbackCount = packEnvelopeSample(freqs, amps, undefined, 500.1, 500.9, 2200, out, 0);
    expect(fallbackCount).toBe(fallback.length);
    for (let i = 0; i < fallbackCount; i++) {
      expect(out[i * 2]).toBe(fallback[i].x);
      expect(out[i * 2 + 1]).toBe(fallback[i].y);
    }
  });

  test('degenerate traces fall back instead of throwing', () => {
    const empty = new Float64Array([]);
    expect(buildTraceEnvelope(empty, empty).levels.length).toBe(0);
    expect(getEnvelopeSample(empty, empty, buildTraceEnvelope(empty, empty), 30, 1000, 100)).toEqual([]);

    const single = new Float64Array([100]);
    const singleAmps = new Float64Array([42]);
    const env = buildTraceEnvelope(single, singleAmps);
    expect(getEnvelopeSample(single, singleAmps, env, 30, 1000, 100)).toEqual([{ x: 100, y: 42 }]);

    // all-zero frequencies (log axis has no home for them) and a non-ascending input
    const zeros = new Float64Array([0, 0, 0]);
    expect(buildTraceEnvelope(zeros, new Float64Array([1, 2, 3])).levels.length).toBe(0);
    const backwards = new Float64Array([400, 100, 25]);
    expect(buildTraceEnvelope(backwards, new Float64Array([1, 2, 3])).levels.length).toBe(0);
  });

  test('the index is 16-bit while the sample count fits it, and still reaches the last sample', () => {
    const build = (n: number) => {
      const freqs = new Float64Array(n);
      const amps = new Float64Array(n);
      const l0 = Math.log10(2);
      const l1 = Math.log10(6000);
      for (let i = 0; i < n; i++) {
        freqs[i] = Math.pow(10, l0 + ((l1 - l0) * i) / (n - 1));
        amps[i] = 40;
      }
      return { freqs, amps };
    };

    // A 20k-sample trace (the usual cold-view sweep) holds ~33 KB of index, not ~66 KB.
    const typical = build(20000);
    const typicalEnv = buildTraceEnvelope(typical.freqs, typical.amps);
    for (const level of typicalEnv.levels) {
      expect(level.min).toBeInstanceOf(Int16Array);
      expect(level.max).toBeInstanceOf(Int16Array);
    }
    const bytes = typicalEnv.levels.reduce((sum, l) => sum + l.min.byteLength + l.max.byteLength, 0);
    expect(bytes).toBeLessThanOrEqual(33000);
    expect(bytes).toBeGreaterThan(30000);

    // 32,768 samples is the last count a 16-bit index holds (index 32767 = 0x7fff); a spike
    // on that very last sample must not wrap or go missing.
    const edge = build(32768);
    edge.amps[32767] = 97.25;
    const edgeEnv = buildTraceEnvelope(edge.freqs, edge.amps);
    expect(edgeEnv.levels[0].min).toBeInstanceOf(Int16Array);
    expect(edgeEnv.levels[0].max[edgeEnv.sliceCount - 1]).toBe(32767);
    const edgePoints = getEnvelopeSample(edge.freqs, edge.amps, edgeEnv, 2, 6000, 2200);
    expect(Math.max(...edgePoints.map((p) => p.y))).toBe(97.25);

    // One sample more and the index must widen: indices above 32767 have to survive.
    const wide = build(40000);
    wide.amps[39000] = 98.5;
    const wideEnv = buildTraceEnvelope(wide.freqs, wide.amps);
    expect(wideEnv.levels[0].min).toBeInstanceOf(Int32Array);
    const widePoints = getEnvelopeSample(wide.freqs, wide.amps, wideEnv, 2, 6000, 2200);
    const spike = widePoints.find((p) => p.y === 98.5);
    expect(spike).toBeTruthy();
    expect(spike!.x).toBe(wide.freqs[39000]);
  });
});
