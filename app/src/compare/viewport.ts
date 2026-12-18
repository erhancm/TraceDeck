// Comparison-overlay viewport maths: wheel zoom, drag pan, box-zoom bounds and the
// capture-frame rounding used by the Compare screen. Pure numbers only — the viewer
// reads the chart/canvas geometry and applies the returned AxisRange to the chart.

import type { AxisRange } from '../types/chart';

export interface ViewportLimits {
  min: number;
  max: number;
}

/** The main chart's limits, mirrored so a comparison cannot zoom past the axis. */
export const COMPARE_X_LIMITS: ViewportLimits = { min: 0.1, max: 110000 };
export const COMPARE_Y_LIMITS: ViewportLimits = { min: -40, max: 300 };
export const COMPARE_ZOOM_SPEED = 0.04;        // 4% a notch, like the main chart
export const COMPARE_ZOOM_MIN_DECADES = 1e-4;  // refuse a span the axis cannot draw
export const COMPARE_PAN_THRESHOLD_PX = 3;
export const COMPARE_BOX_MIN_PX = 5;

/** Keep a span while pushing it back inside the axis limits. */
export function clampViewportSpan(min: number, max: number, limits: ViewportLimits): { min: number; max: number } {
  const span = max - min;
  if (min < limits.min) { min = limits.min; max = min + span; }
  if (max > limits.max) { max = limits.max; min = max - span; }
  return { min: min, max: max };
}

/**
 * Clamp a requested viewport to the chart's limits. Frequency is logarithmic, so its
 * limits are clamped in log10 space to keep the visible span — and therefore the zoom
 * step — even at the ends. Returns null for a viewport the chart cannot draw.
 */
export function clampCompareView(view: AxisRange): AxisRange | null {
  if (!view) return null;
  const { xMin, xMax, yMin, yMax } = view;
  if (![xMin, xMax, yMin, yMax].every(Number.isFinite)) return null;
  if (!(xMin > 0) || !(xMax > xMin) || !(yMax > yMin)) return null;
  const x = clampViewportSpan(Math.log10(xMin), Math.log10(xMax), {
    min: Math.log10(COMPARE_X_LIMITS.min),
    max: Math.log10(COMPARE_X_LIMITS.max),
  });
  const y = clampViewportSpan(yMin, yMax, COMPARE_Y_LIMITS);
  return { xMin: Math.pow(10, x.min), xMax: Math.pow(10, x.max), yMin: y.min, yMax: y.max };
}

export interface WheelZoomInput {
  deltaY: number;
  ctrlKey: boolean;
  shiftKey: boolean;
  /** Cursor position 0..1 measured from the plot's left edge and top edge. */
  xFrac: number;
  yFrac: number;
}

/**
 * One wheel notch. Frequency zooms first (log10-anchored on the cursor); Ctrl without
 * Shift zooms amplitude instead. Returns null when the gesture is not a zoom or would
 * push the frequency span below the drawable minimum.
 */
export function wheelZoomCompare(view: AxisRange, input: WheelZoomInput): AxisRange | null {
  if (!input.deltaY) return null;
  const factor = input.deltaY < 0 ? 1 - COMPARE_ZOOM_SPEED : 1 + COMPARE_ZOOM_SPEED;
  if (input.ctrlKey && !input.shiftKey) {
    // Amplitude grows upward: the cursor's share of the range is measured from the
    // bottom of the plot, so the value under the cursor stays under it.
    const fromBottom = 1 - input.yFrac;
    const span = (view.yMax - view.yMin) * factor;
    const focal = view.yMin + fromBottom * (view.yMax - view.yMin);
    const min = focal - fromBottom * span;
    return { xMin: view.xMin, xMax: view.xMax, yMin: min, yMax: min + span };
  }
  // Frequency zoom is a shift and a scale in log10(f), which is what holds the
  // frequency under the cursor exactly on a logarithmic axis.
  const lo = Math.log10(view.xMin);
  const hi = Math.log10(view.xMax);
  const span = (hi - lo) * factor;
  if (!(span >= COMPARE_ZOOM_MIN_DECADES)) return null;
  const frac = input.xFrac;
  const focal = lo + frac * (hi - lo);
  const min = Math.pow(10, focal - frac * span);
  const max = Math.pow(10, focal - frac * span + span);
  return { xMin: min, xMax: max, yMin: view.yMin, yMax: view.yMax };
}

export interface PinchZoomInput {
  /** Current finger distance divided by the starting distance; >1 zooms in. */
  factor: number;
  /** Pinch centre measured 0..1 from the plot's left edge and top edge. */
  xFrac: number;
  yFrac: number;
}

/**
 * Two-finger pinch zoom. Both axes scale by the same factor around the fingers'
 * midpoint, so the point under the fingers stays put: frequency in log10 space
 * (matching the wheel) and amplitude linearly. Returns null for a bad factor or a
 * frequency span the axis cannot draw.
 */
export function pinchZoomCompare(view: AxisRange, input: PinchZoomInput): AxisRange | null {
  if (!Number.isFinite(input.factor) || !(input.factor > 0)) return null;
  if (!Number.isFinite(input.xFrac) || !Number.isFinite(input.yFrac)) return null;
  const xFrac = Math.max(0, Math.min(1, input.xFrac));
  const yFrac = Math.max(0, Math.min(1, input.yFrac));
  const lo = Math.log10(view.xMin);
  const hi = Math.log10(view.xMax);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const span = (hi - lo) / input.factor;
  if (!(span >= COMPARE_ZOOM_MIN_DECADES)) return null;
  const focal = lo + xFrac * (hi - lo);
  const xMin = Math.pow(10, focal - xFrac * span);
  const xMax = Math.pow(10, focal + (1 - xFrac) * span);
  const ySpan = (view.yMax - view.yMin) / input.factor;
  if (!(ySpan > 0)) return null;
  const fromBottom = 1 - yFrac;
  const yFocal = view.yMin + fromBottom * (view.yMax - view.yMin);
  const yMin = yFocal - fromBottom * ySpan;
  const yMax = yMin + ySpan;
  return clampCompareView({ xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax });
}

export interface PanInput {
  /** Cursor travel in CSS pixels from the drag origin, already clamped to the plot. */
  dx: number;
  dy: number;
  width: number;
  height: number;
}

/** Drag to pan. The data follows the cursor, so the window moves the other way. */
export function panCompareView(view: AxisRange, input: PanInput): AxisRange | null {
  if (Math.abs(input.dx) < COMPARE_PAN_THRESHOLD_PX && Math.abs(input.dy) < COMPARE_PAN_THRESHOLD_PX) return null;
  const lo = Math.log10(view.xMin);
  const hi = Math.log10(view.xMax);
  const shift = input.dx / input.width * (hi - lo);
  const yShift = input.dy / input.height * (view.yMax - view.yMin);
  return {
    xMin: Math.pow(10, lo - shift),
    xMax: Math.pow(10, hi - shift),
    yMin: view.yMin + yShift,
    yMax: view.yMax + yShift,
  };
}

export interface BoxZoomPixels {
  startX: number;
  startY: number;
  x: number;
  y: number;
}

export interface BoxZoomBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Normalised box-zoom corners, or null when the drag was too small to be a box. */
export function boxZoomPixels(box: BoxZoomPixels): BoxZoomBounds | null {
  const left = Math.min(box.startX, box.x);
  const right = Math.max(box.startX, box.x);
  const top = Math.min(box.startY, box.y);
  const bottom = Math.max(box.startY, box.y);
  if (right - left > COMPARE_BOX_MIN_PX && bottom - top > COMPARE_BOX_MIN_PX) {
    return { left: left, right: right, top: top, bottom: bottom };
  }
  return null;
}

function roundFrameValue(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Round a captured comparison viewport the way zoom windows are stored (2 decimals). */
export function compareCaptureFrame(view: AxisRange): AxisRange {
  return {
    xMin: roundFrameValue(view.xMin),
    xMax: roundFrameValue(view.xMax),
    yMin: roundFrameValue(view.yMin),
    yMax: roundFrameValue(view.yMax),
  };
}

/** Whether a stored zoom window already holds this captured frame. */
export function windowHoldsFrame(win: Partial<AxisRange> | null | undefined, frame: AxisRange): boolean {
  if (!win) return false;
  return roundFrameValue(Number(win.xMin)) === frame.xMin
    && roundFrameValue(Number(win.xMax)) === frame.xMax
    && roundFrameValue(Number(win.yMin)) === frame.yMin
    && roundFrameValue(Number(win.yMax)) === frame.yMax;
}
