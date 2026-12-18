// The worker's viewport path must not walk the window it is asked for.
//
// That walk is what made a pan/zoom frame cost O(traces × points): every sample in the
// window, with a log10 each, on every frame of a drag (measured 5.2 ms for one 300k-point
// sweep). The envelope index answers in O(points asked for) instead. This test runs the REAL
// worker source out of graph_viewer.html and asserts, structurally rather than by timing:
//
//   * a wide window is answered from the envelope — the walking sampler is never entered;
//   * a narrow window still goes through the walk, which is exact and cheap down there;
//   * the reply is one transferred Float32Array plus a frame per trace, not a clone of
//     thousands of {x,y} objects per trace (that clone used to cost more on the main thread
//     than the sampling cost in the worker).
import { describe, test, expect } from 'vitest';
import { extractWorkerSource, makeWorker as makeHarnessWorker } from './worker-harness';

const WALK_SIGNATURE =
  'function getViewportSample(freqs, amps, xMin, xMax, targetPoints) {';

function makeWorker() {
  expect(extractWorkerSource(), 'the walking sampler is still present as the fallback').toContain(WALK_SIGNATURE);
  (globalThis as any).__walks = 0;
  const w = makeHarnessWorker((src) =>
    src.replace(WALK_SIGNATURE, WALK_SIGNATURE + ' (globalThis.__walks = (globalThis.__walks || 0) + 1);'),
  );
  return {
    send: w.send,
    walks: () => (globalThis as any).__walks as number,
    lastRender: () => w.last('RENDER_DATA'),
  };
}

function logSweep(n: number, f0 = 2, f1 = 6000) {
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  const l0 = Math.log10(f0);
  const l1 = Math.log10(f1);
  for (let i = 0; i < n; i++) {
    freqs[i] = Math.pow(10, l0 + ((l1 - l0) * i) / (n - 1));
    amps[i] = 35 + 12 * Math.sin(i / 613) + (i % 4099 === 0 ? 30 : 0);
  }
  return { freqs, amps };
}

describe('worker viewport path', () => {
  test('a window holding a whole sweep is read from the envelope, not walked', () => {
    const w = makeWorker();
    const trace = logSweep(300000);
    w.send('ADD_TRACE', { id: 't1', freqs: trace.freqs.buffer, amps: trace.amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', {
      xMin: 2, xMax: 6000, targetPoints: 2200, activeLimitKeys: [], customLimitsData: {},
    });
    expect(w.walks(), 'a 300k-point window must not be walked').toBe(0);
  });

  test('a window holding a handful of samples is still walked, exactly', () => {
    const w = makeWorker();
    const trace = logSweep(300000);
    w.send('ADD_TRACE', { id: 't1', freqs: trace.freqs.buffer, amps: trace.amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', {
      xMin: 100.0001, xMax: 100.0002, targetPoints: 2200, activeLimitKeys: [], customLimitsData: {},
    });
    expect(w.walks(), 'a tiny window is answered by the exact walk').toBe(1);
  });

  test('the reply is a frame list into one transferred buffer, inside the point budget', () => {
    const w = makeWorker();
    const trace = logSweep(300000);
    w.send('ADD_TRACE', { id: 't1', freqs: trace.freqs.buffer, amps: trace.amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', {
      xMin: 2, xMax: 6000, targetPoints: 2200, activeLimitKeys: [], customLimitsData: {},
    });

    const payload = w.lastRender().payload;
    expect(payload.datasets, 'the per-trace {x,y} object arrays are gone').toBeUndefined();
    expect(payload.floats).toBeInstanceOf(Float32Array);
    expect(payload.frames.length).toBe(1);
    expect(payload.frames[0].id).toBe('t1');
    expect(payload.frames[0].count).toBeGreaterThan(0);
    expect(payload.frames[0].count).toBeLessThanOrEqual(2200 * 2 + 6);
    expect(payload.floats.length).toBe(payload.frames[0].count * 2);

    // The packed pairs are the trace's own samples, in ascending frequency.
    const { offset, count } = payload.frames[0];
    const floats: Float32Array = payload.floats;
    let previous = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = floats[offset + i * 2];
      expect(x).toBeGreaterThanOrEqual(previous);
      previous = x;
    }
    expect(floats[offset]).toBeCloseTo(2, 4);
    expect(floats[offset + (count - 1) * 2]).toBeCloseTo(6000, 4);
  });

  test('a repeated window request returns the same samples, and a trace-list change clears the cache', () => {
    const w = makeWorker();
    const trace = logSweep(40000);
    const other = logSweep(30000);
    w.send('ADD_TRACE', { id: 't1', freqs: trace.freqs.buffer, amps: trace.amps.buffer });
    w.send('ADD_TRACE', { id: 't2', freqs: other.freqs.buffer, amps: other.amps.buffer });
    const ask = () => w.send('REQUEST_VIEWPORT_DATA', {
      xMin: 2, xMax: 6000, targetPoints: 2200, activeLimitKeys: [], customLimitsData: {},
    });

    ask();
    const first = w.lastRender().payload;
    const firstValues = Array.from(first.floats);
    expect(first.frames.length).toBe(2);
    ask();
    const second = w.lastRender().payload;
    expect(Array.from(second.floats)).toEqual(firstValues);
    expect(second.frames).toEqual(first.frames);
    // Each send hands the main thread its own buffer; the cached reply stays intact.
    expect(second.floats.buffer).not.toBe(first.floats.buffer);

    // A trace-list change moves traceDataVersion and must re-sample the window.
    w.send('REMOVE_TRACE', { id: 't2' });
    ask();
    const third = w.lastRender().payload;
    expect(third.frames.length).toBe(1);
    expect(third.frames[0].id).toBe('t1');
  });
});
