// Project / Graph / Trace domain model. Leaf-ish types module — imports only other
// type modules. Mirrors the shape graph_viewer.html's ProjectState persists/shares.
//
// Hierarchy: Project -> Graph (tab) -> { traces[], markers[], zoom windows, doc }.

import type { AxisRange } from './chart';

/**
 * Sample lists: the live model holds Float64Array; number[] is what a saved JSON file or a
 * legacy fixture carries before normalizeGraphShape converts it.
 */
export type TraceSamples = Float64Array | number[];

export interface Trace {
  id: string;
  label: string;
  borderColor: string;
  hidden: boolean;
  /**
   * Raw sample arrays, canonical model form is Float64Array so cold-view handoff needs no
   * per-element conversion. May be null while offloaded by memory-saver mode.
   */
  freqs: TraceSamples | null;
  amps: TraceSamples | null;
  /** Set true while raw data is offloaded to the cache to save memory. */
  _dataUnloaded?: boolean;
}

export interface Marker {
  freq: number;
  amp: number;
  label?: string;
  /** Legacy trace id the marker was placed on, when the snapshot recorded it. */
  trace?: string;
}

/**
 * How a graph draws its traces on screen and in the printed report. Saved per view, so two
 * tabs of the same project can be read in different ways without changing the measurement
 * data or the limit/exceedance calculations.
 */
export type GraphViewModeKind = 'overlay' | 'focus' | 'envelope' | 'delta' | 'exceedance';

export interface GraphViewMode {
  mode: GraphViewModeKind;
  /** Focus mode: the trace that keeps full ink; the rest are ghosted. */
  focusTraceId: string | null;
  /** Delta mode: the trace amplitudes are measured against (first visible when absent). */
  referenceTraceId: string | null;
  /** Envelope mode: paint the area between the upper and lower edge. */
  envelopeFill: boolean;
  /** Envelope mode: alpha of the filled band, 0..1. */
  envelopeFillOpacity: number;
  /** Envelope mode: alpha of the upper and lower edge lines, 0..1. */
  envelopeEdgeOpacity: number;
  /** Envelope mode: width of the upper edge in px; the lower edge scales below it. */
  envelopeEdgeWidth: number;
  /** Envelope mode: draw the upper (worst-case) edge. */
  envelopeUpperEdge: boolean;
  /** Envelope mode: draw the lower edge. */
  envelopeLowerEdge: boolean;
}

/** A saved zoom window (a named x/y extent the user pinned). */
export interface ZoomWindow {
  name: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  /** Shown as a chart annotation box when true. */
  visible: boolean;
  /** Included in the auto-range/print calculations when true. */
  enabled: boolean;
}

/** The 11 built-in metadata field keys. */
export type BuiltinDocKey =
  | 'eut'
  | 'engineer'
  | 'notes'
  | 'equipmentId'
  | 'serialNumber'
  | 'operationCondition'
  | 'polarity'
  | 'operatingMode'
  | 'client'
  | 'operator'
  | 'customNotes';

/**
 * Per-graph metadata document: the built-in text fields plus a bag of custom
 * key/value fields. The index signature supports dynamic key access in the model;
 * callers reading a built-in field get a string.
 */
export interface DocFields {
  eut: string;
  engineer: string;
  notes: string;
  equipmentId: string;
  serialNumber: string;
  operationCondition: string;
  polarity: string;
  operatingMode: string;
  client: string;
  operator: string;
  customNotes: string;
  /** Custom key/value fields: { fieldLabel: value }. */
  customFields: Record<string, string>;
  [key: string]: string | Record<string, string>;
}

/**
 * The kind of emission test: radiated (antenna, field strength) or conducted (a port,
 * measured voltage). The category decides the printed unit and which measurements may
 * share a comparison; the roles a test measures live on the test and its views.
 */
export type EmissionCategory = 'radiated' | 'conducted';

/**
 * The mains conductor a conducted test measures. One per test: a CISPR 11 mains-port
 * measurement is made on Line, on Neutral or on Protective Earth, and each conductor is
 * its own test with its own QP/Average views.
 */
export type Conductor = 'L' | 'N' | 'PE';

/**
 * A measurement role a test/run can hold. Radiated views are the antenna's two
 * polarisations; conducted views are the detectors (QP, Average, Peak). Ambient is common
 * to both. `line`/`neutral` are the pre-conductor conducted roles: they survive only so a
 * saved project can be read and migrated, and no current test declares them.
 */
export type TestViewKind = 'horizontal' | 'vertical' | 'qp' | 'avg' | 'pk' | 'line' | 'neutral';

/** One of the view roles a test/run can hold. Ambient is a view, not a coverage cell. */
export type ViewKind = 'ambient' | TestViewKind;

/**
 * The short key a planned lane is declared with: H/V for an antenna's polarisations,
 * QP/AVG/PK for a conducted detector lane. `L`/`N` are legacy values from when the
 * conductor was the view, and only appear while a saved project is being migrated.
 */
export type TestPolarity = 'H' | 'V' | 'QP' | 'AVG' | 'PK' | 'L' | 'N';

/**
 * One physical unit under test. Model + serial identify it; `modeIds` is the ordered
 * membership list, kept so an EUT's modes survive a save without a separate relational
 * store.
 */
export interface EutRecord {
  id: string;
  name: string;
  model: string;
  serial: string;
  config: string;
  firmware: string;
  customer: string;
  notes: string;
  order: number;
  modeIds: string[];
}

/** A repeatable condition of an EUT — supply, load, cooking/idle, … */
export interface OperatingModeRecord {
  id: string;
  eutId: string;
  name: string;
  condition: string;
  notes: string;
  order: number;
}

/** A planned measurement definition. Runs are its history. */
export interface TestRecord {
  id: string;
  eutId: string;
  modeId: string;
  name: string;
  /** Radiated or conducted; decides the test's view roles and printed unit. */
  category: EmissionCategory;
  standard: string;
  rangeMin: number;
  rangeMax: number;
  antenna: string;
  distance: string;
  detector: string;
  /** The limit a test names when every view is judged against the same line. */
  limitKey: string;
  /** The lanes this test plans to measure (H/V, or QP/Average …). */
  expectedPols: TestPolarity[];
  /** Conducted only: the one mains conductor this test measures. */
  conductor?: Conductor;
  /**
   * A limit line per view. A QP lane and an Average lane have different limits, so the
   * test names one key per lane; a view without an entry falls back to `limitKey`.
   */
  limitKeys?: Partial<Record<TestViewKind, string>>;
  notes: string;
  order: number;
  runIds: string[];
  /** Per-view run the user last selected; absent = newest run containing that view. */
  selectedRunByView: Partial<Record<ViewKind, string>>;
}

/** One measurement session. H and V can be in this run or in separate runs. */
export interface RunRecord {
  id: string;
  testId: string;
  date: string;
  operator: string;
  notes: string;
  /** Shared by the two runs of a paired H/V session, when created together. */
  sessionId?: string;
  createdAt: string;
  views: Partial<Record<ViewKind, string>>;
}

export interface Graph {
  id: string;
  name: string;
  traces: Trace[];
  /** Per-graph limit definitions (keyed by limit key). Shape is caller-defined. */
  limits: Record<string, unknown>;
  markers: Marker[];
  zoomWindows: ZoomWindow[];
  doc: DocFields;
  /** Ordered list of metadata field keys shown in the Report Documentation panel. */
  metaFieldOrder: string[];
  /** Which built-in fields are visible (per-graph, even for shared fields). */
  metaFieldVisible: Record<string, boolean>;
  /** Saved axis extent, or null for auto. */
  axis: AxisRange | null;
  /**
   * This view's default axis extent: what "Reset Viewport" snaps to, what a
   * brand-new/empty view opens at, and the frame the printed report draws this view in.
   * Per-view because different tabs can hold different standards — a 30–1000 MHz
   * conducted sweep and a 1–18 GHz radiated one need different ranges in the same project.
   */
  defaultViewport: AxisRange;
  /** Runtime limit checkbox states: limitKey -> boolean. */
  limitCheckedStates: Record<string, boolean>;
  /** Snapshot of visible doc field keys for serialization. */
  visibleDocFields: Record<string, unknown>;
  /** Per-view display mode (trace styling / envelope / delta), saved with the view. */
  viewMode?: GraphViewMode;
  /** Organizer scope. Absent on an unorganized (legacy) view. */
  testId?: string;
  runId?: string;
  viewKind?: ViewKind;
  /**
   * The emission category this view belongs to. A view filed under a test inherits the
   * test's category; an unassigned imported view keeps its own, so a conducted import
   * still prints dBµV and lands in a Line/Neutral role before it is filed anywhere.
   */
  category?: EmissionCategory;
}

export interface Project {
  name: string;
  currentGraphId: string;
  graphs: Record<string, Graph>;
  /** Built-in field keys whose VALUE is shared across every graph. */
  sharedFieldKeys: string[];
  /** Shared field values, keyed by field key. */
  sharedDoc: Record<string, string>;
  /**
   * Project-wide default axis extent. Superseded by the per-view `Graph.defaultViewport`
   * — kept because projects saved before per-view viewports only carry this one, and
   * every view that lacks its own inherits it on load. Defaults to 30–1000 MHz / 0–80 dBµV.
   */
  defaultViewport: AxisRange;
  /**
   * Whether user-placed (manual) markers are drawn. When false they are hidden
   * everywhere — chart, saved image, and printed report — but still stored, so
   * toggling it back restores them. Defaults to true.
   */
  showManualMarkers: boolean;
  /**
   * Organizer layer (schema v2). Optional so a project saved before the Tests card
   * normalizes cleanly; `normalizeProjectShape` always materializes them.
   */
  schemaVersion?: number;
  euts?: Record<string, EutRecord>;
  modes?: Record<string, OperatingModeRecord>;
  tests?: Record<string, TestRecord>;
  runs?: Record<string, RunRecord>;
  currentTestId?: string | null;
}
