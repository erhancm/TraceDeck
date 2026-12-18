// Pass/fail evaluation of a graph against its limit lines. Pure model helpers:
// no DOM, no store singleton, no UI imports. Extracted from organizer.ts so the
// status rules (which line counts, how the line is interpolated) can be read and
// tested on their own.

import type { Graph } from '../types/project';

export type StatusKind = 'pass' | 'fail' | 'pending' | 'notRun' | 'notPlanned';

export interface StatusInfo {
  status: StatusKind;
  /** Pass: worst headroom (positive). Fail: worst exceedance (positive). */
  marginDb: number | null;
  traceCount: number;
}

export const NOT_RUN: StatusInfo = { status: 'notRun', marginDb: null, traceCount: 0 };

interface LimitPoint { x: number; y: number }

/**
 * A limit line flattened for the status scan. `xs`/`ys` are the breakpoints, `lx` their
 * log10 — precomputed once per call because the interpolation reads the same breakpoint
 * for every trace point it is compared against (measured: the three Math.log10 calls per
 * comparison were most of a 575 ms scan over 61 traces / 1.2 M samples).
 */
interface PreparedLimit {
  xs: Float64Array;
  ys: Float64Array;
  lx: Float64Array;
}

function pointsOf(def: { data?: unknown[] } | undefined): LimitPoint[] {
  if (!def || !Array.isArray(def.data) || def.data.length === 0) return [];
  const pts: LimitPoint[] = [];
  def.data.forEach((raw) => {
    const p = raw as { x?: unknown; y?: unknown };
    const x = Number(p && p.x);
    const y = Number(p && p.y);
    if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y });
  });
  pts.sort((a, b) => a.x - b.x);
  return pts;
}

function looksLikeLimit(key: string, label: string): boolean {
  const text = (key + ' ' + label).toLowerCase();
  if (/margin|correction|calibration|cal_|max[_-]?hold|trace/.test(text)) return false;
  return key.toLowerCase().startsWith('limit') || label.toLowerCase().startsWith('limit');
}

/**
 * Which limit lines a status should be judged against.
 *
 * A test names its limit (`limitKey`), which wins even if its checkbox is off: the test
 * definition is the authority. Without one, a single checked line is the user's choice;
 * with several checked lines the obvious limit-labelled ones are used, and if none of
 * them looks like a limit (e.g. an imported correction/margin set) the status is pending
 * rather than a false failure.
 */
function checkedLimitLines(graph: Graph, limitKey?: string): LimitPoint[][] {
  const defs = graph.limits || {};
  const states = graph.limitCheckedStates || {};
  const lines: LimitPoint[][] = [];
  if (limitKey) {
    const pts = pointsOf(defs[limitKey] as { data?: unknown[] } | undefined);
    // The test names its limit, but a view filed from a file carries its own limit lines:
    // when the named key is absent from this view, judge it on what the view actually has.
    if (pts.length) return [pts];
  }
  const checkedKeys = Object.keys(defs).filter((key) => {
    const def = defs[key] as { defaultChecked?: boolean } | undefined;
    if (!def) return false;
    return Object.prototype.hasOwnProperty.call(states, key)
      ? states[key] === true
      : def.defaultChecked === true;
  });
  // Without a test limit, an import's auto-checked correction/margin lines are not a
  // verdict. Only lines that name themselves as limits count.
  const chosen = checkedKeys.filter((key) => looksLikeLimit(key, String((defs[key] as { label?: string }).label || '')));
  chosen.forEach((key) => {
    const pts = pointsOf(defs[key] as { data?: unknown[] } | undefined);
    if (pts.length) lines.push(pts);
  });
  return lines;
}

function prepareLimit(points: LimitPoint[]): PreparedLimit {
  const n = points.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const lx = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = points[i].x;
    ys[i] = points[i].y;
    lx[i] = Math.log10(points[i].x);
  }
  return { xs, ys, lx };
}

/**
 * The limit at `f` from a prepared line, with `logF` already computed by the caller.
 *
 * The breakpoint is located with a cursor that normally only walks forward: traces are
 * stored in ascending frequency order, so the segment a point falls in rarely moves
 * back. A point before the cursor, or an unsorted trace, falls back to the binary
 * search the old per-point helper used for every comparison. The value is evaluated the
 * way the line is drawn: log-linear between breakpoints, with the near-identical x pair a
 * staircase step uses resolving to the stricter end. If status used the last breakpoint
 * instead, the CISPR 11 mains-port slope (66 dBµV at 150 kHz falling to 56 at 500 kHz)
 * would be judged at 66 across the whole segment — a pass where the drawn line is already
 * below the trace.
 */
function limitAtPrepared(line: PreparedLimit, f: number, logF: number, cursor: { seg: number }): number | null {
  const xs = line.xs;
  const n = xs.length;
  if (f < xs[0] || f > xs[n - 1]) return null;
  let found = -1;
  const seg = cursor.seg;
  if (seg >= 0 && seg < n && xs[seg] <= f) {
    found = seg;
    while (found + 1 < n && xs[found + 1] <= f) found++;
  } else {
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= f) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }
  cursor.seg = found;
  if (found >= n - 1) return line.ys[found];
  // A staircase step is encoded as two breakpoints a hair apart; inside that hair the
  // line is vertical, and the stricter end is the value to judge.
  if (xs[found + 1] - xs[found] < 1e-5) return Math.max(line.ys[found], line.ys[found + 1]);
  return line.ys[found]
    + ((line.ys[found + 1] - line.ys[found]) * (logF - line.lx[found])) / (line.lx[found + 1] - line.lx[found]);
}

export function evaluateGraphStatus(graph: Graph | null | undefined, limitKey?: string): StatusInfo {
  if (!graph) return NOT_RUN;
  const traces = (graph.traces || []).filter((t) => !t.hidden);
  const withData = traces.filter((t) => !!t.freqs && t.freqs.length > 0 && !!t.amps);
  if (withData.length === 0) return NOT_RUN;
  const limits = checkedLimitLines(graph, limitKey);
  if (limits.length === 0) {
    return { status: 'pending', marginDb: null, traceCount: withData.length };
  }

  const prepared = limits.map(prepareLimit);
  const cursors = prepared.map(() => ({ seg: 0 }));

  let worst = Infinity;
  let compared = 0;
  for (let t = 0; t < withData.length; t++) {
    const freqs = withData[t].freqs || [];
    const amps = withData[t].amps || [];
    const count = Math.min(freqs.length, amps.length);
    for (let c = 0; c < cursors.length; c++) cursors[c].seg = 0;
    for (let i = 0; i < count; i++) {
      const f = freqs[i];
      const amp = amps[i];
      if (!Number.isFinite(f) || !Number.isFinite(amp)) continue;
      const logF = Math.log10(f);
      for (let l = 0; l < prepared.length; l++) {
        const limit = limitAtPrepared(prepared[l], f, logF, cursors[l]);
        if (limit === null) continue;
        const margin = limit - amp;
        if (margin < worst) worst = margin;
        compared++;
      }
    }
  }

  if (compared === 0 || worst === Infinity) {
    return { status: 'pending', marginDb: null, traceCount: withData.length };
  }
  return worst < 0
    ? { status: 'fail', marginDb: Math.abs(worst), traceCount: withData.length }
    : { status: 'pass', marginDb: worst, traceCount: withData.length };
}
