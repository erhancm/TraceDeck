// Chart.js dataset configs for regulatory limit lines. Pure — no DOM, no projectState.

import type { ImportedLimitDef, ImportedLimitPoint } from '../types/chart';

export const LIMIT_DASH_MAP: Record<string, number[]> = {
  solid: [],
  dashed: [5, 5],
  dotted: [2, 3],
  longdash: [10, 5],
};

export interface ChartLimitDataset {
  label: string;
  data: ImportedLimitPoint[];
  borderColor?: string;
  borderDash: number[];
  borderWidth: number;
  pointRadius: 0;
  fill: false;
  hidden: boolean;
  order: number;
}

/**
 * How far past each end of the window a breakpoint is kept before the line is trimmed. A limit
 * line only needs its ends to lie beyond the frame for the frame's own stretch of it to come out
 * right; 1 % of the span is one column or two at any plot width.
 */
const VIEW_CLIP_MARGIN = 0.01;

/**
 * A limit line's polyline, trimmed to the frequency window on screen.
 *
 * This is not an optimisation and not a nicety: **Chart.js 4.4.1 clamps every pixel coordinate it
 * computes to ±32768** (`Q(t){return J(t,-32768,32767)}` in `vendor/chart.umd.min.js`, reached
 * from `getPixelForValue`). A limit line is defined over a whole band while the view is often a
 * few kilohertz of it, so its breakpoints sit hundreds of thousands of pixels off the canvas and
 * both ends of a segment are pinned at the clamp. The line is then stroked at the *clamped* pair's
 * slope rather than its own — measured through the app's own path on the DO-160 Cat H rise (36.3 dB
 * at 30 MHz to 45.1 dB at 108 MHz) in a 100 Hz window at 70 MHz: the whole band reached the chart
 * (28 points, 0.15–6000 MHz) and the line was drawn **21.5 px low — 1.4 dB — and flat**, at the
 * same wrong height at every deeper zoom, because the clamped pair stops changing. The deeper the
 * zoom, the more of the picture is wrong, which is exactly "the limit line moves when you zoom in
 * really far", and why it shows on a sloped line: the error is a slope error.
 *
 * Trimming defeats it because the pixels of the points that survive are the window's own: the two
 * added ends are one margin outside the frame, so they are a few pixels off the canvas, never
 * hundreds of thousands. The line keeps its exact geometry, because the added ends are the line's
 * own value at those frequencies — the straight segment between two breakpoints, taken at the
 * window's edge. Corners inside the window, and the vertical face of a staircase (two breakpoints
 * at one frequency, which a band edge is), are kept as they are.
 *
 * A window that is not finite, or has no positive width, returns the line untouched: a caller with
 * no axis to clip against is better served by the raw polyline than by a guess.
 */
export function clipLimitLineToWindow(
  points: ImportedLimitPoint[],
  xMin: number,
  xMax: number,
): ImportedLimitPoint[] {
  if (!points || points.length === 0) return points || [];
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || !(xMax > xMin) || xMin <= 0) return points;

  const lo = xMin * Math.pow(xMax / xMin, -VIEW_CLIP_MARGIN);
  const hi = xMax * Math.pow(xMax / xMin, VIEW_CLIP_MARGIN);
  const valueAt = (f: number, a: ImportedLimitPoint, b: ImportedLimitPoint): number => {
    if (Math.abs(b.x - a.x) < 1e-12) return b.y;
    const t = (Math.log10(f) - Math.log10(a.x)) / (Math.log10(b.x) - Math.log10(a.x));
    return a.y + (b.y - a.y) * t;
  };

  const out: ImportedLimitPoint[] = [];
  const push = (p: ImportedLimitPoint): void => {
    const last = out[out.length - 1];
    if (last && last.x === p.x && last.y === p.y) return;
    out.push(p);
  };
  const good = points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (good.length < 2) return [];
  for (let i = 1; i < good.length; i++) {
    const a = good[i - 1];
    const b = good[i];
    const segLo = Math.min(a.x, b.x);
    const segHi = Math.max(a.x, b.x);
    if (segHi < lo || segLo > hi) continue;
    // A vertical face (two breakpoints at one frequency) keeps both its ends when it is in
    // the window: valueAt treats it as zero-width and would otherwise drop the lower one.
    if (a.x === b.x) {
      if (a.x >= lo && a.x <= hi) {
        push({ x: a.x, y: a.y });
        push({ x: b.x, y: b.y });
      }
      continue;
    }
    // Each end is clipped on this segment's own line, so a window inside one stretch of a
    // multi-segment limit gets that stretch's value at both edges. (Interpolating the far end
    // from the polyline's last segment turned a flat stretch into a slope down to the band end.)
    const startX = Math.min(Math.max(a.x, lo), hi);
    const endX = Math.min(Math.max(b.x, lo), hi);
    push({ x: startX, y: valueAt(startX, a, b) });
    push({ x: endX, y: valueAt(endX, a, b) });
  }
  return out;
}

/**
 * In view-only mode, disabled limits have no checkbox in the DOM at all (omitted from
 * the panel entirely), so callers should fall back to the same runtime-state helper used
 * for print rather than a static defaultChecked — hence `isEnabled` is injected, not read
 * from the DOM here.
 *
 * `window` is the frequency axis on screen, and each line is trimmed to it — see
 * clipLimitLineToWindow for why a limit line must not reach Chart.js with breakpoints far
 * outside the view.
 */
export function buildActiveChartLimitDatasets(
  limitDefinitions: Record<string, ImportedLimitDef>,
  isEnabled: (key: string) => boolean,
  window?: { xMin: number; xMax: number } | null,
): ChartLimitDataset[] {
  return Object.keys(limitDefinitions).map((key) => {
    const def = limitDefinitions[key];
    const enabled = isEnabled(key);
    const data = window ? clipLimitLineToWindow(def.data, window.xMin, window.xMax) : def.data;
    return {
      label: def.label,
      data,
      borderColor: def.color,
      borderDash: LIMIT_DASH_MAP[def.dashType || 'dashed'] || [5, 5],
      borderWidth: def.thickness || 2,
      pointRadius: 0,
      fill: false,
      hidden: !enabled,
      order: 1000,
    };
  });
}
