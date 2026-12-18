// Structural validation for a parsed .lvproj / saved-project payload.
//
// deserializeProject() clears the worker's traces and swaps out projectState.project, so
// anything that throws halfway through leaves the open project destroyed. Every load
// path (import, local open, cloud open) therefore runs this check on the parsed JSON
// first: it either returns the normalized project or throws a readable Error, and in
// the failing case nothing in the editor has been touched yet.
//
// It checks shapes only — the things the loader, tab bar and panels iterate — and the
// numeric bounds the log-frequency chart needs, not data quality. Older payloads with
// missing optional fields are fine; normalizeProjectShape fills those in.
import type { Project } from '../types/project';
import { normalizeProjectShape } from '../state/store';

/** Keys that would act on Object.prototype when used in a plain-object map. */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** "constructor" as a view id made ProjectState.currentGraph return Object, not a graph. */
function assertSafeKey(where: string, key: string): void {
  if (RESERVED_KEYS.has(key)) throw new Error(`${where} uses the reserved name "${key}".`);
}

const MAX_DEPTH = 64;
const MAX_FREQ = 1e12; // 1 THz — far above any conducted/radiated sweep
const MAX_LEVEL = 1e6; // dB values are ~0-200; anything near this is garbage

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A number that JSON can hold and the chart can plot. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Iterative guard against payloads nested deep enough to overflow JSON.stringify on the
 * next save (the validator itself only walks a few levels). Iterative so the guard can
 * never overflow the stack on the very input it is checking.
 */
function checkDepth(root: unknown, prevalidatedArrays?: WeakSet<object>): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (!value || typeof value !== 'object') continue;
    if (depth > MAX_DEPTH) throw new Error('This file is nested too deeply to open safely.');
    if (Array.isArray(value)) {
      // Trace sample arrays were already checked element by element (all finite numbers),
      // so walking their thousands of entries again only to find no nested objects is a
      // wasted full scan on every project load.
      if (prevalidatedArrays && prevalidatedArrays.has(value)) continue;
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (item && typeof item === 'object') stack.push({ value: item, depth: depth + 1 });
      }
    } else {
      for (const item of Object.values(value as Record<string, unknown>)) {
        if (item && typeof item === 'object') stack.push({ value: item, depth: depth + 1 });
      }
    }
  }
}

function viewLabel(graph: Record<string, unknown>, id: string): string {
  const name = graph.name;
  return typeof name === 'string' && name.trim() ? name.trim() : id;
}

function checkSampleValue(where: string, value: unknown, kind: 'frequency' | 'amplitude'): void {
  if (!isFiniteNumber(value)) {
    throw new Error(`${where} has non-numeric sample data.`);
  }
  if (kind === 'frequency') {
    if (!(value > 0)) {
      throw new Error(`${where} has a sample frequency that is zero or negative, which cannot be plotted.`);
    }
    if (value > MAX_FREQ) {
      throw new Error(`${where} has a sample frequency outside the plottable range.`);
    }
  } else if (Math.abs(value) > MAX_LEVEL) {
    throw new Error(`${where} has a sample amplitude outside the plottable range.`);
  }
}

function checkSampleArrays(
  view: string,
  trace: Record<string, unknown>,
  index: number,
  prevalidatedArrays?: WeakSet<object>,
): void {
  const where = `View "${view}" trace #${index + 1}`;
  const id = trace.id;
  for (const key of ['freqs', 'amps'] as const) {
    const value = trace[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) throw new Error(`${where} has malformed sample data (${key} is not a list).`);
  }
  const freqs = trace.freqs;
  const amps = trace.amps;
  if (Array.isArray(freqs) && Array.isArray(amps) && freqs.length !== amps.length) {
    throw new Error(
      `${where} has ${freqs.length} sample frequencies and ${amps.length} amplitudes — the trace data is truncated.`,
    );
  }
  // Check every sample: a bad value in the middle would make the chart silently drop
  // the trace, and the scan is a cheap linear pass over arrays that are already in memory.
  // Build the error location once per trace: interpolating it inside the loop allocated a
  // fresh string for every sample (millions on a large project) and triggered heavy GC
  // during project load.
  const sampleWhere = `${where} (${String(id ?? '')})`;
  if (Array.isArray(freqs)) {
    for (const value of freqs) {
      checkSampleValue(sampleWhere, value, 'frequency');
    }
    prevalidatedArrays?.add(freqs);
  }
  if (Array.isArray(amps)) {
    for (const value of amps) {
      checkSampleValue(sampleWhere, value, 'amplitude');
    }
    prevalidatedArrays?.add(amps);
  }
}

function checkLimitDef(view: string, key: string, def: unknown): void {
  assertSafeKey(`View "${view}" limit line`, key);
  if (!isPlainObject(def)) throw new Error(`View "${view}" limit line "${key}" is malformed.`);
  if (def.data === undefined || def.data === null) return;
  if (!Array.isArray(def.data)) throw new Error(`View "${view}" limit line "${key}" has malformed points.`);
  for (const point of def.data) {
    if (!isPlainObject(point) || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
      throw new Error(`View "${view}" limit line "${key}" has a point that is not a frequency/level pair.`);
    }
    if (!(point.x > 0) || point.x > MAX_FREQ || Math.abs(point.y) > MAX_LEVEL) {
      throw new Error(`View "${view}" limit line "${key}" has a point outside the plottable range.`);
    }
  }
}

function checkZoomWindows(where: string, list: unknown[]): void {
  list.forEach((win, index) => {
    const label = `${where} zoom window #${index + 1}`;
    if (!isPlainObject(win)) throw new Error(`${label} is not a zoom window record.`);
    if (win.name !== undefined && typeof win.name !== 'string') {
      throw new Error(`${label} has a name that is not text.`);
    }
    const bounds = ['xMin', 'xMax', 'yMin', 'yMax'] as const;
    for (const key of bounds) {
      if (!isFiniteNumber(win[key])) {
        throw new Error(`${label} has a missing or non-numeric ${key} bound.`);
      }
    }
    const xMin = win.xMin as number;
    const xMax = win.xMax as number;
    const yMin = win.yMin as number;
    const yMax = win.yMax as number;
    if (!(xMin > 0) || !(xMax > 0) || xMin > MAX_FREQ || xMax > MAX_FREQ
      || Math.abs(yMin) > MAX_LEVEL || Math.abs(yMax) > MAX_LEVEL) {
      throw new Error(`${label} has bounds outside the plottable range.`);
    }
    if (!(xMax > xMin) || !(yMax > yMin)) {
      throw new Error(`${label} has bounds that do not form a usable frame.`);
    }
  });
}

function checkGraph(graph: unknown, id: string, prevalidatedArrays?: WeakSet<object>): void {
  if (!isPlainObject(graph)) throw new Error(`This file's view "${id}" is not a view record.`);
  const view = viewLabel(graph, id);

  if (graph.traces !== undefined && !Array.isArray(graph.traces)) {
    throw new Error(`View "${view}" has malformed trace data (traces is not a list).`);
  }
  if (Array.isArray(graph.traces)) {
    graph.traces.forEach((trace, index) => {
      if (!isPlainObject(trace)) {
        throw new Error(`View "${view}" trace #${index + 1} is not a trace record.`);
      }
      if (typeof trace.id !== 'string' || !trace.id.trim()) {
        throw new Error(`View "${view}" trace #${index + 1} has no id, so it cannot be restored.`);
      }
      assertSafeKey(`View "${view}" trace id`, trace.id);
      checkSampleArrays(view, trace, index, prevalidatedArrays);
    });
  }

  if (graph.limits !== undefined) {
    const limits = graph.limits;
    if (!isPlainObject(limits)) {
      throw new Error(`View "${view}" has malformed limit lines (limits is not a list of lines).`);
    }
    Object.keys(limits).forEach((key) => checkLimitDef(view, key, limits[key]));
  }

  for (const key of ['markers', 'zoomWindows'] as const) {
    if (graph[key] !== undefined && !Array.isArray(graph[key])) {
      throw new Error(`View "${view}" has a malformed ${key === 'markers' ? 'marker list' : 'zoom window list'}.`);
    }
  }
  if (Array.isArray(graph.zoomWindows)) {
    checkZoomWindows(`View "${view}"`, graph.zoomWindows);
  }

  if (graph.doc !== undefined && !isPlainObject(graph.doc)) {
    throw new Error(`View "${view}" has a malformed documentation block.`);
  }
  if (isPlainObject(graph.doc)) {
    const customFields = graph.doc.customFields;
    if (customFields !== undefined && customFields !== null && !isPlainObject(customFields)) {
      throw new Error(`View "${view}" has malformed custom documentation fields.`);
    }
    if (isPlainObject(customFields)) {
      Object.keys(customFields).forEach((key) =>
        assertSafeKey(`View "${view}" documentation field`, key),
      );
    }
  }
  if (graph.axis !== undefined && graph.axis !== null && !isPlainObject(graph.axis)) {
    throw new Error(`View "${view}" has a malformed axis range.`);
  }
  for (const key of ['limitCheckedStates', 'visibleDocFields'] as const) {
    if (graph[key] !== undefined && !isPlainObject(graph[key])) {
      throw new Error(`View "${view}" has malformed ${key}.`);
    }
  }
}

function checkOrganizerSection(raw: Record<string, unknown>, key: string): void {
  const section = raw[key];
  if (section === undefined) return;
  if (!isPlainObject(section)) throw new Error(`This file's ${key} section is malformed.`);
  Object.keys(section).forEach((id) => {
    const entry = section[id];
    if (!isPlainObject(entry)) {
      throw new Error(`This file's ${key} entry "${id}" is not a valid record.`);
    }
    assertSafeKey(`This file's ${key} entry`, id);
  });
  // Fields normalizeProjectShape reads without a guard; reject the wrong type here,
  // before normalization can throw a raw TypeError ("Cannot create property ...").
  Object.keys(section).forEach((id) => {
    const entry = section[id] as Record<string, unknown>;
    if (key === 'tests') {
      if (entry.expectedPols !== undefined && !Array.isArray(entry.expectedPols)) {
        throw new Error(`This file's test "${id}" has a malformed polarity list.`);
      }
      if (entry.limitKeys !== undefined && !isPlainObject(entry.limitKeys)) {
        throw new Error(`This file's test "${id}" has malformed limit keys.`);
      }
      if (entry.selectedRunByView !== undefined && !isPlainObject(entry.selectedRunByView)) {
        throw new Error(`This file's test "${id}" has malformed selected runs.`);
      }
      if (entry.runIds !== undefined && !Array.isArray(entry.runIds)) {
        throw new Error(`This file's test "${id}" has a malformed run list.`);
      }
    } else if (key === 'runs') {
      if (entry.views !== undefined && !isPlainObject(entry.views)) {
        throw new Error(`This file's run "${id}" has malformed view links.`);
      }
    } else if (key === 'euts') {
      if (entry.modeIds !== undefined && !Array.isArray(entry.modeIds)) {
        throw new Error(`This file's EUT "${id}" has malformed mode links.`);
      }
    }
  });
}

/**
 * Validate the snapshot embedded in an offline HTML export and return it with the
 * normalized project. The export wraps the saved project in a snapshot
 * ({ type, version, createdAt, project, theme }) — not a bare .lvproj file — and the
 * offline boot path must apply the same shape checks as import/local/cloud open before
 * handing it to loadSnapshot(). Throws a readable Error and leaves the input untouched.
 */
/**
 * Validate a read-only snapshot before loadSnapshot(): shared links (window.__SNAPSHOT__)
 * and the #view-local dev preview. Version 2 snapshots carry a project and get the full
 * .lvproj shape checks; legacy version 1 single-graph snapshots are still accepted (old
 * links must keep opening) with shape checks on the fields loadSnapshot() iterates.
 */
export function validateViewSnapshot(snapshot: unknown): Record<string, unknown> {
  if (!isPlainObject(snapshot)) {
    throw new Error('This snapshot does not contain a TraceDeck project.');
  }
  checkDepth(snapshot);
  if (snapshot.project !== undefined) {
    return validateExportedSnapshot(snapshot);
  }
  validateLegacySnapshot(snapshot);
  return snapshot;
}

/** Shape checks for a legacy (version 1) single-graph snapshot. */
function validateLegacySnapshot(snapshot: Record<string, unknown>): void {
  for (const key of ['traces', 'limits', 'markers', 'zoomWindows'] as const) {
    if (snapshot[key] !== undefined && !Array.isArray(snapshot[key])) {
      throw new Error(`This snapshot's ${key} section is malformed.`);
    }
  }
  if (Array.isArray(snapshot.zoomWindows)) {
    checkZoomWindows("This snapshot's", snapshot.zoomWindows);
  }
  if (Array.isArray(snapshot.traces)) {
    snapshot.traces.forEach((trace, index) => {
      if (!isPlainObject(trace)) {
        throw new Error(`This snapshot's trace #${index + 1} is not a trace record.`);
      }
      if (typeof trace.id !== 'string' || !trace.id.trim()) {
        throw new Error(`This snapshot's trace #${index + 1} has no id, so it cannot be restored.`);
      }
      assertSafeKey(`This snapshot's trace id`, trace.id);
      checkSampleArrays('Shared snapshot', trace, index);
    });
  }
  if (Array.isArray(snapshot.limits)) {
    snapshot.limits.forEach((limit, index) => {
      if (!isPlainObject(limit) || typeof limit.key !== 'string' || !limit.key.trim()) {
        throw new Error(`This snapshot's limit line #${index + 1} is malformed.`);
      }
      // loadSnapshot() assigns limitDefinitions[limit.key] = def on a plain object;
      // a reserved name would mutate its prototype instead of adding a line.
      assertSafeKey("This snapshot's limit line", limit.key);
      if (limit.def !== undefined && !isPlainObject(limit.def)) {
        throw new Error(`This snapshot's limit line "${limit.key}" is malformed.`);
      }
    });
  }
  for (const key of ['doc', 'markerSettings', 'axis'] as const) {
    if (snapshot[key] !== undefined && snapshot[key] !== null && !isPlainObject(snapshot[key])) {
      throw new Error(`This snapshot's ${key === 'markerSettings' ? 'marker settings' : key} block is malformed.`);
    }
  }
}

export function validateExportedSnapshot(snapshot: unknown): Record<string, unknown> & { project: Project } {
  if (!isPlainObject(snapshot)) {
    throw new Error('This offline export does not contain a TraceDeck project.');
  }
  const project = validateImportedProject(snapshot);
  return { ...snapshot, project };
}

/**
 * Validate a parsed project payload and return it normalized.
 * Throws an Error whose message can be shown to the user; never touches editor state.
 */
export function validateImportedProject(data: unknown): Project {
  if (!isPlainObject(data)) throw new Error('This file is not a TraceDeck project file.');
  const raw = data.project;
  if (!isPlainObject(raw)) throw new Error('This file is not a TraceDeck project file (no "project" section).');
  const rawGraphs = raw.graphs;
  if (!isPlainObject(rawGraphs)) throw new Error('This file is not a TraceDeck project file (no views).');
  const graphIds = Object.keys(rawGraphs);
  if (graphIds.length === 0) throw new Error('This file holds no views, so there is nothing to open.');

  const prevalidatedArrays = new WeakSet<object>();
  graphIds.forEach((id) => {
    assertSafeKey("This file's view list", id);
    checkGraph(rawGraphs[id], id, prevalidatedArrays);
  });

  // A stale or hostile currentGraphId ("constructor" resolves on Object.prototype) must
  // never select a non-graph; fall back to the first view, as ProjectState does.
  const currentId = raw.currentGraphId;
  if (typeof currentId !== 'string' || !Object.prototype.hasOwnProperty.call(rawGraphs, currentId)) {
    raw.currentGraphId = graphIds[0];
  }

  for (const key of ['euts', 'modes', 'tests', 'runs']) {
    checkOrganizerSection(raw, key);
  }
  if (raw.sharedFieldKeys !== undefined && !Array.isArray(raw.sharedFieldKeys)) {
    throw new Error("This file's shared field list is malformed.");
  }
  if (raw.sharedDoc !== undefined && !isPlainObject(raw.sharedDoc)) {
    throw new Error("This file's shared document block is malformed.");
  }
  // Depth guard runs after shape/sample checks so it can skip the trace sample arrays
  // those checks already walked (shape checks never recurse into arbitrary nesting).
  checkDepth(data, prevalidatedArrays);

  return normalizeProjectShape(raw as unknown as Project);
}
