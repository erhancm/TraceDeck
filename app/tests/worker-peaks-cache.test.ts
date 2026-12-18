// Locks in the peak-cache behaviour of the embedded worker.
//
// Peak detection reads full trace data + active limits and has NO viewport argument,
// so recomputing it per viewport event was pure waste: wheel zoom fires onZoom once
// per tick, and a 300k-point trace cost ~25 ms per event (~1 s of queued work per
// gesture). This test runs the REAL worker source extracted from graph_viewer.html,
// instruments the peak call, and asserts it is not re-run when only the viewport
// changes -- while still being re-run whenever its actual inputs change.
import { describe, test, expect } from 'vitest';
import { extractWorkerSource, makeWorker as makeHarnessWorker } from './worker-harness';

const PEAK_CALL = 'calculatePeaksForTrace(trace, activeLimitKeys, customLimitsData || {})';

function makeWorker() {
  expect(extractWorkerSource(), 'instrumented call site present').toContain(PEAK_CALL);
  (globalThis as any).__peakCalls = 0;
  const w = makeHarnessWorker((src) =>
    src.replace(PEAK_CALL, '(globalThis.__peakCalls = (globalThis.__peakCalls || 0) + 1, ' + PEAK_CALL + ')'),
  );
  return {
    send: w.send,
    out: w.out,
    reset: () => { (globalThis as any).__peakCalls = 0; },
    calls: () => (globalThis as any).__peakCalls as number,
    lastRender: () => w.last('RENDER_DATA'),
  };
}

function denseTrace(n: number, f0: number, f1: number) {
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    freqs[i] = f0 + ((f1 - f0) * i) / (n - 1);
    amps[i] = 30 + 15 * Math.sin(i / 500) + (i % 97 === 0 ? 25 : 0); // spiky, so peaks exist
  }
  return { freqs, amps };
}

const LIMIT = { 'limit-imported-lim_DO160': [{ f: 2, v: 40 }, { f: 100, v: 35 }, { f: 6000, v: 70 }] };

describe('worker peak cache', () => {
  test('a zoom/pan burst re-uses cached peaks instead of rescanning', () => {
    const w = makeWorker();
    const { freqs, amps } = denseTrace(50000, 2, 6000);
    w.send('ADD_TRACE', { id: 't1', freqs: freqs.buffer, amps: amps.buffer });
    w.reset();

    const viewports = [
      [2, 6000], [5, 5000], [10, 3000], [12, 2500], [14, 2000], [15, 1500],
      [16, 1200], [17, 1000], [18, 900], [19, 800], [20, 700], [21, 600],
    ];
    for (const [lo, hi] of viewports) {
      w.send('REQUEST_VIEWPORT_DATA', {
        xMin: lo, xMax: hi, targetPoints: 2200, activeLimitKeys: ['limit-imported-lim_DO160'], customLimitsData: LIMIT,
      });
    }

    expect(w.calls(), 'peak scan runs once for 12 viewport events').toBe(1);
    const peaks = w.lastRender().payload.peaks;
    expect(Array.isArray(peaks)).toBe(true);
    expect(peaks.length).toBeGreaterThan(0);
    // every response carries the same peak set (it is viewport-independent)
    const sets = w.out.filter((m) => m.type === 'RENDER_DATA').map((m) => JSON.stringify(m.payload.peaks));
    expect(new Set(sets).size).toBe(1);
    // the samples, by contrast, DO change with the viewport — the reply carries one frame
    // per trace into the transferred Float32Array, and the frame's count follows the window
    const dsets = w.out
      .filter((m) => m.type === 'RENDER_DATA')
      .map((m) => m.payload.frames[0].count);
    expect(new Set(dsets).size).toBeGreaterThan(1);
  });

  test('recomputes when the peaks inputs actually change', () => {
    const w = makeWorker();
    const a = denseTrace(20000, 2, 3000);
    w.send('ADD_TRACE', { id: 't1', freqs: a.freqs.buffer, amps: a.amps.buffer });
    w.reset();

    const viewport = { xMin: 2, xMax: 3000, targetPoints: 2200 };
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k'], customLimitsData: { k: [{ f: 2, v: 30 }, { f: 3000, v: 60 }] } });
    expect(w.calls()).toBe(1);

    // same inputs -> cached
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k'], customLimitsData: { k: [{ f: 2, v: 30 }, { f: 3000, v: 60 }] } });
    expect(w.calls(), 'unchanged inputs stay cached').toBe(1);

    // different limit selection -> recompute
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k2'], customLimitsData: { k: [{ f: 2, v: 30 }], k2: [{ f: 2, v: 50 }] } });
    expect(w.calls(), 'new limit key recomputes').toBe(2);

    // changed limit data -> recompute
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k2'], customLimitsData: { k: [{ f: 2, v: 30 }], k2: [{ f: 2, v: 55 }] } });
    expect(w.calls(), 'changed limit data recomputes').toBe(3);

    // Adding a trace scans that trace and nothing else: the peaks already computed for t1 are
    // still t1's, whatever else the view happens to hold.
    const b = denseTrace(20000, 2, 3000);
    w.send('ADD_TRACE', { id: 't2', freqs: b.freqs.buffer, amps: b.amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k2'], customLimitsData: { k: [{ f: 2, v: 30 }], k2: [{ f: 2, v: 55 }] } });
    expect(w.calls(), 'the added trace is scanned, the unchanged one is kept').toBe(4);

    // Removing a trace cannot change another trace's peaks either.
    w.send('REMOVE_TRACE', { id: 't2' });
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k2'], customLimitsData: { k: [{ f: 2, v: 30 }], k2: [{ f: 2, v: 55 }] } });
    expect(w.calls(), 'removing a trace keeps the survivors').toBe(4);

    // Nor can reordering; the reply still lists them in the worker's order.
    w.send('REORDER_TRACES', { idOrder: ['t1'] });
    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['k2'], customLimitsData: { k: [{ f: 2, v: 30 }], k2: [{ f: 2, v: 55 }] } });
    expect(w.calls(), 'reordering keeps them too').toBe(4);
  });

  // The regression this cache exists for now: leaving a view and coming back used to rescan
  // every trace in it. Measured on the owner's DO160D project, that rescan was 680 ms of a
  // 714 ms viewport round trip for 61 traces -- the whole of the tab switch's delay.
  test('a graph-tab switch re-activates traces without rescanning them', () => {
    const w = makeWorker();
    const { freqs, amps } = denseTrace(20000, 2, 6000);
    const limits = { activeLimitKeys: ['k'], customLimitsData: { k: [{ f: 2, v: 30 }, { f: 6000, v: 60 }] } };
    w.send('ADD_TRACE', { id: 't1', freqs: freqs.buffer, amps: amps.buffer });
    w.send('REQUEST_VIEWPORT_DATA', { xMin: 2, xMax: 6000, targetPoints: 2200, ...limits });
    expect(w.calls()).toBe(1);

    // Leaving the view, and coming back to it by id: the same trace, the same limits.
    w.send('CLEAR_TRACES', {});
    w.send('ADD_TRACES', { traces: [{ id: 't1' }] });
    w.send('REQUEST_VIEWPORT_DATA', { xMin: 2, xMax: 6000, targetPoints: 2200, ...limits });
    expect(w.calls(), 'a switch back re-uses the peaks it already has').toBe(1);
  });

  test('a supplied polyline overrides a compiled-in table', () => {
    const w = makeWorker();
    const n = 200;
    const freqs = new Float64Array(n);
    const amps = new Float64Array(n);
    for (let i = 0; i < n; i++) { freqs[i] = 30 + i; amps[i] = 10; }
    amps[100] = 55; // above Class A's 50, below the supplied line's 60
    w.send('ADD_TRACE', { id: 't1', freqs: freqs.buffer, amps: amps.buffer });
    const viewport = { xMin: 30, xMax: 250, targetPoints: 1000 };

    w.send('REQUEST_VIEWPORT_DATA', { ...viewport, activeLimitKeys: ['limit-cispr11-a-3m'] });
    expect(w.lastRender().payload.peaks).toHaveLength(1);

    w.send('REQUEST_VIEWPORT_DATA', {
      ...viewport,
      activeLimitKeys: ['limit-cispr11-a-3m'],
      customLimitsData: { 'limit-cispr11-a-3m': [{ f: 30, v: 60 }, { f: 300, v: 60 }] },
    });
    expect(w.lastRender().payload.peaks).toEqual([]);
  });

  test('no limit selected means no scan at all, and no peaks', () => {
    const w = makeWorker();
    const a = denseTrace(20000, 2, 3000);
    w.send('ADD_TRACE', { id: 't1', freqs: a.freqs.buffer, amps: a.amps.buffer });
    w.reset();
    w.send('REQUEST_VIEWPORT_DATA', { xMin: 2, xMax: 3000, targetPoints: 2200, activeLimitKeys: [], customLimitsData: {} });
    expect(w.calls()).toBe(0);
    expect(w.lastRender().payload.peaks).toEqual([]);
  });
});
