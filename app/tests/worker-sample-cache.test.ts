// The worker's sampled-dataset cache.
//
// Sampled data is the worker's hot path: every zoom, pan, refresh and autoscale asks for a
// window's worth of samples for *every* trace it holds, and each answer used to cost a
// decimation pass over the whole trace. On a project with 183 traces that queue grew long
// enough for a cloud save to wait 140 s for its trace export (measured — see
// tests/e2e/project-payload-size.e2e.mjs), which is what "saving looks stuck" was.
//
// The worker now keeps the packed reply for the last window until the window or the trace
// list changes. This test runs the real function out of graph_viewer.html against a
// counting stub, so a future edit that quietly drops the cache shows up here rather than
// as a minute-long save.
import { describe, test, expect } from 'vitest';
import { extractFn, extractWorkerSource } from './worker-harness';

const html = extractWorkerSource();

type Reply = {
  frames: Array<{ id: string; offset: number; count: number }>;
  floats: Float32Array;
};

function makeWorker() {
  return new Function(`
    let traceDataVersion = 1;
    let workerTraces = [
      { id: 'a', freqs: new Float64Array([4, 5, 6]), amps: new Float64Array([7, 8, 9]), envelope: null },
      { id: 'b', freqs: new Float64Array([10, 11]), amps: new Float64Array([12, 13]), envelope: null },
    ];
    let packedReplyKey = '';
    let packedReply = null;
    let packScratch = new Float32Array(0);
    let calls = 0;
    // Stands in for the real sampler: writes two points per trace, identified by the
    // trace's sample count, and counts how many times it was entered.
    function packEnvelopeSample(freqs, amps, envelope, xMin, xMax, targetPoints, out, offset) {
      calls++;
      out[offset] = freqs.length;
      out[offset + 1] = xMin;
      out[offset + 2] = freqs.length + 0.5;
      out[offset + 3] = xMax;
      return 2;
    }
    ${extractFn(html, 'packedWindowReply')}
    return {
      reply: packedWindowReply,
      samplesTaken: () => calls,
      bumpData: () => { traceDataVersion++; },
      addTrace: (id) => {
        workerTraces.push({ id: id, freqs: new Float64Array([1, 2]), amps: new Float64Array([3, 4]), envelope: null });
        traceDataVersion++;
      },
    };
  `)() as {
    reply: (xMin: number, xMax: number, targetPoints: number) => Reply;
    samplesTaken: () => number;
    bumpData: () => void;
    addTrace: (id: string) => void;
  };
}

describe('worker sampled-dataset cache', () => {
  test('a window is sampled once, however often it is asked for', () => {
    const w = makeWorker();
    const first = w.reply(30, 1000, 4000);
    const second = w.reply(30, 1000, 4000);
    const third = w.reply(30, 1000, 4000);
    expect(w.samplesTaken()).toBe(2); // one per trace, not per request
    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  test('a repack reuses the scratch buffer rather than snapshotting it', () => {
    const w = makeWorker();
    const first = w.reply(30, 1000, 4000);
    w.bumpData();
    const second = w.reply(30, 1000, 4000);
    // The cache is a view of the one reusable buffer: a repack overwrites it in place.
    // Caching an exact-size snapshot instead costs a second full-frame copy per miss.
    expect(second.floats.buffer).toBe(first.floats.buffer);
    expect(second.floats.length).toBe(first.floats.length);
  });

  test('a different window is sampled again', () => {
    const w = makeWorker();
    w.reply(30, 1000, 4000);
    const other = w.reply(90, 160, 4000);
    expect(w.samplesTaken()).toBe(4);
    expect(other.floats[1]).toBe(90);
    expect(other.floats[3]).toBe(160);
  });

  test('changed trace data or a trace-list change resamples', () => {
    const w = makeWorker();
    w.reply(30, 1000, 4000);
    w.bumpData();
    w.reply(30, 1000, 4000);
    expect(w.samplesTaken()).toBe(4);
    w.addTrace('c');
    const grown = w.reply(30, 1000, 4000);
    expect(w.samplesTaken()).toBe(7);
    expect(grown.frames.map((f) => f.id)).toEqual(['a', 'b', 'c']);
  });

  test('the reply packs every trace back to back, with a frame for each', () => {
    const w = makeWorker();
    const reply = w.reply(30, 1000, 4000);
    expect(reply.frames).toEqual([
      { id: 'a', offset: 0, count: 2 },
      { id: 'b', offset: 4, count: 2 },
    ]);
    // Trace a: 3 samples; trace b: 2 samples — the stub's marker values.
    expect(Array.from(reply.floats)).toEqual([3, 30, 3.5, 1000, 2, 30, 2.5, 1000]);
  });
});
