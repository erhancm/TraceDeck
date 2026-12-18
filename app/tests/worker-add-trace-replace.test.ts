// Re-adding an already-active trace id must replace its active entry.
//
// It is how a trace's data is updated after an import or regenerate: ADD_TRACE carries
// fresh arrays for an id the worker already holds. The store entry used to be replaced
// while workerTraces kept the old object, so viewport requests went on sampling the
// stale data and peaks stayed keyed to the old revision. This runs the real worker
// source out of graph_viewer.html and checks what a viewport request actually returns.
import { describe, test, expect } from 'vitest';
import { makeWorker, addTrace, render, VIEW } from './worker-harness';

describe('worker ADD_TRACE with an already-active id', () => {
  test('the active entry is replaced, so viewport samples show the new data', () => {
    const w = makeWorker();
    addTrace(w, 't1', [10, 20, 30, 40], [1, 2, 3, 4]);
    expect(Array.from(render(w, VIEW).floats)).toEqual([10, 1, 20, 2, 30, 3, 40, 4]);

    addTrace(w, 't1', [10, 20, 30, 40], [9, 8, 7, 6]);
    const reply = render(w, VIEW);
    expect(reply.frames.map((f: any) => f.id)).toEqual(['t1']);
    expect(Array.from(reply.floats)).toEqual([10, 9, 20, 8, 30, 7, 40, 6]);
  });

  test('replacing keeps the trace in its existing position and count', () => {
    const w = makeWorker();
    addTrace(w, 'a', [10, 20], [1, 1]);
    addTrace(w, 'b', [10, 20], [2, 2]);
    addTrace(w, 'a', [10, 20], [5, 5]);
    expect(render(w, VIEW).frames.map((f: any) => f.id)).toEqual(['a', 'b']);
    const stats = w.stats();
    expect(stats.storeTraces).toBe(2);
    expect(stats.activeTraces).toBe(2);
  });
});
