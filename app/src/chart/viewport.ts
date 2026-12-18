// Main-chart touch pinch zoom maths: frequency first, anchored on the finger midpoint.
// The vendored chartjs-plugin-zoom scales a logarithmic axis with linear-range maths, so
// pinching at an off-centre point slid the frequency under the fingers sideways (the same
// drift the wheel handler already corrected) and had no minimum-span guard.

import type { AxisRange } from '../types/chart';

/** The main chart's frequency limits, mirrored from the wheel handler. */
export const CHART_X_LIMITS = { min: 0.1, max: 110000 } as const;
/** Smallest frequency span the logarithmic axis can draw, in log10 decades. */
export const CHART_ZOOM_MIN_DECADES = 1e-4;

export interface ChartPinchInput {
  /** Current finger distance divided by the starting distance; >1 zooms in. */
  factor: number;
  /** Pinch centre 0..1 measured across the plot's width from its left edge. */
  xFrac: number;
}

/**
 * Two-finger pinch zoom of the main chart. Scales the frequency axis in log10 space
 * around the fingers' midpoint (amplitude is left alone, matching the plain wheel),
 * keeps the window inside the axis limits, and refuses a span the axis cannot draw.
 * Returns null for a bad input or a span below the drawable minimum.
 */
export function pinchZoomChart(view: AxisRange, input: ChartPinchInput): AxisRange | null {
  if (!Number.isFinite(input.factor) || !(input.factor > 0)) return null;
  if (!Number.isFinite(input.xFrac)) return null;
  if (!(view.xMin > 0) || !(view.xMax > view.xMin)) return null;
  const lo = Math.log10(view.xMin);
  const hi = Math.log10(view.xMax);
  const span = (hi - lo) / input.factor;
  if (!Number.isFinite(span) || !(span >= CHART_ZOOM_MIN_DECADES)) return null;

  const logMin = Math.log10(CHART_X_LIMITS.min);
  const logMax = Math.log10(CHART_X_LIMITS.max);
  if (span >= logMax - logMin) {
    return {
      xMin: CHART_X_LIMITS.min,
      xMax: CHART_X_LIMITS.max,
      yMin: view.yMin,
      yMax: view.yMax,
    };
  }

  const frac = Math.max(0, Math.min(1, input.xFrac));
  const focal = lo + frac * (hi - lo);
  let min = focal - frac * span;
  let max = min + span;
  if (min < logMin) {
    min = logMin;
    max = min + span;
  }
  if (max > logMax) {
    max = logMax;
    min = max - span;
  }
  return {
    xMin: Math.pow(10, min),
    xMax: Math.pow(10, max),
    yMin: view.yMin,
    yMax: view.yMax,
  };
}
