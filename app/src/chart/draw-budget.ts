// How much detail to draw *while the user is dragging or zooming*.
//
// Full detail is the default and the point of this module is to keep it that way: a gesture
// frame draws exactly what a settled frame draws until a frame is *measured* to be too slow,
// and only then does the gesture shed points, taking them back as soon as frames recover.
// Nothing here is a policy about how a chart should look — it is a fallback for a machine
// that cannot repaint the whole chart inside a frame.
//
// Why a fallback exists at all: a pan/zoom frame repaints every visible trace, and a stroked
// point costs what the canvas costs. On a canvas with no GPU (measured in this project's CI
// container, which has no /dev/dri: Chromium reports "no webgl") 15 300 envelope points cost
// ~115 ms inside one `chart.update()`, of which ~74 ms is the raw raster of the same points
// stroked by hand. On a canvas the GPU rasterises, the same frame is a fraction of that. The
// budget therefore measures frames rather than assuming a machine — and a machine that keeps
// up never loses a single point of resolution.
//
// Pure functions, no DOM, no timers: the caller owns the clock and the chart.

/** Points drawn across *all* visible traces during one gesture frame. */
export interface DrawBudget {
  /** Total points the gesture may stroke per frame, across every visible trace. */
  points: number;
}

/** `points` value meaning "no reduction": gesture frames draw the settled window. */
export const DRAW_BUDGET_UNLIMITED = Number.POSITIVE_INFINITY;

/** First step down from unlimited, and the ceiling a recovering budget climbs back to. */
export const DRAW_BUDGET_MAX = 6000;
export const DRAW_BUDGET_MIN = 1200;

/** A trace is never asked for fewer points than this, however many traces are visible. */
export const DRAW_BUDGET_MIN_PER_TRACE = 8;

/** A gesture frame that is under this (ms) is holding its frame rate; over it, it is not. */
export const DRAW_BUDGET_TARGET_MS = 20;

/**
 * The starting state of every gesture: draw everything, reduce nothing. The chart is expected
 * to be able to repaint itself; only evidence to the contrary moves this number.
 */
export function createDrawBudget(points: number = DRAW_BUDGET_UNLIMITED): DrawBudget {
  return { points: clampBudget(points) };
}

function clampBudget(points: number): number {
  if (points === DRAW_BUDGET_UNLIMITED) return DRAW_BUDGET_UNLIMITED;
  if (!Number.isFinite(points)) return DRAW_BUDGET_UNLIMITED;
  return Math.min(DRAW_BUDGET_MAX, Math.max(DRAW_BUDGET_MIN, Math.round(points)));
}

/**
 * Fold one measured gesture frame into the budget.
 *
 * A frame over ~30 ms (below 33 fps) sheds points hard, because that frame is exactly what the
 * budget exists to prevent; a frame over the 20 ms target sheds a little; a frame comfortably
 * inside it earns detail back. Recovery stops at DRAW_BUDGET_MAX and then returns to
 * unlimited — a machine that can hold the frame rate at 6000 points gets its full detail back,
 * so the reduction only ever persists where it is still doing something.
 *
 * Junk input (NaN, zero, negative) leaves the budget alone: a clock hiccup must not change
 * what the chart draws.
 */
export function nextDrawBudget(
  budget: DrawBudget,
  frameMs: number,
  targetFrameMs = DRAW_BUDGET_TARGET_MS,
): DrawBudget {
  if (!Number.isFinite(frameMs) || frameMs <= 0) return budget;
  if (frameMs > targetFrameMs * 1.5) {
    // From unlimited this is the first, concrete step down; below it, proportional.
    if (budget.points === DRAW_BUDGET_UNLIMITED) return { points: clampBudget(DRAW_BUDGET_MAX * 0.6) };
    return { points: clampBudget(budget.points * 0.6) };
  }
  if (frameMs > targetFrameMs) {
    if (budget.points === DRAW_BUDGET_UNLIMITED) return budget;
    return { points: clampBudget(budget.points * 0.85) };
  }
  if (frameMs < targetFrameMs * 0.8) {
    if (budget.points === DRAW_BUDGET_UNLIMITED) return budget;
    const grown = budget.points * 1.15;
    return { points: grown >= DRAW_BUDGET_MAX ? DRAW_BUDGET_UNLIMITED : clampBudget(grown) };
  }
  return budget;
}

/**
 * Points to ask each trace for, given the budget and how many traces will be drawn. Never more
 * than the settled detail, never fewer than DRAW_BUDGET_MIN_PER_TRACE.
 */
export function interactiveTargetPoints(
  budget: DrawBudget,
  drawnTraces: number,
  settledTargetPoints: number,
): number {
  const settled = Math.max(1, Math.round(settledTargetPoints));
  if (budget.points === DRAW_BUDGET_UNLIMITED) return settled;
  const traces = Math.max(1, Math.round(drawnTraces) || 1);
  const perTrace = Math.floor(budget.points / traces);
  return Math.max(DRAW_BUDGET_MIN_PER_TRACE, Math.min(settled, perTrace));
}
