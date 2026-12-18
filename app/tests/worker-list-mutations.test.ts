// The worker's list-mutation messages: REMOVE_TRACE, DROP_TRACES, REORDER_TRACES.
//
// These are what the Active Layer Order panel and the memory saver drive: removing a trace,
// dropping an inactive view's raw data, and reordering the list. Each one changes both the
// active list and what the viewport reply cache is allowed to return for the same window, so
// a stale reply or a half-updated store would show wrong traces or wrong samples. They were
// only exercised indirectly through e2e runs; these tests run the real worker source and
// check the reply, the ordering, and the store/active-list counters after each message.
import { describe, test, expect } from 'vitest';
import { makeWorker, addTrace, render, VIEW, type WorkerHarness } from './worker-harness';

const freqs = (n = 4) => Array.from({ length: n }, (_, i) => (i + 1) * 10);

function twoTraces(w: WorkerHarness) {
  addTrace(w, 'a', freqs(), [1, 2, 3, 4]);
  addTrace(w, 'b', freqs(), [5, 6, 7, 8]);
}

describe('worker REMOVE_TRACE', () => {
  test('removes the trace from the next viewport reply even for the same window', () => {
    const w = makeWorker();
    twoTraces(w);
    expect(render(w).frames.map((f: any) => f.id)).toEqual(['a', 'b']);

    w.send('REMOVE_TRACE', { id: 'a' });
    const reply = render(w);
    expect(reply.frames.map((f: any) => f.id)).toEqual(['b']);
    expect(Array.from(reply.floats)).toEqual([10, 5, 20, 6, 30, 7, 40, 8]);
  });

  test('keeps the raw data in the store so an id-only re-add restores it', () => {
    const w = makeWorker();
    twoTraces(w);
    w.send('REMOVE_TRACE', { id: 'a' });
    expect(w.stats()).toMatchObject({ storeTraces: 2, activeTraces: 1 });

    w.send('ADD_TRACE', { id: 'a' });
    const stats = w.stats();
    expect(stats).toMatchObject({ storeTraces: 2, activeTraces: 2 });
    const reply = render(w);
    expect(reply.frames.map((f: any) => f.id)).toEqual(['b', 'a']);
    const aFrame = reply.frames[1];
    expect(Array.from(reply.floats.slice(aFrame.offset, aFrame.offset + aFrame.count * 2)))
      .toEqual([10, 1, 20, 2, 30, 3, 40, 4]);
  });

  test('removing an unknown id leaves the active list untouched', () => {
    const w = makeWorker();
    twoTraces(w);
    w.send('REMOVE_TRACE', { id: 'missing' });
    expect(render(w).frames.map((f: any) => f.id)).toEqual(['a', 'b']);
    expect(w.stats()).toMatchObject({ storeTraces: 2, activeTraces: 2 });
  });
});

describe('worker DROP_TRACES', () => {
  test('drops the trace from the store, the active list and the peaks cache', () => {
    const w = makeWorker();
    twoTraces(w);
    // A request with a limit key populates one peaks cache entry per active trace.
    const peakView = { ...VIEW, activeLimitKeys: ['cispr11-a-3m'] };
    render(w, peakView);
    expect(w.stats()).toMatchObject({ storeTraces: 2, activeTraces: 2, peaksEntries: 2 });

    w.send('DROP_TRACES', { ids: ['a'] });
    expect(w.stats()).toMatchObject({ storeTraces: 1, activeTraces: 1, peaksEntries: 1 });

    const reply = render(w, peakView);
    expect(reply.frames.map((f: any) => f.id)).toEqual(['b']);
    expect(Array.from(reply.floats)).toEqual([10, 5, 20, 6, 30, 7, 40, 8]);
  });

  test('dropping an active trace removes it from the active list too', () => {
    const w = makeWorker();
    twoTraces(w);
    w.send('DROP_TRACES', { ids: ['b'] });
    expect(render(w).frames.map((f: any) => f.id)).toEqual(['a']);
  });

  test('an ADD_TRACES for a dropped id asks for its data again', () => {
    const w = makeWorker();
    twoTraces(w);
    w.send('DROP_TRACES', { ids: ['a'] });
    w.send('ADD_TRACES', { traces: [{ id: 'a' }] });
    const needed = w.last('TRACE_DATA_NEEDED');
    expect(needed.payload.ids).toEqual(['a']);
    expect(w.stats()).toMatchObject({ storeTraces: 1, activeTraces: 1 });
  });
});

describe('worker REORDER_TRACES', () => {
  test('replies follow the requested order and invalidate the viewport cache', () => {
    const w = makeWorker();
    addTrace(w, 'a', freqs(), [1, 2, 3, 4]);
    addTrace(w, 'b', freqs(), [5, 6, 7, 8]);
    addTrace(w, 'c', freqs(), [9, 10, 11, 12]);
    expect(render(w).frames.map((f: any) => f.id)).toEqual(['a', 'b', 'c']);

    w.send('REORDER_TRACES', { idOrder: ['c', 'a', 'b'] });
    const reply = render(w);
    expect(reply.frames.map((f: any) => f.id)).toEqual(['c', 'a', 'b']);
    // Each frame's offset/count still points at that trace's own samples.
    const perFrame = reply.frames.map((f: any) =>
      Array.from(reply.floats.slice(f.offset, f.offset + f.count * 2)),
    );
    expect(perFrame).toEqual([
      [10, 9, 20, 10, 30, 11, 40, 12],
      [10, 1, 20, 2, 30, 3, 40, 4],
      [10, 5, 20, 6, 30, 7, 40, 8],
    ]);
  });

  test('reordering leaves store and active counts unchanged', () => {
    const w = makeWorker();
    addTrace(w, 'a', freqs(), [1, 2, 3, 4]);
    addTrace(w, 'b', freqs(), [5, 6, 7, 8]);
    w.send('REORDER_TRACES', { idOrder: ['b', 'a'] });
    expect(w.stats()).toMatchObject({ storeTraces: 2, activeTraces: 2 });
  });

  test('unknown ids in idOrder are ignored', () => {
    const w = makeWorker();
    addTrace(w, 'a', freqs(), [1, 2, 3, 4]);
    addTrace(w, 'b', freqs(), [5, 6, 7, 8]);
    w.send('REORDER_TRACES', { idOrder: ['b', 'ghost', 'a'] });
    expect(render(w).frames.map((f: any) => f.id)).toEqual(['b', 'a']);
  });
});
