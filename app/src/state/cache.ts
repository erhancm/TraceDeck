// Trace raw-data cache + offload helpers. Runtime-only state (not persisted).
//
// Memory-saver mode offloads inactive graphs' freqs/amps arrays out of the model
// and into this cache, then restores them on demand (before a tab activates, or
// before serialization). Logic ported from the tested pure.js bug-fix helpers.

import type { Trace, Graph, TraceSamples } from '../types/project';

export interface CachedTraceData {
  freqs: TraceSamples | null;
  amps: TraceSamples | null;
}

/** traceId -> offloaded { freqs, amps }. */
export const graphDataCache = new Map<string, CachedTraceData>();

/**
 * Offload a trace's raw arrays into `cache` and null them on the trace (not delete),
 * flagging it so serialization/restore knows to pull them back.
 */
export function unloadSingleTraceData(meta: Trace, cache = graphDataCache): void {
  if (meta.freqs && meta.freqs.length > 0) {
    if (!cache.has(meta.id)) {
      cache.set(meta.id, { freqs: meta.freqs, amps: meta.amps });
    }
    meta._dataUnloaded = true;
    meta.freqs = null;
    meta.amps = null;
  }
}

/**
 * Restore one trace's arrays from cache, clearing the unloaded flag and evicting
 * the cache entry. Returns the resolved arrays and mutates `meta` in place.
 */
export function restoreSingleTraceFromCache(
  meta: Trace,
  cache = graphDataCache,
): { freqs: TraceSamples | null; amps: TraceSamples | null } {
  let traceFreqs = meta.freqs;
  let traceAmps = meta.amps;
  if ((!traceFreqs || traceFreqs.length === 0) && cache.has(meta.id)) {
    const cached = cache.get(meta.id)!;
    traceFreqs = cached.freqs;
    traceAmps = cached.amps;
    meta.freqs = traceFreqs;
    meta.amps = traceAmps;
    delete meta._dataUnloaded;
    cache.delete(meta.id);
  }
  return { freqs: traceFreqs, amps: traceAmps };
}

/**
 * Restore raw data for every non-active graph's traces from `cache` before the
 * project is serialized (so offloaded data isn't lost from the saved file).
 */
export function restoreAllGraphTracesFromCache(
  graphs: Record<string, Graph>,
  currentGraphId: string,
  cache = graphDataCache,
): void {
  for (const gid of Object.keys(graphs)) {
    if (gid === currentGraphId) continue;
    const g = graphs[gid];
    if (g && g.traces) {
      g.traces.forEach((meta) => {
        if ((!meta.freqs || meta.freqs.length === 0) && cache.has(meta.id)) {
          const cached = cache.get(meta.id)!;
          meta.freqs = cached.freqs;
          meta.amps = cached.amps;
        }
      });
    }
  }
}

/**
 * Deep-copy a trace's freqs/amps into fresh arrays so moving a trace between graphs
 * doesn't leave the source and destination sharing (and mutating) one array.
 */
export function deepCopyTraceArrays(trace: Trace): {
  freqs: Float64Array | undefined;
  amps: Float64Array | undefined;
} {
  if (trace.freqs && trace.amps && trace.freqs.length > 0) {
    return {
      freqs: trace.freqs instanceof Float64Array ? trace.freqs.slice() : Float64Array.from(trace.freqs),
      amps: trace.amps instanceof Float64Array ? trace.amps.slice() : Float64Array.from(trace.amps),
    };
  }
  return { freqs: undefined, amps: undefined };
}
