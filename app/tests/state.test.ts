import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { ProjectState, normalizeProjectShape, computeProjectManifestStats } from '../src/state/store';
import { DEFAULT_VIEWPORT } from '../src/chart/range';
import {
  unloadSingleTraceData,
  restoreSingleTraceFromCache,
  restoreAllGraphTracesFromCache,
  deepCopyTraceArrays,
  type CachedTraceData,
} from '../src/state/cache';
import type { Trace } from '../src/types/project';
import { session, isViewOnly, setViewOnly, isMemorySaver, setMemorySaver } from '../src/state/session';

function makeTrace(id: string, freqs: number[] | null, amps: number[] | null): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

describe('ProjectState model', () => {
  let s: ProjectState;
  beforeEach(() => {
    s = new ProjectState();
  });

  test('starts with one default graph and eut shared', () => {
    expect(s.graphCount).toBe(1);
    expect(s.project.currentGraphId).toBe('default');
    expect(s.isFieldShared('eut')).toBe(true);
  });

  test('createGraph adds a graph and dedupes colliding names', () => {
    s.createGraph('View 2');
    const id = s.createGraph('View 2');
    expect(s.graphCount).toBe(3);
    expect(s.project.graphs[id].name).toBe('View 2 (2)');
  });

  test('duplicateGraph gives fresh graph + trace ids and independent data', () => {
    s.traces.push(makeTrace('t1', [1, 2], [3, 4]));
    const newId = s.duplicateGraph('default')!;
    expect(newId).not.toBe('default');
    const clonedTrace = s.project.graphs[newId].traces[0];
    expect(clonedTrace.id).not.toBe('t1');
    clonedTrace.freqs![0] = 999;
    expect(s.project.graphs['default'].traces[0].freqs![0]).toBe(1); // source untouched
  });

  test('duplicateGraph returns null for unknown source', () => {
    expect(s.duplicateGraph('nope')).toBeNull();
  });

  test('deleteGraph refuses to remove the last graph, repoints current on delete', () => {
    expect(s.deleteGraph('default')).toBe(false);
    const id = s.createGraph('Second');
    s.project.currentGraphId = id;
    expect(s.deleteGraph(id)).toBe(true);
    expect(s.project.currentGraphId).toBe('default');
  });

  test('reorderGraph moves a view in the key order, in place, and clamps', () => {
    const g2 = s.createGraph('G2');
    const g3 = s.createGraph('G3');
    const graphs = s.project.graphs;
    expect(s.reorderGraph(g3, 0)).toBe(true);
    expect(Object.keys(s.project.graphs)).toEqual([g3, 'default', g2]);
    expect(s.project.graphs).toBe(graphs); // live holders keep their reference
    expect(s.project.currentGraphId).toBe('default'); // reordering is not switching
    expect(s.reorderGraph('missing', 0)).toBe(false);
    expect(s.reorderGraph(g3, 0)).toBe(false); // already there
    expect(s.reorderGraph(g3, 99)).toBe(true); // clamps to the last slot
    expect(Object.keys(s.project.graphs)).toEqual(['default', g2, g3]);
  });

  test('currentGraph falls back to first graph when id is stale', () => {
    s.project.currentGraphId = 'ghost';
    expect(s.currentGraph.id).toBe('default');
    expect(s.project.currentGraphId).toBe('default');
  });

  test('currentGraph does not resolve inherited Object.prototype names', () => {
    s.project.currentGraphId = 'constructor';
    expect(s.currentGraph.id).toBe('default');
    expect(s.project.currentGraphId).toBe('default');
    s.project.currentGraphId = 'toString';
    expect(s.currentGraph.id).toBe('default');
    expect(s.project.currentGraphId).toBe('default');
  });

  test('shared field: value resolves through sharedDoc; toggling off fans value out', () => {
    s.setFieldValue('eut', 'Widget A'); // eut is shared by default
    expect(s.project.sharedDoc.eut).toBe('Widget A');
    const g2 = s.createGraph('G2');
    s.setFieldShared('eut', false);
    expect(s.isFieldShared('eut')).toBe(false);
    // every graph keeps the previously-shared value
    expect(s.project.graphs['default'].doc.eut).toBe('Widget A');
    expect(s.project.graphs[g2].doc.eut).toBe('Widget A');
  });

  test('turning a field ON seeds the shared value from the current graph', () => {
    s.setFieldValue('polarity', 'H'); // not shared -> writes to graph doc
    s.setFieldShared('polarity', true);
    expect(s.project.sharedDoc.polarity).toBe('H');
    expect(s.getFieldValue('polarity')).toBe('H');
  });

  test('limit checkbox model bridge round-trips via callbacks', () => {
    const dom: Record<string, boolean> = { a: true, b: false };
    s.syncLimitCheckedStates(['a', 'b'], (k) => dom[k]);
    expect(s.currentGraph.limitCheckedStates).toEqual({ a: true, b: false });
    const restored: Record<string, boolean> = {};
    s.restoreLimitCheckedStates((k, v) => {
      restored[k] = v;
    });
    expect(restored).toEqual({ a: true, b: false });
  });

  test('dirty tracking + observer notify', () => {
    let hits = 0;
    const off = s.subscribe(() => hits++);
    expect(s.isDirty()).toBe(false);
    s.markDirty();
    expect(s.isDirty()).toBe(true);
    expect(hits).toBe(1);
    s.emit();
    expect(hits).toBe(2);
    off();
    s.emit();
    expect(hits).toBe(2); // unsubscribed
    s.clearDirty();
    expect(s.isDirty()).toBe(false);
  });
});

describe('normalizeProjectShape', () => {
  test('backfills missing shared fields without clobbering existing', () => {
    const p = { graphs: {}, currentGraphId: 'x', name: 'p' } as never;
    const out = normalizeProjectShape(p);
    expect(out.sharedFieldKeys).toEqual([]);
    expect(out.sharedDoc).toEqual({});
    out.sharedFieldKeys.push('eut');
    normalizeProjectShape(out);
    expect(out.sharedFieldKeys).toEqual(['eut']); // untouched second time
  });

  test('backfills defaultViewport for pre-schema projects and keeps a saved one', () => {
    const old = { graphs: {}, currentGraphId: 'x', name: 'p' } as never;
    expect(normalizeProjectShape(old).defaultViewport).toEqual(DEFAULT_VIEWPORT);
    // Pre-toggle projects always drew their manual markers.
    expect(normalizeProjectShape(old).showManualMarkers).toBe(true);

    const saved = {
      graphs: {},
      currentGraphId: 'x',
      name: 'p',
      defaultViewport: { xMin: 150, xMax: 6000, yMin: 10, yMax: 90 },
    } as never;
    expect(normalizeProjectShape(saved).defaultViewport).toEqual({
      xMin: 150, xMax: 6000, yMin: 10, yMax: 90,
    });
  });

  test('views without a per-view viewport inherit the project-wide one', () => {
    const preSplit = {
      graphs: { a: { id: 'a' }, b: { id: 'b' } },
      currentGraphId: 'a',
      name: 'p',
      defaultViewport: { xMin: 150, xMax: 6000, yMin: 10, yMax: 90 },
    } as never;
    const out = normalizeProjectShape(preSplit);
    expect(out.graphs.a.defaultViewport).toEqual({ xMin: 150, xMax: 6000, yMin: 10, yMax: 90 });
    expect(out.graphs.b.defaultViewport).toEqual({ xMin: 150, xMax: 6000, yMin: 10, yMax: 90 });
  });

  test('backfills per-view fields a pre-schema save never had', () => {
    // A view saved before metaFieldOrder/metaFieldVisible existed: the metadata panel
    // iterates those directly and throws on undefined.
    const p = {
      graphs: { a: { id: 'a', name: 'Old View' } },
      currentGraphId: 'a',
      name: 'p',
    } as never;
    const g = normalizeProjectShape(p).graphs.a;
    expect(g.metaFieldOrder).toContain('eut');
    expect(g.metaFieldOrder[g.metaFieldOrder.length - 1]).toBe('customNotes');
    expect(g.metaFieldVisible.eut).toBe(true);
    expect(g.doc.customFields).toEqual({});
    expect(g.traces).toEqual([]);
    expect(g.markers).toEqual([]);
    expect(g.zoomWindows).toEqual([]);
    expect(g.limitCheckedStates).toEqual({});
    expect(g.axis).toBeNull();
  });

  test('appends built-in fields added since a project was saved, hidden, customNotes last', () => {
    const p = {
      graphs: {
        a: {
          id: 'a',
          name: 'v',
          metaFieldOrder: ['eut', 'engineer', 'customNotes'],
          metaFieldVisible: { eut: true, engineer: true, customNotes: true },
        },
      },
      currentGraphId: 'a',
      name: 'p',
    } as never;
    const g = normalizeProjectShape(p).graphs.a;
    expect(g.metaFieldOrder.slice(0, 2)).toEqual(['eut', 'engineer']);
    expect(g.metaFieldOrder).toContain('client');
    expect(g.metaFieldOrder[g.metaFieldOrder.length - 1]).toBe('customNotes');
    // Newly-surfaced fields stay hidden, so nothing appears in an existing report by surprise.
    expect(!!g.metaFieldVisible.client).toBe(false);
    // Existing visibility choices are untouched.
    expect(g.metaFieldVisible.engineer).toBe(true);
  });

  test('leaves an already-current view alone', () => {
    const s = new ProjectState();
    const before = JSON.parse(JSON.stringify(s.project.graphs.default));
    normalizeProjectShape(s.project);
    expect(s.project.graphs.default).toEqual(before);
  });

  test('a view keeps its own viewport and gets it repaired, not the project one', () => {
    const mixed = {
      graphs: {
        a: { id: 'a', defaultViewport: { xMin: 1000, xMax: 18000, yMin: 20, yMax: 100 } },
        b: { id: 'b', defaultViewport: { xMin: 0, xMax: 500, yMin: 0, yMax: 80 } },
      },
      currentGraphId: 'a',
      name: 'p',
      defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    } as never;
    const out = normalizeProjectShape(mixed);
    expect(out.graphs.a.defaultViewport).toEqual({ xMin: 1000, xMax: 18000, yMin: 20, yMax: 100 });
    // xMin <= 0 renders nothing on a log axis, so it is repaired per-view.
    expect(out.graphs.b.defaultViewport.xMin).toBe(DEFAULT_VIEWPORT.xMin);
  });
});

describe('per-view default viewport', () => {
  test('new project starts at 30-1000 MHz / 0-80 dBuV with markers shown', () => {
    const s = new ProjectState();
    expect(s.defaultViewport).toEqual({ xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    expect(s.project.showManualMarkers).toBe(true);
  });

  test('a saved showManualMarkers: false survives normalization', () => {
    const p = { graphs: {}, currentGraphId: 'x', name: 'p', showManualMarkers: false } as never;
    expect(normalizeProjectShape(p).showManualMarkers).toBe(false);
  });

  test('setter stores a sanitized range on the CURRENT view', () => {
    const s = new ProjectState();
    s.defaultViewport = { xMin: 150, xMax: 6000, yMin: 20, yMax: 100 };
    expect(s.currentGraph.defaultViewport).toEqual({ xMin: 150, xMax: 6000, yMin: 20, yMax: 100 });
    // A blank input box (NaN) keeps the factory value for that field only.
    s.defaultViewport = { xMin: NaN, xMax: 6000, yMin: 20, yMax: 100 };
    expect(s.currentGraph.defaultViewport.xMin).toBe(DEFAULT_VIEWPORT.xMin);
  });

  test('each view holds its own range — editing one leaves the others alone', () => {
    const s = new ProjectState();
    // A conducted-emissions view.
    s.defaultViewport = { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };
    // A radiated view judged against a different standard.
    const radiated = s.createGraph('Radiated');
    s.project.currentGraphId = radiated;
    s.defaultViewport = { xMin: 1000, xMax: 18000, yMin: 20, yMax: 110 };

    expect(s.project.graphs.default.defaultViewport).toEqual({ xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    expect(s.project.graphs[radiated].defaultViewport).toEqual({ xMin: 1000, xMax: 18000, yMin: 20, yMax: 110 });
  });

  test('a new view starts from the viewport of the view it was created from', () => {
    const s = new ProjectState();
    s.defaultViewport = { xMin: 1000, xMax: 18000, yMin: 20, yMax: 110 };
    const next = s.createGraph('View 2');
    expect(s.project.graphs[next].defaultViewport).toEqual({ xMin: 1000, xMax: 18000, yMin: 20, yMax: 110 });
    // ...and is a copy, not a shared reference.
    s.project.graphs[next].defaultViewport.xMax = 26500;
    expect(s.project.graphs.default.defaultViewport.xMax).toBe(18000);
  });

  test('a duplicated view carries the source view range independently', () => {
    const s = new ProjectState();
    s.defaultViewport = { xMin: 150, xMax: 6000, yMin: 10, yMax: 90 };
    const copy = s.duplicateGraph('default')!;
    expect(s.project.graphs[copy].defaultViewport).toEqual({ xMin: 150, xMax: 6000, yMin: 10, yMax: 90 });
    s.project.graphs[copy].defaultViewport.yMax = 120;
    expect(s.project.graphs.default.defaultViewport.yMax).toBe(90);
  });
});

describe('computeProjectManifestStats', () => {
  test('counts graphs and sums traces across them', () => {
    const graphs = {
      g1: { traces: [makeTrace('t1', null, null), makeTrace('t2', null, null)] },
      g2: { traces: [makeTrace('t3', null, null)] },
    } as never;
    expect(computeProjectManifestStats(graphs)).toEqual({ graphCount: 2, traceCount: 3 });
  });

  test('a graph with no traces array counts as zero traces', () => {
    const graphs = { g1: {} } as never;
    expect(computeProjectManifestStats(graphs)).toEqual({ graphCount: 1, traceCount: 0 });
  });

  test('no graphs returns zeros', () => {
    expect(computeProjectManifestStats({})).toEqual({ graphCount: 0, traceCount: 0 });
  });
});

describe('trace-data cache offload/restore', () => {
  let cache: Map<string, CachedTraceData>;
  beforeEach(() => {
    cache = new Map();
  });

  test('unload moves arrays to cache and nulls the trace', () => {
    const t = makeTrace('t1', [1, 2, 3], [4, 5, 6]);
    unloadSingleTraceData(t, cache);
    expect(t.freqs).toBeNull();
    expect(t._dataUnloaded).toBe(true);
    expect(cache.get('t1')).toEqual({ freqs: [1, 2, 3], amps: [4, 5, 6] });
  });

  test('unload is a no-op for an already-empty trace', () => {
    const t = makeTrace('t1', [], []);
    unloadSingleTraceData(t, cache);
    expect(cache.has('t1')).toBe(false);
    expect(t._dataUnloaded).toBeUndefined();
  });

  test('restore pulls arrays back and evicts the cache entry', () => {
    const t = makeTrace('t1', [1], [2]);
    unloadSingleTraceData(t, cache);
    const { freqs, amps } = restoreSingleTraceFromCache(t, cache);
    expect(freqs).toEqual([1]);
    expect(amps).toEqual([2]);
    expect(t._dataUnloaded).toBeUndefined();
    expect(cache.has('t1')).toBe(false);
  });

  test('restoreAll skips the active graph, refills the rest', () => {
    const graphs = {
      active: { traces: [makeTrace('a', null, null)] },
      other: { traces: [makeTrace('b', null, null)] },
    } as never;
    cache.set('a', { freqs: [9], amps: [9] });
    cache.set('b', { freqs: [1], amps: [2] });
    restoreAllGraphTracesFromCache(graphs, 'active', cache);
    expect((graphs as never as { active: { traces: Trace[] } }).active.traces[0].freqs).toBeNull();
    expect((graphs as never as { other: { traces: Trace[] } }).other.traces[0].freqs).toEqual([1]);
  });

  test('deepCopyTraceArrays returns independent arrays', () => {
    const t = makeTrace('t1', [1, 2], [3, 4]);
    const copy = deepCopyTraceArrays(t);
    copy.freqs![0] = 99;
    expect(t.freqs![0]).toBe(1);
  });

  test('deepCopyTraceArrays returns undefined for empty traces', () => {
    expect(deepCopyTraceArrays(makeTrace('t1', [], []))).toEqual({ freqs: undefined, amps: undefined });
  });
});

describe('session state', () => {
  afterEach(() => {
    setViewOnly(false);
    setMemorySaver(false);
  });

  test('view-only flag defaults false and round-trips', () => {
    expect(isViewOnly()).toBe(false);
    setViewOnly(true);
    expect(isViewOnly()).toBe(true);
    expect(session.viewOnly).toBe(true);
  });

  test('memory-saver flag defaults false and round-trips', () => {
    expect(isMemorySaver()).toBe(false);
    setMemorySaver(true);
    expect(isMemorySaver()).toBe(true);
    expect(session.memorySaver).toBe(true);
  });
});
