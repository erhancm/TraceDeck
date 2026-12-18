import { describe, expect, test } from 'vitest';
import {
  COMPARE_X_LIMITS,
  COMPARE_Y_LIMITS,
  boxZoomPixels,
  clampCompareView,
  clampViewportSpan,
  compareCaptureFrame,
  panCompareView,
  pinchZoomCompare,
  wheelZoomCompare,
  windowHoldsFrame,
} from '../src/compare/viewport';

const VIEW = { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };

describe('comparison viewport clamping', () => {
  test('keeps span while pushing the range back inside the limits', () => {
    expect(clampViewportSpan(-5, 5, { min: 0, max: 10 })).toEqual({ min: 0, max: 10 });
    expect(clampViewportSpan(8, 18, { min: 0, max: 10 })).toEqual({ min: 0, max: 10 });
    expect(clampViewportSpan(2, 6, { min: 0, max: 10 })).toEqual({ min: 2, max: 6 });
  });

  test('a valid viewport passes through unchanged', () => {
    const out = clampCompareView(VIEW)!;
    expect(out.xMin).toBeCloseTo(30, 10);
    expect(out.xMax).toBeCloseTo(1000, 10);
    expect(out).toMatchObject({ yMin: 0, yMax: 80 });
  });

  test('frequency clamps in log space preserving the visible span', () => {
    // Zoomed below the minimum frequency: the span 1..100 must survive as min..100*10
    const out = clampCompareView({ ...VIEW, xMin: 0.01, xMax: 1 })!;
    expect(out.xMin).toBeCloseTo(COMPARE_X_LIMITS.min, 10);
    expect(out.xMax / out.xMin).toBeCloseTo(100, 8);
    // Zoomed past the maximum: the span is kept, shifted downward
    const high = clampCompareView({ ...VIEW, xMin: 50000, xMax: 500000 })!;
    expect(high.xMax).toBeCloseTo(COMPARE_X_LIMITS.max, 8);
    expect(high.xMax / high.xMin).toBeCloseTo(10, 8);
  });

  test('amplitude clamps linearly at both ends', () => {
    const low = clampCompareView({ ...VIEW, yMin: -100, yMax: -60 })!;
    expect(low.yMin).toBe(COMPARE_Y_LIMITS.min);
    expect(low.yMax).toBe(0);
    const high = clampCompareView({ ...VIEW, yMin: 280, yMax: 400 })!;
    expect(high.yMax).toBe(COMPARE_Y_LIMITS.max);
    expect(high.yMin).toBe(180);
  });

  test('rejects undrawable or non-finite viewports', () => {
    expect(clampCompareView({ ...VIEW, xMin: 0 })).toBeNull();
    expect(clampCompareView({ ...VIEW, xMin: 1000, xMax: 100 })).toBeNull();
    expect(clampCompareView({ ...VIEW, yMin: 80, yMax: 80 })).toBeNull();
    expect(clampCompareView({ ...VIEW, yMax: NaN })).toBeNull();
    expect(clampCompareView(null as never)).toBeNull();
  });
});

describe('comparison wheel zoom', () => {
  test('wheel up narrows the frequency span around the cursor', () => {
    const out = wheelZoomCompare(VIEW, { deltaY: -100, ctrlKey: false, shiftKey: false, xFrac: 0.5, yFrac: 0.5 })!;
    const before = Math.log10(VIEW.xMax / VIEW.xMin);
    const after = Math.log10(out.xMax / out.xMin);
    expect(after).toBeLessThan(before);
    // the frequency under the cursor is unchanged
    const cursorBefore = Math.pow(10, Math.log10(VIEW.xMin) + 0.5 * before);
    const cursorAfter = Math.pow(10, Math.log10(out.xMin) + 0.5 * after);
    expect(cursorAfter).toBeCloseTo(cursorBefore, 8);
    expect(out.yMin).toBe(VIEW.yMin);
    expect(out.yMax).toBe(VIEW.yMax);
  });

  test('wheel down widens the frequency span, cursor-anchored off-centre', () => {
    const out = wheelZoomCompare(VIEW, { deltaY: 100, ctrlKey: false, shiftKey: false, xFrac: 0.2, yFrac: 0.5 })!;
    const before = Math.log10(VIEW.xMax / VIEW.xMin);
    const after = Math.log10(out.xMax / out.xMin);
    expect(after).toBeGreaterThan(before);
    const cursorBefore = Math.pow(10, Math.log10(VIEW.xMin) + 0.2 * before);
    const cursorAfter = Math.pow(10, Math.log10(out.xMin) + 0.2 * after);
    expect(cursorAfter).toBeCloseTo(cursorBefore, 8);
  });

  test('Ctrl zooms amplitude around the cursor and leaves frequency alone', () => {
    const out = wheelZoomCompare(VIEW, { deltaY: -100, ctrlKey: true, shiftKey: false, xFrac: 0.5, yFrac: 0.25 })!;
    expect(out.xMin).toBe(VIEW.xMin);
    expect(out.xMax).toBe(VIEW.xMax);
    // fromBottom = 0.75: the amplitude at that height stays put
    const cursorBefore = VIEW.yMin + 0.75 * (VIEW.yMax - VIEW.yMin);
    const cursorAfter = out.yMin + 0.75 * (out.yMax - out.yMin);
    expect(cursorAfter).toBeCloseTo(cursorBefore, 8);
    expect(out.yMax - out.yMin).toBeLessThan(VIEW.yMax - VIEW.yMin);
  });

  test('Ctrl+Shift falls back to frequency zoom', () => {
    const out = wheelZoomCompare(VIEW, { deltaY: -100, ctrlKey: true, shiftKey: true, xFrac: 0.5, yFrac: 0.5 })!;
    expect(out.xMax - out.xMin).toBeLessThan(VIEW.xMax - VIEW.xMin);
    expect(out.yMin).toBe(VIEW.yMin);
  });

  test('refuses a span below the drawable minimum and a zero delta', () => {
    const tiny = { xMin: 100, xMax: 100.005, yMin: 0, yMax: 80 };
    expect(wheelZoomCompare(tiny, { deltaY: -100, ctrlKey: false, shiftKey: false, xFrac: 0.5, yFrac: 0.5 })).toBeNull();
    expect(wheelZoomCompare(VIEW, { deltaY: 0, ctrlKey: false, shiftKey: false, xFrac: 0.5, yFrac: 0.5 })).toBeNull();
  });
});

describe('comparison drag pan', () => {
  test('dragging right moves the frequency window left, keeping the log span', () => {
    const out = panCompareView(VIEW, { dx: 100, dy: 0, width: 1000, height: 500 })!;
    const spanBefore = Math.log10(VIEW.xMax / VIEW.xMin);
    const spanAfter = Math.log10(out.xMax / out.xMin);
    expect(spanAfter).toBeCloseTo(spanBefore, 8);
    expect(out.xMin).toBeLessThan(VIEW.xMin);
    expect(out.yMin).toBe(VIEW.yMin);
  });

  test('dragging down moves the amplitude window up, keeping its height', () => {
    const out = panCompareView(VIEW, { dx: 0, dy: 50, width: 1000, height: 500 })!;
    expect(out.xMin).toBeCloseTo(VIEW.xMin, 8);
    expect(out.xMax).toBeCloseTo(VIEW.xMax, 8);
    expect(out.yMin - VIEW.yMin).toBeCloseTo(8, 8);
    expect(out.yMax - out.yMin).toBe(VIEW.yMax - VIEW.yMin);
  });

  test('ignores movement under the drag threshold', () => {
    expect(panCompareView(VIEW, { dx: 2, dy: 2, width: 1000, height: 500 })).toBeNull();
    expect(panCompareView(VIEW, { dx: 2, dy: -2, width: 1000, height: 500 })).toBeNull();
    expect(panCompareView(VIEW, { dx: 3, dy: 0, width: 1000, height: 500 })).not.toBeNull();
  });
});

describe('comparison box zoom and capture frames', () => {
  test('normalises reversed drags into ordered corners', () => {
    expect(boxZoomPixels({ startX: 300, startY: 200, x: 100, y: 50 }))
      .toEqual({ left: 100, right: 300, top: 50, bottom: 200 });
  });

  test('rejects boxes smaller than the minimum on either axis', () => {
    expect(boxZoomPixels({ startX: 100, startY: 100, x: 105, y: 200 })).toBeNull();
    expect(boxZoomPixels({ startX: 100, startY: 100, x: 300, y: 105 })).toBeNull();
    expect(boxZoomPixels({ startX: 100, startY: 100, x: 106, y: 106 })).not.toBeNull();
  });

  test('capture frame rounds to two decimals', () => {
    expect(compareCaptureFrame({ xMin: 30.123456, xMax: 999.999, yMin: 0.004, yMax: 80.006 }))
      .toEqual({ xMin: 30.12, xMax: 1000, yMin: 0, yMax: 80.01 });
  });

  test('windowHoldsFrame compares the stored window using the same rounding', () => {
    const frame = compareCaptureFrame({ xMin: 30.123456, xMax: 999.999, yMin: 0.004, yMax: 80.006 });
    expect(windowHoldsFrame({ xMin: 30.124, xMax: 999.996, yMin: 0.001, yMax: 80.006 }, frame)).toBe(true);
    expect(windowHoldsFrame({ xMin: 30.2, xMax: 1000, yMin: 0, yMax: 80.01 }, frame)).toBe(false);
    expect(windowHoldsFrame(null, frame)).toBe(false);
  });
});

describe('comparison pinch zoom', () => {
  test('pinching out narrows both axes around the midpoint', () => {
    const out = pinchZoomCompare(VIEW, { factor: 2, xFrac: 0.5, yFrac: 0.5 })!;
    expect(Math.sqrt(out.xMin * out.xMax)).toBeCloseTo(Math.sqrt(30 * 1000), 4);
    expect(Math.log10(out.xMax / out.xMin)).toBeCloseTo(Math.log10(1000 / 30) / 2, 6);
    expect(out.yMin).toBeCloseTo(20, 6);
    expect(out.yMax).toBeCloseTo(60, 6);
  });

  test('pinching in widens the span and clamps at the axis limits', () => {
    const out = pinchZoomCompare(VIEW, { factor: 0.5, xFrac: 0.5, yFrac: 0.5 })!;
    expect(out.xMin).toBeGreaterThanOrEqual(COMPARE_X_LIMITS.min);
    expect(out.xMax).toBeLessThanOrEqual(COMPARE_X_LIMITS.max);
    expect(out.yMax - out.yMin).toBeCloseTo(160, 4);
  });

  test('keeps the frequency under the pinch centre fixed', () => {
    const frac = 0.25;
    const focal = Math.pow(10, Math.log10(30) + frac * Math.log10(1000 / 30));
    const out = pinchZoomCompare(VIEW, { factor: 1.6, xFrac: frac, yFrac: 0.5 })!;
    const newFocal = Math.pow(10, Math.log10(out.xMin) + frac * Math.log10(out.xMax / out.xMin));
    expect(newFocal).toBeCloseTo(focal, 5);
  });

  test('rejects non-positive factors and refuses a decimal-crushed span', () => {
    expect(pinchZoomCompare(VIEW, { factor: 0, xFrac: 0.5, yFrac: 0.5 })).toBeNull();
    expect(pinchZoomCompare(VIEW, { factor: NaN, xFrac: 0.5, yFrac: 0.5 })).toBeNull();
    expect(pinchZoomCompare(VIEW, { factor: 1e9, xFrac: 0.5, yFrac: 0.5 })).toBeNull();
  });
});
