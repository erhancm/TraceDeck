import { describe, test, expect, vi } from 'vitest';
import { generateAnnotationBoxes } from '../src/chart/annotations';
import { buildActiveChartLimitDatasets, clipLimitLineToWindow, LIMIT_DASH_MAP } from '../src/chart/limits';
import { toggleChartMarker, buildMarkerDataset, buildAutoPeakMarkerDataset, type RecordedMarker } from '../src/chart/markers';
import {
  computeAutoScaleRange,
  DEFAULT_VIEWPORT,
  createDefaultViewport,
  sanitizeViewport,
} from '../src/chart/range';
import type { ZoomWindow } from '../src/types/project';
import type { ImportedLimitDef } from '../src/types/chart';

function makeWin(overrides: Partial<ZoomWindow> = {}): ZoomWindow {
  return { name: 'Win 1', xMin: 30, xMax: 100, yMin: 0, yMax: 50, visible: true, enabled: true, ...overrides };
}

describe('generateAnnotationBoxes', () => {
  test('empty list -> no annotations', () => {
    expect(generateAnnotationBoxes([])).toEqual({});
  });

  test('one box per visible window, keyed box_<index>', () => {
    const out = generateAnnotationBoxes([makeWin(), makeWin({ name: 'Win 2' })]);
    expect(Object.keys(out)).toEqual(['box_0', 'box_1']);
    expect(out.box_0).toMatchObject({ type: 'box', xMin: 30, xMax: 100, yMin: 0, yMax: 50 });
    expect(out.box_0.label.content).toBe('Win 1');
    expect(out.box_1.label.content).toBe('Win 2');
  });

  test('hidden windows (visible: false) are skipped', () => {
    const out = generateAnnotationBoxes([makeWin({ visible: false }), makeWin({ name: 'Shown' })]);
    expect(Object.keys(out)).toEqual(['box_1']);
    expect(out.box_1.label.content).toBe('Shown');
  });

  test('falls back to "Win <n>" when name is empty', () => {
    const out = generateAnnotationBoxes([makeWin({ name: '' })]);
    expect(out.box_0.label.content).toBe('Win 1');
  });
});

function makeLimitDef(overrides: Partial<ImportedLimitDef> = {}): ImportedLimitDef {
  return { label: 'default label', data: [], ...overrides };
}

describe('LIMIT_DASH_MAP', () => {
  test('known dash types have exact arrays', () => {
    expect(LIMIT_DASH_MAP.solid).toEqual([]);
    expect(LIMIT_DASH_MAP.dashed).toEqual([5, 5]);
    expect(LIMIT_DASH_MAP.dotted).toEqual([2, 3]);
    expect(LIMIT_DASH_MAP.longdash).toEqual([10, 5]);
  });
});

// The reason this exists: Chart.js 4.4.1 clamps every pixel coordinate it computes to ±32768, so
// a limit line whose breakpoints are far outside the view is stroked at the clamped pair's slope.
// Measured on the DO-160 Cat H rise in a 0.5 MHz window at 70 MHz — the line came out 3.0 dB low
// (31 px) and stayed at that wrong height at every deeper zoom. Trimming the line to the window
// leaves Chart.js with points one margin outside the frame, which is a few pixels, not 32768.
describe('clipLimitLineToWindow', () => {
  // 25.5 dB at 30 MHz to 45.1 dB at 108 MHz, the Cat H rise, as its own table states it.
  const rise = [{ x: 30, y: 25.5 }, { x: 108, y: 45.1 }];
  const valueAt = (f: number): number =>
    25.5 + 19.6 * (Math.log10(f) - Math.log10(30)) / (Math.log10(108) - Math.log10(30));

  test('a window inside one segment keeps that segment, trimmed to the window', () => {
    const out = clipLimitLineToWindow(rise, 70, 70.5);
    expect(out).toHaveLength(2);
    // The trimmed ends are the line's own value at the window's edges, a hair outside them.
    expect(out[0].x).toBeLessThan(70);
    expect(out[1].x).toBeGreaterThan(70.5);
    expect(out[0].y).toBeCloseTo(valueAt(out[0].x), 6);
    expect(out[1].y).toBeCloseTo(valueAt(out[1].x), 6);
    // And the slope between them is the line's own, which is the whole point: the drawn line at
    // 70.25 MHz is what the definition says there, to a thousandth of a dB.
    const slope = (out[1].y - out[0].y) / (Math.log10(out[1].x) - Math.log10(out[0].x));
    const drawnAt = out[0].y + slope * (Math.log10(70.25) - Math.log10(out[0].x));
    expect(drawnAt).toBeCloseTo(valueAt(70.25), 3);
  });

  test('the trim is never more than a percent of the span outside each edge', () => {
    const out = clipLimitLineToWindow(rise, 70, 70.5);
    const span = Math.log10(70.5 / 70);
    expect(Math.log10(70 / out[0].x)).toBeLessThanOrEqual(span * 0.01 + 1e-9);
    expect(Math.log10(out[1].x / 70.5)).toBeLessThanOrEqual(span * 0.01 + 1e-9);
  });

  test('a line already inside the window comes back untouched', () => {
    const short = [{ x: 40, y: 30 }, { x: 50, y: 33 }, { x: 60, y: 35 }];
    expect(clipLimitLineToWindow(short, 30, 1000)).toEqual(short);
  });

  test('a corner inside the window is kept, and only the ends outside are added', () => {
    const bent = [{ x: 40, y: 30 }, { x: 50, y: 33 }, { x: 60, y: 35 }];
    const out = clipLimitLineToWindow(bent, 45, 55);
    expect(out.map((p) => p.y)).toContain(33);
    expect(out[0].x).toBeLessThan(45);
    expect(out[out.length - 1].x).toBeGreaterThan(55);
  });

  test('the vertical face of a staircase survives, both points of it', () => {
    // A band edge: the same frequency twice, 16.4 dB apart. The face is at 100 MHz.
    const face = [{ x: 30, y: 25.5 }, { x: 100, y: 43.4 }, { x: 100, y: 27 }, { x: 120, y: 27 }];
    const out = clipLimitLineToWindow(face, 99.9, 100.1);
    const atHundred = out.filter((p) => p.x === 100);
    expect(atHundred.map((p) => p.y)).toEqual([43.4, 27]);
    expect(out[0].x).toBeLessThan(99.9);
    expect(out[out.length - 1].x).toBeGreaterThan(100.1);
  });

  test('a line entirely outside the window comes back empty', () => {
    expect(clipLimitLineToWindow(rise, 200, 300)).toEqual([]);
  });

  test('a line whose window it merely touches is still drawn to the edge', () => {
    const out = clipLimitLineToWindow(rise, 30, 40);
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[0].y).toBeCloseTo(25.5, 6);
    expect(out[1].x).toBeGreaterThan(40);
  });

  test('no usable window means no trimming', () => {
    expect(clipLimitLineToWindow(rise, NaN, NaN)).toBe(rise);
    expect(clipLimitLineToWindow(rise, 70, 70)).toBe(rise);
    expect(clipLimitLineToWindow(rise, 80, 70)).toBe(rise);
    expect(clipLimitLineToWindow([], 70, 70.5)).toEqual([]);
  });

  test('points that are not finite are skipped rather than guessed at', () => {
    const broken = [{ x: 30, y: 25.5 }, { x: NaN, y: 30 }, { x: 108, y: 45.1 }];
    const out = clipLimitLineToWindow(broken, 70, 70.5);
    expect(out).toHaveLength(2);
    expect(out.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  });

  test('a window inside a flat stretch of a multi-segment line stays flat', () => {
    // CISPR 11 Class B (3 m): 40 dBµV/m to 230 MHz, 47 above. Before this, the right edge
    // was interpolated on the line's last segment, so zooming into 70 MHz drew a slope
    // from 40 at the left edge to 47 at the right.
    const step = [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }];
    const below = clipLimitLineToWindow(step, 70, 70.5);
    expect(below.map((p) => p.y)).toEqual([40, 40]);
    const above = clipLimitLineToWindow(step, 300, 301);
    expect(above.map((p) => p.y)).toEqual([47, 47]);
    // Crossing the corner keeps the vertical face at 230 MHz and both flat levels.
    const across = clipLimitLineToWindow(step, 229.999, 230.001);
    expect(across.map((p) => [p.x, p.y])).toEqual([[across[0].x, 40], [230, 40], [230, 47], [across[3].x, 47]]);
  });

  test('the window is a parameter of the dataset builder, and omitted means untrimmed', () => {
    const defs = { a: makeLimitDef({ label: 'Rise', data: rise }) };
    expect(buildActiveChartLimitDatasets(defs, () => true)[0].data).toBe(rise);
    expect(buildActiveChartLimitDatasets(defs, () => true, null)[0].data).toBe(rise);
    const trimmed = buildActiveChartLimitDatasets(defs, () => true, { xMin: 70, xMax: 70.5 })[0].data;
    expect(trimmed).toHaveLength(2);
    expect(trimmed[0].x).toBeGreaterThan(69.9);
    expect(trimmed[1].x).toBeLessThan(70.6);
  });
});

describe('buildActiveChartLimitDatasets', () => {
  test('maps each definition key to a dataset with label, data, borderColor passthrough', () => {
    const defs = {
      a: makeLimitDef({ label: 'Limit A', data: [{ x: 10, y: 20 }], color: '#ff0000' }),
      b: makeLimitDef({ label: 'Limit B', data: [{ x: 30, y: 40 }], color: '#00ff00' }),
    };
    const result = buildActiveChartLimitDatasets(defs, () => true);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ label: 'Limit A', data: [{ x: 10, y: 20 }], borderColor: '#ff0000' });
    expect(result[1]).toMatchObject({ label: 'Limit B', data: [{ x: 30, y: 40 }], borderColor: '#00ff00' });
  });

  test('default dashType (omitted) resolves to dashed [5,5]; explicit dotted to [2,3]; unknown dashType falls back to [5,5]', () => {
    const defs = {
      defaultDash: makeLimitDef({ label: 'L1' }),
      dottedDash: makeLimitDef({ label: 'L2', dashType: 'dotted' }),
      unknownDash: makeLimitDef({ label: 'L3', dashType: 'weird' }),
    };
    const result = buildActiveChartLimitDatasets(defs, () => true);

    expect(result[0].borderDash).toEqual([5, 5]);
    expect(result[1].borderDash).toEqual([2, 3]);
    expect(result[2].borderDash).toEqual([5, 5]);
  });

  test('default thickness (omitted) becomes borderWidth 2; explicit thickness passed through', () => {
    const defs = {
      noThickness: makeLimitDef({ label: 'A' }),
      withThickness: makeLimitDef({ label: 'B', thickness: 7 }),
    };
    const result = buildActiveChartLimitDatasets(defs, () => true);

    expect(result[0].borderWidth).toBe(2);
    expect(result[1].borderWidth).toBe(7);
  });

  test('hidden = !isEnabled(key), and callback receives correct key', () => {
    const defs = { on: makeLimitDef({ label: 'Enabled' }), off: makeLimitDef({ label: 'Disabled' }) };
    const isEnabledMock = vi.fn((key: string) => key === 'on');

    const result = buildActiveChartLimitDatasets(defs, isEnabledMock);

    expect(result[0].hidden).toBe(false);
    expect(result[1].hidden).toBe(true);
    expect(isEnabledMock).toHaveBeenCalledTimes(2);
    expect(isEnabledMock).toHaveBeenCalledWith('on');
    expect(isEnabledMock).toHaveBeenCalledWith('off');
  });

  test('order is always 1000, pointRadius always 0, fill always false', () => {
    const defs = { x: makeLimitDef({ label: 'X', data: [{ x: 1, y: 1 }] }), y: makeLimitDef({ label: 'Y' }) };
    const result = buildActiveChartLimitDatasets(defs, () => true);

    result.forEach((ds) => {
      expect(ds.order).toBe(1000);
      expect(ds.pointRadius).toBe(0);
      expect(ds.fill).toBe(false);
    });
  });

  test('empty limitDefinitions object -> empty array', () => {
    expect(buildActiveChartLimitDatasets({}, () => true)).toEqual([]);
  });
});

describe('toggleChartMarker', () => {
  function makeMarkers(): RecordedMarker[] {
    return [
      { trace: 'Trace A', freq: 100, amp: -20 },
      { trace: 'Trace B', freq: 200, amp: -30 },
    ];
  }

  test('clicking a trace point with no existing marker adds one', () => {
    const result = toggleChartMarker(makeMarkers(), false, 'Trace C', 300, -40);
    expect(result).toHaveLength(3);
    expect(result[2]).toEqual({ trace: 'Trace C', freq: 300, amp: -40 });
  });

  test('clicking a trace point that already has a marker removes it', () => {
    const result = toggleChartMarker(makeMarkers(), false, 'Trace A', 100, -20);
    expect(result).toEqual([{ trace: 'Trace B', freq: 200, amp: -30 }]);
  });

  test('clicking the marker overlay dataset on an existing marker removes it', () => {
    const result = toggleChartMarker(makeMarkers(), true, 'User Selected Flags', 200, -30);
    expect(result).toEqual([{ trace: 'Trace A', freq: 100, amp: -20 }]);
  });

  test('clicking the marker overlay dataset with no match is a no-op (same array)', () => {
    const markers = makeMarkers();
    const result = toggleChartMarker(markers, true, 'User Selected Flags', 999, 999);
    expect(result).toBe(markers);
  });

  test('does not mutate the input array', () => {
    const markers = makeMarkers();
    const before = JSON.stringify(markers);
    toggleChartMarker(markers, false, 'Trace A', 100, -20);
    expect(JSON.stringify(markers)).toBe(before);
  });

  test('empty markers list -> adds first marker', () => {
    expect(toggleChartMarker([], false, 'Trace A', 10, -5)).toEqual([{ trace: 'Trace A', freq: 10, amp: -5 }]);
  });
});

describe('buildMarkerDataset', () => {
  const markers = [
    { trace: 'a', freq: 100, amp: 5 },
    { trace: 'b', freq: 200, amp: 10 },
  ];

  test('returns object with correct label and type', () => {
    const result = buildMarkerDataset(markers, '#ff0000', 'circle');
    expect(result.label).toBe('User Selected Flags');
    expect(result.type).toBe('scatter');
    expect(result.showLine).toBe(false);
  });

  test('maps freq/amp to x/y in data array', () => {
    const result = buildMarkerDataset(markers, '#0000ff', 'rect');
    expect(result.data).toEqual([
      { x: 100, y: 5 },
      { x: 200, y: 10 },
    ]);
  });

  test('passes through pointStyle and color', () => {
    const result = buildMarkerDataset([], '#abc123', 'triangle');
    expect(result.pointStyle).toBe('triangle');
    expect(result.pointBorderColor).toBe('#abc123');
    expect(result.borderColor).toBe('#abc123');
  });

  test('has correct constant styling values', () => {
    const result = buildMarkerDataset([], '#000', 'cross');
    expect(result.pointRadius).toBe(8);
    expect(result.pointHoverRadius).toBe(10);
    expect(result.backgroundColor).toBe('rgba(0,0,0,0)');
    expect(result.pointBackgroundColor).toBe('rgba(0,0,0,0)');
    expect(result.pointBorderWidth).toBe(2);
    expect(result.order).toBe(-10);
  });

  test('handles empty markers array', () => {
    const result = buildMarkerDataset([], '#fff', 'star');
    expect(result.data).toEqual([]);
  });

  test('visible: false empties the data but keeps the dataset in place', () => {
    const result = buildMarkerDataset(markers, '#ff0000', 'circle', false);
    expect(result.data).toEqual([]);
    expect(result.label).toBe('User Selected Flags');
    expect(result.order).toBe(-10);
  });

  test('visible defaults to true', () => {
    expect((buildMarkerDataset(markers, '#ff0000', 'circle').data as unknown[])).toHaveLength(2);
  });
});

describe('buildAutoPeakMarkerDataset', () => {
  const peaks = [
    { freq: 50, amp: 2 },
    { freq: 75, amp: 4 },
  ];

  test('returns object with correct label and type', () => {
    const result = buildAutoPeakMarkerDataset(peaks, true);
    expect(result.label).toBe('Auto Peak Flags');
    expect(result.type).toBe('scatter');
    expect(result.showLine).toBe(false);
    expect(result.pointStyle).toBe('triangle');
  });

  test('when enabled=true maps peaks to x/y data', () => {
    const result = buildAutoPeakMarkerDataset(peaks, true);
    expect(result.data).toEqual([
      { x: 50, y: 2 },
      { x: 75, y: 4 },
    ]);
  });

  test('when enabled=false data is an empty array', () => {
    const result = buildAutoPeakMarkerDataset(peaks, false);
    expect(result.data).toEqual([]);
  });

  test('has correct constant styling values', () => {
    const result = buildAutoPeakMarkerDataset(peaks, true);
    expect(result.pointRadius).toBe(9);
    expect(result.pointHoverRadius).toBe(11);
    expect(result.backgroundColor).toBe('rgba(239,68,68,0.25)');
    expect(result.pointBackgroundColor).toBe('rgba(239,68,68,0.25)');
    expect(result.pointBorderColor).toBe('#ef4444');
    expect(result.pointBorderWidth).toBe(2);
    expect(result.borderColor).toBe('#ef4444');
    expect(result.order).toBe(-11);
  });

  test('handles empty peaks array with enabled true', () => {
    const result = buildAutoPeakMarkerDataset([], true);
    expect(result.data).toEqual([]);
  });
});

describe('computeAutoScaleRange', () => {
  test('returns null when freqs array is empty', () => {
    expect(computeAutoScaleRange([], [])).toBeNull();
  });

  test('single point: raw extents equal and padded bounds use fallback pad', () => {
    const result = computeAutoScaleRange([100], [50]);
    expect(result).not.toBeNull();
    expect(result!.fMin).toBe(100);
    expect(result!.fMax).toBe(100);
    expect(result!.aMin).toBe(50);
    expect(result!.aMax).toBe(50);
    expect(result!.xMin).toBe(100);
    expect(result!.xMax).toBe(100);
    expect(result!.yMin).toBe(40);
    expect(result!.yMax).toBe(60);
  });

  test('multi-point: raw extents correct and padded bounds match formulas', () => {
    const freqs = [1, 10, 100];
    const amps = [-20, 0, 10];
    const result = computeAutoScaleRange(freqs, amps);
    expect(result).not.toBeNull();
    expect(result!.fMin).toBe(1);
    expect(result!.fMax).toBe(100);
    expect(result!.aMin).toBe(-20);
    expect(result!.aMax).toBe(10);

    const fRatio = Math.pow(100 / 1, 0.1);
    expect(result!.xMin).toBeCloseTo(1 / fRatio, 10);
    expect(result!.xMax).toBeCloseTo(100 * fRatio, 10);

    expect(result!.yMin).toBe(-23);
    expect(result!.yMax).toBe(13);
  });
});

describe('default viewport helpers', () => {
  test('createDefaultViewport hands out independent copies of 30-1000 / 0-80', () => {
    const a = createDefaultViewport();
    expect(a).toEqual({ xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    a.xMax = 6000;
    expect(createDefaultViewport()).toEqual(DEFAULT_VIEWPORT);
    expect(DEFAULT_VIEWPORT.xMax).toBe(1000);
  });

  test('sanitizeViewport falls back per field and repairs degenerate extents', () => {
    expect(sanitizeViewport(null)).toEqual(DEFAULT_VIEWPORT);
    // Blank/NaN input (empty number box) keeps the factory value for that field only.
    expect(sanitizeViewport({ xMin: NaN, xMax: 3000, yMin: 5, yMax: 95 })).toEqual({
      xMin: 30, xMax: 3000, yMin: 5, yMax: 95,
    });
    // Log x axis: a non-positive minimum renders nothing, so reject it.
    expect(sanitizeViewport({ xMin: 0, xMax: 500, yMin: 0, yMax: 80 }).xMin).toBe(30);
    // Reversed / zero-width extents get widened rather than blanking the chart.
    expect(sanitizeViewport({ xMin: 2000, xMax: 500, yMin: 0, yMax: 80 }).xMax).toBe(4000);
    expect(sanitizeViewport({ xMin: 30, xMax: 1000, yMin: 50, yMax: 50 }).yMax).toBe(60);
  });
});
