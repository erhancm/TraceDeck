// Chart / signal domain types. No runtime, no imports — leaf of the dependency graph.

/** A single (frequency, amplitude) sample in chart space. x = MHz, y = dBµV. */
export interface Point {
  x: number;
  y: number;
}

/** Raw trace data as stored on a trace: parallel frequency/amplitude arrays. */
export interface TraceData {
  id: string;
  freqs: ArrayLike<number>;
  amps: ArrayLike<number>;
}

/** Parallel frequency (MHz) / amplitude (dBµV) samples produced by an imported-file parser. */
export interface ParsedSamples {
  freqs: Float64Array;
  amps: Float64Array;
}

/**
 * A limit-line data point. Note the field name differs by source:
 * built-in standards use {f, v}; imported limit definitions use {x, y}.
 */
export interface LimitPoint {
  f: number;
  v: number;
}

/** An imported limit definition's polyline, as stored by the app ({x, y} points). */
export interface ImportedLimitPoint {
  x: number;
  y: number;
}

export interface ImportedLimitDef {
  label: string;
  color?: string;
  data: ImportedLimitPoint[];
  /** Fallback for printLimitChecked when no runtime checkbox state was recorded. */
  defaultChecked?: boolean;
  /** Line-style overrides for the chart dataset (default thickness 2, dashType 'dashed'). */
  thickness?: number;
  dashType?: string;
  /**
   * A local vertical shift applied to every point, in dB. Set by the limit editor in an
   * offline HTML export; when present the line's own polyline (not the built-in table)
   * is what margins and peaks are measured against.
   */
  offsetDb?: number;
}

/** A detected exceedance peak produced by calculatePeaksForTrace. */
export interface Peak {
  trace: string;
  freq: number;
  amp: number;
  limitVal: number;
  margin: number;
}

/** Computed axis extents with padding, from computeAutoRange. */
export interface AxisRange {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}
