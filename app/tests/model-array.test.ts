import { describe, test, expect } from 'vitest';
import {
  isModelArray,
  toModelArray,
  toModelArrayOrEmpty,
  copyModelArray,
  toTraceBuffer,
} from '../src/core/model-array';
import { normalizeProjectShape, ProjectState } from '../src/state/store';
import { validateImportedProject } from '../src/services/project-file';
import {
  unloadSingleTraceData,
  restoreSingleTraceFromCache,
  deepCopyTraceArrays,
} from '../src/state/cache';
import type { Trace } from '../src/types/project';

function legacyProject() {
  return {
    type: 'project',
    version: 5,
    project: {
      name: 'Legacy arrays',
      currentGraphId: 'default',
      graphs: {
        default: {
          id: 'default',
          name: 'Main View',
          traces: [{
            id: 'tr-1',
            label: 'Emission',
            borderColor: '#2563eb',
            hidden: false,
            freqs: [30, 55.5, 100],
            amps: [42.5, 38.1, 33],
          }],
          limits: {},
        },
      },
    },
  };
}

describe('typed-array model storage', () => {
  test('normalizes legacy JSON arrays to Float64Array in place', () => {
    const p = normalizeProjectShape(structuredClone(legacyProject().project) as never);
    const t = p.graphs.default.traces[0] as unknown as Trace;
    expect(t.freqs).toBeInstanceOf(Float64Array);
    expect(t.amps).toBeInstanceOf(Float64Array);
    expect(Array.from(t.freqs as Float64Array)).toEqual([30, 55.5, 100]);
    expect(Array.from(t.amps as Float64Array)).toEqual([42.5, 38.1, 33]);
  });

  test('JSON.stringify writes plain arrays and the file still loads as typed', () => {
    const loaded = validateImportedProject(legacyProject());
    const t = loaded.graphs.default.traces[0] as unknown as Trace;
    expect(t.freqs).toBeInstanceOf(Float64Array);

    // Save path: the typed model serializes to the same JSON shape an older export had.
    const saved = JSON.stringify({ project: loaded });
    const parsed = JSON.parse(saved);
    expect(Array.isArray(parsed.project.graphs.default.traces[0].freqs)).toBe(true);
    expect(parsed.project.graphs.default.traces[0].freqs).toEqual([30, 55.5, 100]);

    // Load path: that saved JSON converts back to typed arrays with the same numbers.
    const reloaded = validateImportedProject(parsed);
    const rt = reloaded.graphs.default.traces[0] as unknown as Trace;
    expect(rt.freqs).toBeInstanceOf(Float64Array);
    expect(Array.from(rt.freqs as Float64Array)).toEqual([30, 55.5, 100]);
  });

  test('model array helpers preserve values, emptiness and copies', () => {
    const typed = new Float64Array([1, 2, 3]);
    expect(isModelArray(typed)).toBe(true);
    expect(isModelArray([1, 2, 3])).toBe(false);
    expect(toModelArray(typed)).toBe(typed);
    expect(toModelArray([1, 2, 3])).toBeInstanceOf(Float64Array);
    expect(toModelArray(null)).toBeNull();
    expect(toModelArrayOrEmpty(undefined).length).toBe(0);
    const copy = copyModelArray(typed)!;
    expect(copy).not.toBe(typed);
    copy[0] = 99;
    expect(typed[0]).toBe(1);
  });

  test('toTraceBuffer returns a detached-safe copy for transfer', () => {
    const model = new Float64Array([30, 100]);
    const buf = toTraceBuffer(model);
    expect(buf.byteLength).toBe(16);
    // The model keeps its data even after the copy is transferred away.
    structuredClone(buf, { transfer: [buf] });
    expect(buf.byteLength).toBe(0);
    expect(Array.from(model)).toEqual([30, 100]);
  });

  test('memory-saver unload/restore or a move keeps typed arrays intact', () => {
    const trace = {
      id: 'tr-1', label: 'x', borderColor: '#000', hidden: false,
      freqs: new Float64Array([1, 2]), amps: new Float64Array([3, 4]),
    } as Trace;
    unloadSingleTraceData(trace);
    expect(trace.freqs).toBeNull();
    const restored = restoreSingleTraceFromCache(trace);
    expect(restored.freqs).toBeInstanceOf(Float64Array);
    expect(Array.from(restored.freqs as Float64Array)).toEqual([1, 2]);

    const moved = deepCopyTraceArrays(trace);
    expect(moved.freqs).toBeInstanceOf(Float64Array);
    expect(moved.freqs).not.toBe(trace.freqs);
    moved.freqs![0] = 9;
    expect((trace.freqs as Float64Array)[0]).toBe(1);
  });

  test('duplicating a view deep-clones typed samples', () => {
    const s = new ProjectState();
    s.project.graphs.default.traces.push({
      id: 'tr-1', label: 'x', borderColor: '#000', hidden: false,
      freqs: new Float64Array([1, 2]), amps: new Float64Array([3, 4]),
    });
    const id = s.duplicateGraph('default')!;
    const clone = s.project.graphs[id].traces[0] as unknown as Trace;
    expect(clone.freqs).toBeInstanceOf(Float64Array);
    expect(Array.from(clone.freqs as Float64Array)).toEqual([1, 2]);
  });
});
