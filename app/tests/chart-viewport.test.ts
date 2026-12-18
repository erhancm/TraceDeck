import { describe, expect, test } from 'vitest';
import {
  CHART_X_LIMITS,
  CHART_ZOOM_MIN_DECADES,
  pinchZoomChart,
} from '../src/chart/viewport';

const VIEW = { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };

describe('main chart pinch zoom', () => {
  test('pinch out zooms frequency around an off-centre midpoint without drift', () => {
    const xFrac = 0.3;
    const out = pinchZoomChart(VIEW, { factor: 2, xFrac })!;
    const before = Math.log10(VIEW.xMin) + xFrac * Math.log10(VIEW.xMax / VIEW.xMin);
    const after = Math.log10(out.xMin) + xFrac * Math.log10(out.xMax / out.xMin);
    expect(after).toBeCloseTo(before, 10);
    expect(Math.log10(out.xMax / out.xMin)).toBeCloseTo(Math.log10(VIEW.xMax / VIEW.xMin) / 2, 10);
    // amplitude is untouched
    expect(out.yMin).toBe(VIEW.yMin);
    expect(out.yMax).toBe(VIEW.yMax);
  });

  test('pinch in widens the frequency span around the midpoint', () => {
    const out = pinchZoomChart(VIEW, { factor: 0.5, xFrac: 0.75 })!;
    expect(Math.log10(out.xMax / out.xMin)).toBeCloseTo(Math.log10(VIEW.xMax / VIEW.xMin) * 2, 10);
    const before = Math.log10(VIEW.xMin) + 0.75 * Math.log10(VIEW.xMax / VIEW.xMin);
    const after = Math.log10(out.xMin) + 0.75 * Math.log10(out.xMax / out.xMin);
    expect(after).toBeCloseTo(before, 10);
  });

  test('clamps to the axis frequency limits while preserving the span', () => {
    const low = pinchZoomChart(VIEW, { factor: 0.001, xFrac: 0.5 })!;
    expect(low.xMin).toBeCloseTo(CHART_X_LIMITS.min, 10);
    expect(low.xMax).toBeCloseTo(CHART_X_LIMITS.max, 10);
    const high = pinchZoomChart({ ...VIEW, xMin: 100000, xMax: 110000 }, { factor: 0.5, xFrac: 0.5 })!;
    expect(high.xMax).toBeCloseTo(CHART_X_LIMITS.max, 8);
    expect(Math.log10(high.xMax / high.xMin)).toBeCloseTo(Math.log10(110000 / 100000) * 2, 8);
  });

  test('refuses a span below the drawable minimum and bad inputs', () => {
    const tiny = { xMin: 100, xMax: 100 * Math.pow(10, CHART_ZOOM_MIN_DECADES * 0.5), yMin: 0, yMax: 80 };
    expect(pinchZoomChart(tiny, { factor: 2, xFrac: 0.5 })).toBeNull();
    expect(pinchZoomChart(VIEW, { factor: 0, xFrac: 0.5 })).toBeNull();
    expect(pinchZoomChart(VIEW, { factor: NaN, xFrac: 0.5 })).toBeNull();
    expect(pinchZoomChart(VIEW, { factor: 2, xFrac: NaN })).toBeNull();
    expect(pinchZoomChart({ ...VIEW, xMax: 0 }, { factor: 2, xFrac: 0.5 })).toBeNull();
  });

  test('centre fraction is clamped to the plot', () => {
    const left = pinchZoomChart(VIEW, { factor: 2, xFrac: -1 })!;
    expect(left.xMin).toBeCloseTo(VIEW.xMin, 8);
    const right = pinchZoomChart(VIEW, { factor: 2, xFrac: 2 })!;
    expect(right.xMax).toBeCloseTo(VIEW.xMax, 8);
  });
});
