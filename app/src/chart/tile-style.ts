// A graph drawn the way TILE draws one.
//
// Why this exists: a .TIL stores one picture of itself — the graph window TILE had open when the
// file was saved — so eleven of a twelve-graph document have no picture at all. The window
// *record*, however, is per graph: TILE writes that graph's own Axes, Plotting and Legend tabs
// into it (see `readTileSetupBlock` in ../parsers/til.ts), which is enough to draw a figure with
// the ranges, the boxes and the axis titles that graph was actually made with. What the record
// does not carry is which data objects feed which series,
// so the curves come from the objects an import would bring — that is the caller's decision, and
// it is stated in the preview rather than hidden here.
//
// The look is read off TILE's own 1600×1200 export of the DO160D `[H]` graph, which is the
// ground truth for the palette, the dotted minor grid, the log X labelling ("30.00M … 6.00G"),
// the cream legend column and the bold Arial furniture around the plot.
//
// Everything that can be computed without a canvas is: `computeTileFigure` returns geometry and
// decimated pixel paths, `drawTileFigure` only strokes and fills them. That split is what makes
// the layout testable in Node.

/** A box in percent of the graph page — the four slots TILE's Graph Setup dialog shows. */
export interface TileBoxPercent {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** One sample. `x` is MHz and `y` is dBµV, the units every .TIL object is parsed into. */
export interface TilePoint {
  x: number;
  y: number;
}

/**
 * One legend entry and the curves it draws.
 *
 * `lines` is a list because TILE draws each object a series carries as its own curve — the
 * Emission mass in the reference export is many band traces over one legend entry.
 */
export interface TileSeriesInput {
  caption: string;
  lines: TilePoint[][];
  /**
   * Whether each line is one continuous polyline rather than a sampled sweep.
   *
   * True for a limit line: its points are the breakpoints of a staircase, so the columns between
   * two of them have to be filled with the line between them (`decimateTileSeries`). A sweep —
   * a few thousand samples of one band — leaves it false, so a jump between two samples stays a
   * break in the line instead of being drawn across the plot.
   */
  continuous?: boolean;
}

/** Everything the figure needs; only `width`, `height`, `caption` and `series` are required. */
export interface TileFigureSpec {
  /** Figure size in pixels. TILE's own export is 1600×1200 — the aspect this is designed on. */
  width: number;
  height: number;
  /** The graph's title, as the window record holds it. */
  caption: string;
  /** Titles tab line 1 — TILE prints it at the top left of the page. */
  subtitle?: string;
  series: TileSeriesInput[];
  /** Axes tab, in Hz. Derived from the curves when absent. */
  xMinHz?: number;
  xMaxHz?: number;
  yMin?: number;
  yMax?: number;
  /** Plotting tab: the plotting area, in percent of the page. Defaults to TILE's 60/10/18/70. */
  plotBox?: TileBoxPercent;
  /** Legend tab: the legend box, in percent. Defaults to TILE's 60/82/18/13. */
  legendBox?: TileBoxPercent;
  /** Legend tab → Background, as the RGB TILE paints it (`tileLegendBackground`). */
  legendBackground?: string;
  /** Axes tab: axis titles, e.g. "Frequency MHz" / "Amplitude (dBuV)". */
  xTitle?: string;
  yTitle?: string;
  /** The EUT block TILE floats at the top right, in percent of the page (50/4/45/13). */
  eutBox?: TileBoxPercent;
  /** The EUT block's lines, already rendered as "EUT - FAP V5.3". */
  eutLines?: string[];
  /**
   * Device pixels per figure pixel — 3 draws the same page at 4800×3600, for an export meant to
   * be printed rather than looked at. The geometry, the fonts and the stroke widths go up
   * together, so this is the figure *at* N× rather than a drawing laid out again at N×. Defaults
   * to 1, which is the size TILE itself exports.
   */
  pixelRatio?: number;
}

/** One gridline and its label. */
export interface TileTick {
  /** Pixel position along the axis. */
  pos: number;
  value: number;
  label: string;
  /** A decade (or a labelled step): drawn solid, and the only ones labelled on X. */
  major: boolean;
}

/** One legend entry's curve, decimated to pixel columns and ready to stroke. */
export interface TileSeriesPath {
  caption: string;
  color: string;
  dash: number[];
  width: number;
  /** Flat [x0, y0, x1, y1, …] pixel pairs — one subpath, broken wherever the data jumps. */
  path: number[];
  /** How many curves of this series were drawn (the Emission mass is many). */
  curveCount: number;
}

export interface TileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TileFigure {
  width: number;
  height: number;
  fontPx: number;
  caption: string;
  subtitle?: string;
  xTitle?: string;
  yTitle?: string;
  xMinHz: number;
  xMaxHz: number;
  yMin: number;
  yMax: number;
  logX: boolean;
  plot: TileRect;
  legend: TileRect;
  legendBackground?: string;
  eut?: TileRect;
  eutLines: string[];
  xTicks: TileTick[];
  yTicks: TileTick[];
  series: TileSeriesPath[];
  /** Legend entries in order, with the y of each swatch. */
  legendEntries: Array<{ caption: string; color: string; dash: number[]; y: number }>;
}

/** TILE's own defaults, from the Graph Setup dialog: plotting 60/10/18/70, legend 60/82/18/13. */
export const TILE_DEFAULT_PLOT_BOX: TileBoxPercent = { height: 60, left: 10, top: 18, width: 70 };
export const TILE_DEFAULT_LEGEND_BOX: TileBoxPercent = { height: 60, left: 82, top: 18, width: 13 };
export const TILE_DEFAULT_EUT_BOX: TileBoxPercent = { height: 13, left: 50, top: 4, width: 45 };

/** The page TILE's own export is drawn on; every size below is scaled from this width. */
const TILE_REFERENCE_WIDTH = 1600;
const TILE_BASE_FONT = 13.5;

/** Legend Background enum → the RGB it paints. The two pinned by the controlled diff. */
export const TILE_LEGEND_COLOURS: Record<number, string> = {
  19: '#FFFBF0', // Off White — the cream of the reference export
  9: '#F4F7FC', // Lt Blue
};

/** The legend background for an enum the record stores; undefined when it is not one pinned yet. */
export function tileLegendBackground(enumValue: number | undefined): string | undefined {
  if (enumValue === undefined || enumValue === null) return undefined;
  return TILE_LEGEND_COLOURS[enumValue];
}

/** Plot furniture. Sampled from the reference export: grey grid, black text, white page. */
const TILE_COLOURS = {
  page: '#FFFFFF',
  frame: '#8A8A8A',
  gridMinor: '#B0B0B0',
  gridMajor: '#909090',
  text: '#000000',
  limit: '#FF0000',
  limitMinus: '#FF00FF',
  trace: '#000080',
  suspects: '#0000FF',
  resultPk: '#000000',
};

/**
 * TILE's legend colours, read off its own two renders of these documents.
 *
 * From the DO160D export: `Limit` red solid, `Limit -2dB` magenta dashed, `Emission` dark blue.
 * From the stored render of the CISPR 14 graph: `Suspects` blue, `Result QP` red, `Result PK`
 * black. The `-NdB` variants are the same limit line dropped by N dB — which is how TILE derives
 * them — so a drop is matched before its parent caption.
 */
const TILE_CAPTION_STYLES: Array<{ match: RegExp; color: string; dash: number[] }> = [
  { match: /limit.*-\s*\d+(?:\.\d+)?\s*db/i, color: TILE_COLOURS.limitMinus, dash: [6, 4] },
  { match: /limit/i, color: TILE_COLOURS.limit, dash: [] },
  { match: /suspects?/i, color: TILE_COLOURS.suspects, dash: [] },
  { match: /result\s*(qp|quasi)/i, color: TILE_COLOURS.limit, dash: [] },
  { match: /result\s*(pk|peak)/i, color: TILE_COLOURS.resultPk, dash: [] },
  { match: /emission/i, color: TILE_COLOURS.trace, dash: [] },
];

/**
 * How one legend caption is drawn: TILE's own colour for the captions it writes, and TILE's
 * data colour (the dark blue of the whole `Emission` mass) for anything else the record holds.
 */
export function tileSeriesStyle(caption: string): { color: string; dash: number[]; width: number } {
  const text = String(caption || '');
  for (const entry of TILE_CAPTION_STYLES) {
    if (entry.match.test(text)) return { color: entry.color, dash: entry.dash, width: 1 };
  }
  return { color: TILE_COLOURS.trace, dash: [], width: 1 };
}

/** The dB a `Limit -2dB`-style caption drops its limit line by, or null. */
export function tileSeriesDropDb(caption: string): number | null {
  const m = /-\s*(\d+(?:\.\d+)?)\s*db/i.exec(String(caption || ''));
  return m ? Number(m[1]) : null;
}

/**
 * A Y value as TILE prints it: one decimal, and the origin as a bare `0`.
 *
 * Both of TILE's own stored renders label their Y axis this way — `70.0, 65.0, … 5.0, 0` on the
 * CISPR 14 graph and `80.0, 75.0, … 5.0, 0` on the DO160G one — so the amplitude labels read like
 * TILE's rather than like a chart library's.
 */
export function tileAmpLabel(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (value === 0) return '0';
  return value.toFixed(1);
}

/**
 * An axis endpoint as TILE prints it: two decimals and one SI suffix (`30.00M`, `1.00G`).
 *
 * Two decimals and a suffix that changes with magnitude is exactly what the reference export
 * shows at its axis ends, so the preview's labels read like TILE's rather than like a chart
 * library's.
 */
export function tileAxisLabel(hz: number): string {
  if (!Number.isFinite(hz)) return '';
  const abs = Math.abs(hz);
  if (abs >= 1e9) return (hz / 1e9).toFixed(2) + 'G';
  if (abs >= 1e6) return (hz / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return (hz / 1e3).toFixed(2) + 'k';
  return hz.toFixed(2);
}

/**
 * A log axis is TILE's choice for a spectrum sweep.
 *
 * TILE's own renders of these documents are log on every base graph — 30 MHz–6 GHz in the
 * DO160D export, 30 MHz–1 GHz in the CISPR 14 one, both labelled `30.00M`, `100.00M`, `1.00G` —
 * so anything spanning more than an octave is drawn log here too. A narrow notch window
 * (90–160 MHz, 1.5–1.7 GHz) stays linear, which is what such a window looks like either way.
 * The record's own axis-mode enum is not pinned yet; this is the mode every sample uses.
 */
export function tileUsesLogX(xMinHz: number, xMaxHz: number): boolean {
  return xMinHz > 0 && xMaxHz > 0 && xMaxHz / xMinHz >= 2;
}

/**
 * The X grid: every decade inside the range (solid, labelled) plus 2…9 of each decade (dotted).
 *
 * TILE labels the two ends of the axis as well as its decades — `30.00M`, `100.00M`, `1.00G`,
 * `6.00G` across the reference graph — so the ends are ticks here too, majors even when they are
 * not round numbers.
 */
export function tileLogTicks(xMinHz: number, xMaxHz: number, toPos: (hz: number) => number): TileTick[] {
  const ticks: TileTick[] = [];
  if (!(xMinHz > 0) || !(xMaxHz > xMinHz)) return ticks;
  const first = Math.floor(Math.log10(xMinHz));
  const last = Math.ceil(Math.log10(xMaxHz));
  // A pathological range (a corrupted axis, or a span of hundreds of decades) draws a grid
  // rather than a graph, so the decades are bounded like every other list here.
  if (!(last - first <= 24)) return ticks;
  for (let decade = first; decade <= last; decade++) {
    const base = Math.pow(10, decade);
    for (let mult = 1; mult <= 9; mult++) {
      const value = base * mult;
      if (value < xMinHz * 1.0000001 || value > xMaxHz * 0.9999999) continue;
      const major = mult === 1;
      ticks.push({ pos: toPos(value), value, label: major ? tileAxisLabel(value) : '', major });
    }
  }
  // The two ends of the axis carry their printed value whatever the decades do.
  for (const value of [xMinHz, xMaxHz]) {
    const pos = toPos(value);
    const existing = ticks.find((t) => Math.abs(t.pos - pos) < 0.5);
    if (existing) existing.label = tileAxisLabel(value);
    else ticks.push({ pos, value, label: tileAxisLabel(value), major: true });
  }
  return ticks.sort((a, b) => a.pos - b.pos);
}

/**
 * The tick step TILE would pick for an axis: a round number near `range / target`, scaled to the
 * range's own decade.
 *
 * The decade scaling is the whole point: an axis in Hz runs to 1e6…1e10, and a fixed candidate
 * list (1, 2, 5, 10 …) would answer "100" for a 70 MHz span — which is one tick every 100 Hz, a
 * million of them. Candidates are `{1, 2, 5} × decade` (and the next decade), the nearest to the
 * target, so `0 … 80` still lands on 5, exactly as TILE labels that axis.
 */
export function tileNiceStep(range: number, target = 16): number {
  const rough = Math.abs(range) / target;
  if (!(rough > 0) || !Number.isFinite(rough)) return 1;
  const decade = Math.pow(10, Math.floor(Math.log10(rough)));
  const candidates = [1, 2, 5, 10].map((c) => c * decade);
  let best = candidates[0];
  let bestGap = Infinity;
  for (const c of candidates) {
    const gap = Math.abs(c - rough);
    if (gap < bestGap) { bestGap = gap; best = c; }
  }
  return best;
}

/**
 * A series decimated to the pixel columns it will occupy, keeping each column's minimum and
 * maximum.
 *
 * A sweep is far denser than the figure: 56 traces of 50 000 points each is 2.8 million samples
 * for ~1100 columns of plot. Keeping the extremes per column is what a spectrum plot is read
 * for — the peak in the column — and it is the same reduction the app's own chart uses.
 *
 * `joined` is for a series whose lines are few breakpoints rather than a sampled sweep — a limit
 * line, whose staircase is two points for a band edge and 700 empty columns to the next one. Such
 * a line is drawn as its **segments**: every column between two consecutive points gets the
 * height the straight line has there, which is what puts the horizontal runs of a limit on the
 * figure. Decimating it sample by sample — what this did before — kept only the columns its
 * breakpoints happened to land in, so a limit arrived as a handful of dots and the vertical jump
 * at a band edge: the line itself was missing. A sweep cannot be joined that way, because a jump
 * between two of its samples is two bands in one trace, not a line to draw across the plot.
 *
 * `toColumn` returns the column for a frequency, **unclamped** — a point beyond the axis end has
 * to keep how far beyond it is, so the segment crossing the frame is clipped at the edge instead
 * of piling up on it — and NaN when there is no column for it at all.
 *
 * Returns runs of flat `[column, min, column, max, …]` pairs. A run is a stretch of consecutive
 * columns, so it breaks where the line has nothing to draw: off the axis, at a non-finite sample,
 * or — for a sweep — across a jump no line covers.
 */
export function decimateTileSeries(
  points: TilePoint[],
  toColumn: (xMHz: number) => number,
  columns: number,
  joined = false,
): number[][] {
  if (!points || points.length === 0 || columns < 1) return [];
  const min = new Float64Array(columns);
  const max = new Float64Array(columns);
  const seen = new Uint8Array(columns);
  const mark = (col: number, y: number): void => {
    if (!seen[col]) {
      seen[col] = 1;
      min[col] = y;
      max[col] = y;
      return;
    }
    if (y < min[col]) min[col] = y;
    if (y > max[col]) max[col] = y;
  };
  // The straight line between two samples, column by column: the columns it crosses get the
  // segment's height at each of their ends, so a flat run of a limit is a flat line and a slope
  // is a slope. Clipped to the plot, which is why a column the line only enters part-way takes
  // the height it has at the frame.
  const join = (fromCol: number, fromY: number, toCol: number, toY: number): void => {
    const first = Math.max(0, Math.ceil(Math.min(fromCol, toCol)));
    const last = Math.min(columns - 1, Math.floor(Math.max(fromCol, toCol)));
    const span = toCol - fromCol;
    for (let col = first; col <= last; col++) {
      let a = Math.min(fromY, toY);
      let b = Math.max(fromY, toY);
      if (span !== 0) {
        const t0 = Math.max(0, Math.min(1, (col - fromCol) / span));
        const t1 = Math.max(0, Math.min(1, (col + 1 - fromCol) / span));
        const at0 = fromY + (toY - fromY) * t0;
        const at1 = fromY + (toY - fromY) * t1;
        a = Math.min(at0, at1);
        b = Math.max(at0, at1);
      }
      mark(col, a);
      mark(col, b);
    }
  };
  let previous: number | null = null;
  let previousY = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { previous = null; continue; }
    const raw = toColumn(p.x);
    if (!Number.isFinite(raw)) { previous = null; continue; }
    const col = Math.floor(raw);
    if (col >= 0 && col < columns) mark(col, p.y);
    // A joined line is drawn between its samples whatever the distance; a sweep is only ever
    // its sampled columns, because that distance is where one sweep ends and the next begins.
    if (joined && previous !== null) join(previous, previousY, col, p.y);
    previous = col;
    previousY = p.y;
  }
  // One column becomes one vertical segment (min then max); consecutive columns are joined, so
  // the polyline stays a single stroke and a gap in the line breaks it.
  const runs: number[][] = [];
  let run: number[] = [];
  let lastCol = -2;
  for (let col = 0; col < columns; col++) {
    if (!seen[col]) {
      if (run.length >= 4) runs.push(run);
      run = [];
      lastCol = -2;
      continue;
    }
    if (col !== lastCol + 1 && run.length > 0) {
      runs.push(run);
      run = [];
    }
    run.push(col, min[col], col, max[col]);
    lastCol = col;
  }
  if (run.length >= 4) runs.push(run);
  return runs;
}

/**
 * The X range a set of curves implies, for a record that carries no axes of its own.
 *
 * The curves' own span, exactly as they start and stop — not snapped out to decade edges: TILE
 * draws a 30 MHz–1 GHz sweep from 30.00M, as its own render of the CISPR 14 file shows, so an
 * axis that opened at 10 MHz would be this code's invention rather than the data's range. (The
 * record's own axes win whenever it has them, which every fixture in `data/` now does.)
 */
function deriveRange(series: TileSeriesInput[]): { xMinHz: number; xMaxHz: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const s of series) {
    for (const line of s.lines || []) {
      for (const p of line) {
        if (!p || !Number.isFinite(p.x) || p.x <= 0) continue;
        if (p.x < min) min = p.x;
        if (p.x > max) max = p.x;
      }
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > 0)) return { xMinHz: 30e6, xMaxHz: 1e9 };
  if (min === max) { min = min / 2; max = max * 2; }
  return { xMinHz: min * 1e6, xMaxHz: max * 1e6 };
}

/**
 * The Y top a set of curves implies: the round interval TILE would end the axis on.
 *
 * Taken from a high percentile rather than the outright maximum, because the series drawn are
 * *every* object an import would bring and a .TIL holds objects that are not amplitudes at all:
 * the CISPR 14 sample carries `raw_pos_TT`, a turntable-position trace whose last value is 346
 * where every sweep in the file peaks near 50. Scaling to that one point drew the entire test as
 * a flat line along the bottom. The percentile ignores the tail (one point in 21 000), which is
 * exactly the tail a graph's own Y maximum — the value the record carries when it has one — would
 * have been chosen without either.
 */
function deriveYMax(series: TileSeriesInput[]): number {
  let total = 0;
  for (const s of series) for (const line of s.lines || []) total += line.length;
  const stride = Math.max(1, Math.floor(total / 20000));
  const sample: number[] = [];
  let max = -Infinity;
  let seen = 0;
  for (const s of series) {
    for (const line of s.lines || []) {
      for (let i = 0; i < line.length; i++) {
        const point = line[i];
        const y = point ? point.y : NaN;
        if (!Number.isFinite(y)) continue;
        if (y > max) max = y;
        if (seen++ % stride === 0) sample.push(y);
      }
    }
  }
  if (!Number.isFinite(max) || max <= 0) return 80;
  let top = max;
  if (sample.length > 200) {
    sample.sort((a, b) => a - b);
    const picked = sample[Math.min(sample.length - 1, Math.floor(sample.length * 0.999))];
    if (picked > 0) top = picked;
  }
  const step = tileNiceStep(Math.max(top, 10), 8);
  return Math.ceil((top * 1.02) / step) * step;
}

function boxToRect(box: TileBoxPercent, width: number, height: number): TileRect {
  return {
    x: (box.left / 100) * width,
    y: (box.top / 100) * height,
    width: (box.width / 100) * width,
    height: (box.height / 100) * height,
  };
}

/**
 * The whole figure, laid out and decimated — everything except the pixels.
 *
 * Pure: no canvas, no DOM, and no dependence on the current time or the host environment, so the
 * geometry (which column a decade lands on, where the legend box sits, what the axis ends are
 * labelled) can be asserted in a test.
 */
export function computeTileFigure(spec: TileFigureSpec): TileFigure {
  const width = Math.max(160, Math.round(spec.width));
  const height = Math.max(120, Math.round(spec.height));
  const fontPx = Math.max(7, Math.round((width / TILE_REFERENCE_WIDTH) * TILE_BASE_FONT * 10) / 10);
  const series = (spec.series || []).filter((s) => s && s.lines && s.lines.length > 0);

  const derived = deriveRange(series);
  const xMinHz = spec.xMinHz && spec.xMinHz > 0 ? spec.xMinHz : derived.xMinHz;
  const xMaxHz = spec.xMaxHz && spec.xMaxHz > xMinHz
    ? spec.xMaxHz
    : (derived.xMaxHz > xMinHz ? derived.xMaxHz : xMinHz * 2);
  const logX = tileUsesLogX(xMinHz, xMaxHz);
  const yMin = Number.isFinite(spec.yMin as number) ? (spec.yMin as number) : 0;
  const yMax = Number.isFinite(spec.yMax as number) && (spec.yMax as number) > yMin
    ? (spec.yMax as number)
    : deriveYMax(series);

  const plot = boxToRect(spec.plotBox || TILE_DEFAULT_PLOT_BOX, width, height);
  const legend = boxToRect(spec.legendBox || TILE_DEFAULT_LEGEND_BOX, width, height);

  const toX = (hz: number): number => {
    if (logX) {
      const lo = Math.log10(xMinHz);
      const hi = Math.log10(xMaxHz);
      return plot.x + ((Math.log10(Math.max(hz, xMinHz)) - lo) / (hi - lo)) * plot.width;
    }
    return plot.x + ((hz - xMinHz) / (xMaxHz - xMinHz)) * plot.width;
  };
  const toY = (value: number): number =>
    plot.y + plot.height - ((value - yMin) / (yMax - yMin)) * plot.height;

  const columns = Math.max(2, Math.round(plot.width));
  // Unclamped, and NaN for a frequency the axis cannot place: the decimator clips a segment at
  // the frame itself, but a sample outside the axis is no column at all. One exception — a
  // sample on the axis' own right end is in the plot, so it lands on the last column rather
  // than one past it.
  const toColumn = (xMHz: number): number => {
    const hz = xMHz * 1e6;
    if (!Number.isFinite(hz) || hz <= 0) return NaN;
    const col = logX
      ? ((Math.log10(hz) - Math.log10(xMinHz)) / (Math.log10(xMaxHz) - Math.log10(xMinHz))) * columns
      : ((hz - xMinHz) / (xMaxHz - xMinHz)) * columns;
    return hz <= xMaxHz ? Math.min(col, columns - 1) : col;
  };

  // The decimator works in columns; the figure is stroked in pixels, so the two conversions
  // happen either side of it — one decimation per curve, never two.
  const paths: TileSeriesPath[] = series.map((s) => {
    const style = tileSeriesStyle(s.caption);
    const pixelPath: number[] = [];
    let drawn = 0;
    for (const line of s.lines) {
      const runs = decimateTileSeries(line, toColumn, columns, s.continuous === true);
      if (runs.length === 0) continue;
      for (const run of runs) {
        for (let i = 0; i < run.length; i += 2) {
          pixelPath.push(plot.x + run[i], toY(run[i + 1]));
        }
        pixelPath.push(NaN, NaN); // pen up between runs of one curve
      }
      drawn++;
    }
    return { caption: s.caption, ...style, path: pixelPath, curveCount: drawn };
  });

  const xTicks = logX
    ? tileLogTicks(xMinHz, xMaxHz, toX)
    : (() => {
      const step = tileNiceStep(xMaxHz - xMinHz, 8);
      const ticks: TileTick[] = [];
      // A step that would still put thousands of lines on the axis is a step this code got
      // wrong; an empty grid is better than a grey slab.
      if (!(step > 0) || (xMaxHz - xMinHz) / step > 400) return ticks;
      for (let v = Math.ceil(xMinHz / step) * step; v <= xMaxHz; v += step) {
        ticks.push({ pos: toX(v), value: v, label: tileAxisLabel(v), major: true });
      }
      return ticks;
    })();

  // Target 16 is what keeps TILE's own Y labelling: a 0…80 axis steps by 5, as its export shows.
  const yStep = tileNiceStep(yMax - yMin, 16);
  const yTicks: TileTick[] = [];
  for (let v = yMin; v <= yMax + 1e-9; v += yStep) {
    yTicks.push({ pos: toY(v), value: v, label: tileAmpLabel(v), major: true });
  }

  // Legend swatches are spread down the legend box the way TILE spreads them: first entry at
  // the top, last at the bottom, the rest evenly between.
  const entries = paths.map((p) => ({ caption: p.caption, color: p.color, dash: p.dash, y: 0 }));
  const count = entries.length;
  const inset = legend.height * 0.18;
  for (let i = 0; i < count; i++) {
    entries[i].y = count === 1
      ? legend.y + legend.height / 2
      : legend.y + inset + ((legend.height - 2 * inset) * i) / (count - 1);
  }

  const eutLines = (spec.eutLines || []).filter((l) => typeof l === 'string' && l.length > 0);
  return {
    width,
    height,
    fontPx,
    caption: spec.caption,
    subtitle: spec.subtitle,
    xTitle: spec.xTitle,
    yTitle: spec.yTitle,
    xMinHz,
    xMaxHz,
    yMin,
    yMax,
    logX,
    plot,
    legend,
    legendBackground: spec.legendBackground,
    eut: eutLines.length > 0 ? boxToRect(spec.eutBox || TILE_DEFAULT_EUT_BOX, width, height) : undefined,
    eutLines,
    xTicks,
    yTicks,
    series: paths,
    legendEntries: entries,
  };
}

/** Arial, the face TILE's own Graph Setup dialog shows for every element. */
function tileFont(figure: TileFigure, weight: string, scale = 1): string {
  return weight + ' ' + (figure.fontPx * scale).toFixed(1) + 'px Arial, Helvetica, sans-serif';
}

/**
 * Paints a figure computed by {@link computeTileFigure}.
 *
 * Takes the context rather than a canvas so it can be driven by anything with a 2D context, and
 * so the layout stays separable from the pixels.
 */
export function drawTileFigure(ctx: CanvasRenderingContext2D, figure: TileFigure): void {
  const { plot, legend, fontPx } = figure;
  ctx.save();
  ctx.fillStyle = TILE_COLOURS.page;
  ctx.fillRect(0, 0, figure.width, figure.height);
  ctx.textBaseline = 'middle';

  // --- Axis titles and the title block, TILE's furniture around the plot.
  if (figure.xTitle) {
    ctx.fillStyle = TILE_COLOURS.text;
    ctx.font = tileFont(figure, 'bold', 1.1);
    ctx.textAlign = 'center';
    ctx.fillText(figure.xTitle, plot.x + plot.width / 2, plot.y + plot.height + fontPx * 3.1);
  }
  if (figure.yTitle) {
    ctx.fillStyle = TILE_COLOURS.text;
    ctx.font = tileFont(figure, 'bold', 1.1);
    ctx.textAlign = 'center';
    ctx.save();
    ctx.translate(plot.x - fontPx * 4.2, plot.y + plot.height / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(figure.yTitle, 0, 0);
    ctx.restore();
  }
  ctx.fillStyle = TILE_COLOURS.text;
  ctx.font = tileFont(figure, 'bold', 1.1);
  ctx.textAlign = 'left';
  ctx.fillText(figure.caption || '', plot.x - fontPx * 4.4, plot.y - fontPx * 1.9);
  if (figure.subtitle) {
    ctx.font = tileFont(figure, 'bold', 1.05);
    ctx.fillText(figure.subtitle, plot.x - fontPx * 4.4, plot.y - fontPx * 11);
  }

  // --- The plotting area, its border and its grid.
  ctx.fillStyle = TILE_COLOURS.page;
  ctx.fillRect(plot.x, plot.y, plot.width, plot.height);
  ctx.strokeStyle = TILE_COLOURS.gridMinor;
  ctx.lineWidth = 1;
  ctx.setLineDash([1, 3]);
  for (const tick of figure.xTicks) {
    if (tick.major) continue;
    const x = Math.round(tick.pos) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.height);
    ctx.stroke();
  }
  for (const tick of figure.yTicks) {
    const y = Math.round(tick.pos) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.width, y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.strokeStyle = TILE_COLOURS.gridMajor;
  for (const tick of figure.xTicks) {
    if (!tick.major) continue;
    const x = Math.round(tick.pos) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.height);
    ctx.stroke();
  }
  ctx.strokeStyle = TILE_COLOURS.frame;
  ctx.strokeRect(Math.round(plot.x) + 0.5, Math.round(plot.y) + 0.5, Math.round(plot.width), Math.round(plot.height));

  // --- Tick labels: X below the plot, Y to its left.
  ctx.fillStyle = TILE_COLOURS.text;
  ctx.font = tileFont(figure, 'normal');
  ctx.textAlign = 'center';
  for (const tick of figure.xTicks) {
    if (!tick.label) continue;
    ctx.fillText(tick.label, tick.pos, plot.y + plot.height + fontPx * 0.9);
  }
  ctx.textAlign = 'right';
  for (const tick of figure.yTicks) {
    ctx.fillText(tick.label, plot.x - fontPx * 0.5, tick.pos);
  }

  // --- The curves, clipped to the plot: a limit line may be defined beyond the axis.
  // Half a pixel of offset, because TILE's lines are one crisp pixel: a flat limit segment on an
  // integer y would otherwise be smeared over two rows at half intensity.
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  ctx.translate(0.5, 0.5);
  for (const s of figure.series) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width;
    ctx.setLineDash(s.dash);
    ctx.beginPath();
    let penDown = false;
    for (let i = 0; i < s.path.length; i += 2) {
      const x = s.path[i];
      const y = s.path[i + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) { penDown = false; continue; }
      if (!penDown) { ctx.moveTo(x, y); penDown = true; } else { ctx.lineTo(x, y); }
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // --- The legend column, painted over the plot exactly where the record puts it.
  ctx.fillStyle = figure.legendBackground || '#FFFBF0';
  ctx.fillRect(legend.x, legend.y, legend.width, legend.height);
  ctx.strokeStyle = TILE_COLOURS.frame;
  ctx.lineWidth = 1;
  ctx.strokeRect(Math.round(legend.x) + 0.5, Math.round(legend.y) + 0.5, Math.round(legend.width), Math.round(legend.height));
  for (const entry of figure.legendEntries) {
    const swatchStart = legend.x + legend.width * 0.12;
    const swatchEnd = legend.x + legend.width * 0.42;
    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 1.4;
    ctx.setLineDash(entry.dash);
    ctx.beginPath();
    ctx.moveTo(swatchStart, entry.y);
    ctx.lineTo(swatchEnd, entry.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = TILE_COLOURS.text;
    ctx.font = tileFont(figure, 'bold', 1.05);
    ctx.textAlign = 'left';
    ctx.fillText(entry.caption, legend.x + legend.width * 0.5, entry.y);
  }

  // --- The EUT block TILE floats at the top right, when the file carries one.
  if (figure.eut && figure.eutLines.length > 0) {
    const box = figure.eut;
    ctx.fillStyle = figure.legendBackground || '#FFFBF0';
    ctx.fillRect(box.x, box.y, box.width, box.height);
    ctx.strokeStyle = TILE_COLOURS.text;
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(box.x) + 0.5, Math.round(box.y) + 0.5, Math.round(box.width), Math.round(box.height));
    ctx.fillStyle = TILE_COLOURS.text;
    ctx.font = tileFont(figure, 'bold', 1.05);
    ctx.textAlign = 'left';
    const lineHeight = box.height / (figure.eutLines.length + 0.6);
    figure.eutLines.forEach((line, i) => {
      ctx.fillText(line, box.x + fontPx * 0.8, box.y + lineHeight * (i + 0.8));
    });
  }
  ctx.restore();
}

/**
 * Draws a spec onto a canvas at its own pixel size, times `spec.pixelRatio`.
 *
 * The canvas keeps its resolution and the caller sizes it in CSS, so the figure stays sharp when
 * the dialog gives it more room than the dialog's own 1000 px. A `pixelRatio` above 1 instead
 * gives the *file* more resolution: the same figure drawn with everything scaled together, so an
 * export is this preview enlarged rather than a second, differently-laid-out drawing. The layout
 * in the returned figure stays in figure pixels — callers fit it to the box on screen in those
 * units whatever the ratio.
 */
export function renderTileFigure(canvas: HTMLCanvasElement, spec: TileFigureSpec): TileFigure {
  const figure = computeTileFigure(spec);
  const ratio = Number.isFinite(spec.pixelRatio) && (spec.pixelRatio as number) > 0
    ? (spec.pixelRatio as number)
    : 1;
  canvas.width = Math.round(figure.width * ratio);
  canvas.height = Math.round(figure.height * ratio);
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Scaling the context takes the geometry, the fonts and the stroke widths up together — and
    // because the pixel-snapped gridlines were snapped in figure pixels, a whole-number ratio
    // leaves them just as crisp at N× as they are on screen.
    if (ratio !== 1) ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawTileFigure(ctx, figure);
  }
  return figure;
}
