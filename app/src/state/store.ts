// Central project state — the single source of truth that replaces the ~100 loose
// globals in graph_viewer.html. Pure data model + a small observer so upper layers
// react to changes without the store importing them (breaks the store<->ui cycle:
// ui.subscribe(store); store never imports ui).
//
// The DOM-coupled syncDocFields{From,To}DOM methods from the original ProjectState
// deliberately do NOT live here — they belong in the ui layer (meta-panel), which
// will read/write the DOM and call getFieldValue/setFieldValue on this model.

import type { Project, Graph, BuiltinDocKey } from '../types/project';
import type { AxisRange } from '../types/chart';
import { META_FIELD_LABELS, genId } from '../core/format';
import { createDefaultViewport, sanitizeViewport } from '../chart/range';
import { normalizeViewMode } from '../chart/view-mode';
import { ensureOrganizer } from './organizer';
import { toModelArray } from '../core/model-array';

/** The 11 built-in metadata fields, in the order a fresh view lists them. */
const DEFAULT_META_FIELD_ORDER: string[] = [
  'eut', 'equipmentId', 'serialNumber', 'operationCondition',
  'polarity', 'operatingMode', 'client', 'operator',
  'engineer', 'notes', 'customNotes',
];

/**
 * Canonical shape of a brand-new view. `viewport` seeds its default range (omitted =
 * the factory 30–1000 MHz / 0–80 dBµV).
 */
export function createGraphShape(
  id: string,
  name: string,
  viewport?: Partial<AxisRange> | null,
): Graph {
  return {
    id,
    name,
    traces: [],
    limits: Object.create(null),
    markers: [],
    zoomWindows: [],
    doc: {
      eut: 'Engineering Prototype Block',
      engineer: '',
      notes: '',
      equipmentId: '',
      serialNumber: '',
      operationCondition: '',
      polarity: '',
      operatingMode: '',
      client: '',
      operator: '',
      customNotes: '',
      customFields: Object.create(null),
    },
    metaFieldOrder: DEFAULT_META_FIELD_ORDER.slice(),
    metaFieldVisible: {
      eut: true, equipmentId: false, serialNumber: false, operationCondition: false,
      polarity: false, operatingMode: false, client: false, operator: false,
      engineer: true, notes: true, customNotes: true,
    },
    axis: null,
    defaultViewport: sanitizeViewport(viewport),
    limitCheckedStates: Object.create(null),
    visibleDocFields: Object.create(null),
    viewMode: normalizeViewMode(null),
  };
}

/**
 * Backfill one saved view to the current Graph shape, in place.
 *
 * Not cosmetic: the metadata panel iterates `metaFieldOrder` and indexes `metaFieldVisible`
 * directly, so a view saved before those fields existed throws on render and takes the whole
 * Report Documentation panel down with it. Built-in field keys added after a project was
 * saved are appended to that view's order (hidden by default, so nothing new silently
 * appears in its report) — otherwise they'd be unreachable from Manage Fields forever.
 *
 * `fallbackViewport` is the project-wide default: views predating per-view viewports inherit
 * it, which reproduces exactly the old single-range behaviour.
 */
export function normalizeGraphShape(
  graph: Graph,
  id: string,
  fallbackViewport?: Partial<AxisRange> | null,
): Graph {
  const template = createGraphShape(id, graph.name || 'View', fallbackViewport);

  if (!graph.id) graph.id = id;
  if (typeof graph.name !== 'string') graph.name = template.name;
  if (!Array.isArray(graph.traces)) graph.traces = [];
  // Legacy saved arrays arrive as plain number[] from JSON; the model holds typed
  // Float64Arrays so a cold view transfers them without per-element conversion.
  (graph.traces as unknown as Array<Record<string, unknown>>).forEach((trace) => {
    if (!trace || typeof trace !== 'object') return;
    if (trace.freqs != null) trace.freqs = toModelArray(trace.freqs as ArrayLike<number>);
    if (trace.amps != null) trace.amps = toModelArray(trace.amps as ArrayLike<number>);
  });
  if (!graph.limits) graph.limits = Object.create(null);
  if (!Array.isArray(graph.markers)) graph.markers = [];
  if (!Array.isArray(graph.zoomWindows)) graph.zoomWindows = [];
  if (!graph.limitCheckedStates) graph.limitCheckedStates = Object.create(null);
  if (!graph.visibleDocFields) graph.visibleDocFields = Object.create(null);
  if (graph.axis === undefined) graph.axis = null;
  graph.viewMode = normalizeViewMode(graph.viewMode);

  if (!graph.doc) graph.doc = template.doc;
  else if (!graph.doc.customFields) graph.doc.customFields = Object.create(null);

  if (!Array.isArray(graph.metaFieldOrder) || graph.metaFieldOrder.length === 0) {
    graph.metaFieldOrder = template.metaFieldOrder;
  } else {
    const present = new Set(graph.metaFieldOrder);
    const missing = DEFAULT_META_FIELD_ORDER.filter((k) => !present.has(k));
    if (missing.length) {
      // customNotes is the free-text block the panel always renders last.
      graph.metaFieldOrder = graph.metaFieldOrder
        .concat(missing)
        .filter((k) => k !== 'customNotes')
        .concat(present.has('customNotes') || missing.includes('customNotes') ? ['customNotes'] : []);
    }
  }

  if (!graph.metaFieldVisible) graph.metaFieldVisible = template.metaFieldVisible;

  graph.defaultViewport = sanitizeViewport(graph.defaultViewport || fallbackViewport);
  return graph;
}

/**
 * Backfill fields that predate a schema addition. Older saved projects/snapshots
 * lack sharedFieldKeys/sharedDoc; default them to "nothing shared" (empty) rather
 * than the new-project default, so loading an old project doesn't silently merge
 * per-graph values. Call after every wholesale `project = <loaded data>` assignment.
 */
export function normalizeProjectShape(project: Project): Project {
  if (!project.sharedFieldKeys) project.sharedFieldKeys = [];
  if (!project.sharedDoc) project.sharedDoc = {};
  // Pre-defaultViewport projects get the factory range; existing ones are repaired
  // rather than trusted, since they round-trip through user-typed input fields.
  project.defaultViewport = sanitizeViewport(project.defaultViewport);
  if (!project.graphs) project.graphs = {};
  Object.keys(project.graphs).forEach((gid) => {
    const g = project.graphs[gid];
    if (!g) {
      delete project.graphs[gid];
      return;
    }
    normalizeGraphShape(g, gid, project.defaultViewport);
  });
  // Pre-toggle projects had no way to hide manual markers — they were always drawn.
  if (typeof project.showManualMarkers !== 'boolean') project.showManualMarkers = true;
  // Schema v2: materialize the EUT/mode/test/run layer and validate its references.
  // Old projects get empty collections (organized = false) rather than a silent
  // reinterpretation of their tabs; the Tests card offers the reviewable wizard.
  ensureOrganizer(project);
  return project;
}

export type StoreListener = () => void;

export class ProjectState {
  project: Project;
  private listeners = new Set<StoreListener>();
  private dirty = false;

  constructor() {
    this.project = {
      // No default project name on purpose: every project used to carry the same literal,
      // so two of them were indistinguishable in the local/cloud lists and a Save could
      // replace the wrong one. New Project asks for a name up front, and a project that
      // somehow reaches a save unnamed is asked for one there (graph_viewer.html).
      name: '',
      currentGraphId: 'default',
      graphs: { default: this._createGraph('default', 'Main View') },
      // Built-in fields whose VALUE is shared across every view (EUT is usually the
      // same physical unit regardless of which sweep you're viewing).
      sharedFieldKeys: ['eut'],
      sharedDoc: {},
      defaultViewport: createDefaultViewport(),
      showManualMarkers: true,
      schemaVersion: 2,
      euts: {},
      modes: {},
      tests: {},
      runs: {},
      currentTestId: null,
    };
  }

  /** `viewport` seeds the new view's default range; omitted = the factory 30–1000 / 0–80. */
  _createGraph(id: string, name: string, viewport?: Partial<AxisRange> | null): Graph {
    return createGraphShape(id, name, viewport);
  }

  get currentGraph(): Graph {
    const id = this.project.currentGraphId;
    // Own-property check: an id like "constructor" or "toString" is inherited from
    // Object.prototype, so a plain truthiness test would return a function as a graph.
    if (!Object.prototype.hasOwnProperty.call(this.project.graphs, id)) {
      // Should always be valid; warn rather than silently repointing so a stale id
      // is diagnosable. Hot path — deliberately does not itself re-render.
      console.warn(
        `ProjectState.currentGraph: currentGraphId "${id}" not found; falling back to first graph.`,
      );
      this.project.currentGraphId = Object.keys(this.project.graphs)[0];
    }
    return this.project.graphs[this.project.currentGraphId];
  }

  // Convenience accessors — every read/write routes through currentGraph.
  get traces() { return this.currentGraph.traces; }
  set traces(v) { this.currentGraph.traces = v; }
  get limits() { return this.currentGraph.limits; }
  set limits(v) { this.currentGraph.limits = v; }
  get markers() { return this.currentGraph.markers; }
  set markers(v) { this.currentGraph.markers = v; }
  get zoomWindows() { return this.currentGraph.zoomWindows; }
  set zoomWindows(v) { this.currentGraph.zoomWindows = v; }
  get doc() { return this.currentGraph.doc; }
  get axis() { return this.currentGraph.axis; }
  set axis(v) { this.currentGraph.axis = v; }
  get graphCount() { return Object.keys(this.project.graphs).length; }

  /**
   * The CURRENT view's default viewport — per-view, since separate tabs can hold sweeps
   * judged against different standards. Lazily backfilled from the project-wide value for
   * views saved before per-view viewports existed.
   */
  get defaultViewport(): AxisRange {
    const graph = this.currentGraph;
    if (!graph.defaultViewport) {
      graph.defaultViewport = sanitizeViewport(this.project.defaultViewport);
    }
    return graph.defaultViewport;
  }

  set defaultViewport(v: Partial<AxisRange> | null | undefined) {
    this.currentGraph.defaultViewport = sanitizeViewport(v);
  }

  /**
   * Append " (2)", " (3)"… if `desiredName` collides with another graph's name
   * (excluding `excludeGraphId`, so renaming a tab to its own name is a no-op).
   */
  uniqueGraphName(desiredName: string, excludeGraphId: string | null): string {
    const existing = new Set(
      Object.keys(this.project.graphs)
        .filter((id) => id !== excludeGraphId)
        .map((id) => this.project.graphs[id].name),
    );
    if (!existing.has(desiredName)) return desiredName;
    let n = 2;
    while (existing.has(`${desiredName} (${n})`)) n++;
    return `${desiredName} (${n})`;
  }

  /**
   * A new view inherits the default viewport of the view it was created from: successive
   * tabs are usually the same test campaign, and a tab for a different standard is one
   * edit away. Nothing else carries over.
   */
  createGraph(name?: string): string {
    const id = genId('graph_', '_', 6);
    const desiredName = name || `View ${this.graphCount + 1}`;
    this.project.graphs[id] = this._createGraph(
      id,
      this.uniqueGraphName(desiredName, null),
      this.defaultViewport,
    );
    return id;
  }

  /**
   * Deep-clone a graph into a new tab with a fresh graph id and fresh trace ids, so
   * its worker/cache keys can't collide with the source (deleting one tab must not
   * tear down the other's traces). Returns the new id, or null if `sourceId` is unknown.
   */
  duplicateGraph(sourceId: string): string | null {
    const src = this.project.graphs[sourceId];
    if (!src) return null;
    const id = genId('graph_', '_', 6);
    const clone: Graph = JSON.parse(JSON.stringify(src));
    clone.id = id;
    clone.name = this.uniqueGraphName(`${src.name || 'View'} (copy)`, null);
    (clone.traces || []).forEach((t, i) => {
      t.id = `trace_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`;
      // JSON.parse(JSON.stringify()) turns typed samples into plain arrays; restore them.
      if (t.freqs) t.freqs = toModelArray(t.freqs);
      if (t.amps) t.amps = toModelArray(t.amps);
    });
    this.project.graphs[id] = clone;
    return id;
  }

  deleteGraph(id: string): boolean {
    if (this.graphCount <= 1) return false;
    delete this.project.graphs[id];
    if (this.project.currentGraphId === id) {
      this.project.currentGraphId = Object.keys(this.project.graphs)[0];
    }
    return true;
  }

  /**
   * Move a view to a new position in the tab order.
   *
   * The *key order* of `project.graphs` is the tab order: `renderTabBar`, the overflow
   * list and a saved project all read it, so a reorder has to rebuild the object's keys
   * rather than keep a separate order array. The rebuild is done in place because the
   * object is held by the live project and by code that stores a reference to it.
   *
   * `toIndex` is the view's index in the list *without* it (0 … count-1), which is what
   * a drop slot between the remaining tabs means; out-of-range values clamp.
   * Returns false when the view is unknown or would not move.
   */
  reorderGraph(id: string, toIndex: number): boolean {
    const ids = Object.keys(this.project.graphs);
    const from = ids.indexOf(id);
    if (from < 0) return false;
    const wanted = Math.trunc(Number(toIndex));
    if (!Number.isFinite(wanted)) return false;
    const to = Math.max(0, Math.min(wanted, ids.length - 1));
    if (to === from) return false;

    const order = ids.slice();
    order.splice(from, 1);
    order.splice(to, 0, id);

    const byId = new Map(ids.map((gid) => [gid, this.project.graphs[gid]]));
    ids.forEach((gid) => { delete this.project.graphs[gid]; });
    order.forEach((gid) => { this.project.graphs[gid] = byId.get(gid)!; });
    return true;
  }

  // --- Shared-field helpers ------------------------------------------------------
  isFieldShared(key: string): boolean {
    return (this.project.sharedFieldKeys || []).includes(key);
  }

  /** Effective value of a built-in field, resolved through the shared layer. */
  getFieldValue(key: string): string {
    if (this.isFieldShared(key)) {
      return this.project.sharedDoc[key] != null ? this.project.sharedDoc[key] : '';
    }
    const v = this.doc[key as BuiltinDocKey];
    return typeof v === 'string' ? v : '';
  }

  setFieldValue(key: string, value: string): void {
    if (this.isFieldShared(key)) this.project.sharedDoc[key] = value;
    else (this.doc as Record<string, unknown>)[key] = value;
  }

  /**
   * Toggle whether a field is shared, preserving data across the transition:
   *  - ON: seed sharedDoc[key] from the current graph's value.
   *  - OFF: fan the shared value back out to every graph's doc[key] so each view
   *    keeps the same text until independently edited.
   */
  setFieldShared(key: string, shared: boolean): void {
    if (!this.project.sharedFieldKeys) this.project.sharedFieldKeys = [];
    if (!this.project.sharedDoc) this.project.sharedDoc = {};
    const keys = this.project.sharedFieldKeys;
    const already = keys.includes(key);
    if (shared && !already) {
      keys.push(key);
      const v = this.doc[key as BuiltinDocKey];
      this.project.sharedDoc[key] = typeof v === 'string' ? v : '';
    } else if (!shared && already) {
      const val = this.project.sharedDoc[key] != null ? this.project.sharedDoc[key] : '';
      keys.splice(keys.indexOf(key), 1);
      Object.keys(this.project.graphs).forEach((gid) => {
        (this.project.graphs[gid].doc as Record<string, unknown>)[key] = val;
      });
    }
  }

  getMetaFieldLabel(key: string): string {
    return META_FIELD_LABELS[key] || key;
  }

  // --- Limit checkbox <-> model bridge -------------------------------------------
  // getState/setState are injected by the ui layer so the model stays DOM-free.

  /** Persist current limit checkbox states into the current graph. */
  syncLimitCheckedStates(limitKeys: string[], getState: (key: string) => boolean): void {
    const graph = this.currentGraph;
    if (!graph.limitCheckedStates) graph.limitCheckedStates = Object.create(null);
    limitKeys.forEach((key) => {
      graph.limitCheckedStates[key] = getState(key);
    });
  }

  /** Restore limit checkbox states from the current graph. */
  restoreLimitCheckedStates(setState: (key: string, value: boolean) => void): void {
    const graph = this.currentGraph;
    if (graph.limitCheckedStates) {
      Object.keys(graph.limitCheckedStates).forEach((key) => {
        setState(key, graph.limitCheckedStates[key]);
      });
    }
  }

  // --- Observer + dirty tracking (cycle-breaker) ---------------------------------
  /** Subscribe to change notifications. Returns an unsubscribe function. */
  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Notify all subscribers that state changed. */
  emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  /** Mark unsaved changes and notify subscribers. */
  markDirty(): void {
    this.dirty = true;
    this.emit();
  }

  isDirty(): boolean {
    return this.dirty;
  }

  clearDirty(): void {
    this.dirty = false;
  }
}

/** The app-wide singleton store. */
export const store = new ProjectState();

/** Graph/trace counts across a project's graphs, for save-manifest entries. */
export function computeProjectManifestStats(graphs: Record<string, Graph>): {
  graphCount: number;
  traceCount: number;
} {
  return {
    graphCount: Object.keys(graphs).length,
    traceCount: Object.values(graphs).reduce((sum, g) => sum + (g.traces ? g.traces.length : 0), 0),
  };
}
