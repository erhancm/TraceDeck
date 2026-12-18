import { describe, test, expect } from 'vitest';
import {
  computeTileFigure,
  drawTileFigure,
  tileAxisLabel,
  tileSeriesStyle,
  tileSeriesDropDb,
  tileLogTicks,
  tileNiceStep,
  tileUsesLogX,
  tileLegendBackground,
  decimateTileSeries,
  TILE_LEGEND_COLOURS,
} from '../src/chart/tile-style';

// The renderer's contract is TILE's own export of the DO160D `[H]` graph: log X labelled
// 30.00M … 6.00G, Y 0–80 every 5, red solid `Limit`, magenta dashed `Limit -2dB`, dark blue
// `Emission`, a cream legend column at the box the record stores. These tests pin the parts of
// that look that can be checked without a canvas.

describe('TILE axis labels and styles', () => {
  test('labels read the way TILE prints them', () => {
    expect(tileAxisLabel(30e6)).toBe('30.00M');
    expect(tileAxisLabel(100e6)).toBe('100.00M');
    expect(tileAxisLabel(1e9)).toBe('1.00G');
    expect(tileAxisLabel(6e9)).toBe('6.00G');
    expect(tileAxisLabel(2e8)).toBe('200.00M');
  });

  test('a spectrum sweep is a log axis; a notch window is not', () => {
    expect(tileUsesLogX(30e6, 6e9)).toBe(true);
    // 30 MHz – 1 GHz is how TILE draws the CISPR 14 graphs (labelled 30.00M, 100.00M, 1.00G),
    // so a 33× span is log even though it is under two decades.
    expect(tileUsesLogX(30e6, 1e9)).toBe(true);
    expect(tileUsesLogX(90e6, 160e6)).toBe(false);
    expect(tileUsesLogX(1500e6, 1700e6)).toBe(false);
  });

  test('tick steps scale to the range they are for', () => {
    // The bug this locks: a fixed candidate list answered "100" for a 70 MHz span — one tick
    // every 100 Hz, 700 001 of them, which painted the plot area solid grey.
    expect(tileNiceStep(70e6, 8)).toBe(10e6);
    expect(tileNiceStep(3.5e6, 8)).toBe(500e3);
    expect(tileNiceStep(80)).toBe(5);
    expect(tileNiceStep(65)).toBe(5);
  });

  test('series styles come from the caption the record stores', () => {
    expect(tileSeriesStyle('Limit')).toEqual({ color: '#FF0000', dash: [], width: 1 });
    expect(tileSeriesStyle('Limit -2dB').color).toBe('#FF00FF');
    expect(tileSeriesStyle('Limit -2dB').dash.length).toBeGreaterThan(0);
    expect(tileSeriesStyle('Emission').color).toBe('#000080');
    // TILE's own legend colours for the CISPR 14 captions, from its stored render.
    expect(tileSeriesStyle('Suspects').color).toBe('#0000FF');
    expect(tileSeriesStyle('Result PK').color).toBe('#000000');
    expect(tileSeriesStyle('Something else').color).toBe('#000080');
    expect(tileSeriesDropDb('Limit -2dB')).toBe(2);
    expect(tileSeriesDropDb('Limit')).toBeNull();
  });

  test('only the two colours the controlled diff pinned are resolved', () => {
    expect(tileLegendBackground(19)).toBe('#FFFBF0');
    expect(tileLegendBackground(9)).toBe('#F4F7FC');
    expect(tileLegendBackground(7)).toBeUndefined();
    expect(TILE_LEGEND_COLOURS[19]).toBe('#FFFBF0');
  });
});

describe('TILE grid', () => {
  test('decades are majors, 2…9 are minors, and both ends are labelled', () => {
    const width = 1000;
    const toPos = (hz: number) => ((Math.log10(hz) - Math.log10(30e6)) / (Math.log10(6e9) - Math.log10(30e6))) * width;
    const ticks = tileLogTicks(30e6, 6e9, toPos);
    const labels = ticks.filter((t) => t.label).map((t) => t.label);
    expect(labels).toEqual(['30.00M', '100.00M', '1.00G', '6.00G']);
    // Nine gridlines per decade (1…9), and the two ends do not double up with a decade.
    expect(ticks.filter((t) => t.major).map((t) => t.label)).toEqual(['30.00M', '100.00M', '1.00G', '6.00G']);
    expect(ticks.some((t) => !t.major && Math.abs(t.value - 40e6) < 1)).toBe(true);
    expect(ticks.some((t) => !t.major && Math.abs(t.value - 2e9) < 1)).toBe(true);
  });
});

describe('decimation', () => {
  test('each column keeps its minimum and maximum', () => {
    const points = [
      { x: 0, y: 5 }, { x: 0.1, y: 9 }, { x: 0.2, y: 3 },
      { x: 1.0, y: 7 }, { x: 1.1, y: 1 },
      { x: 2.0, y: 4 },
    ];
    const runs = decimateTileSeries(points, (x) => Math.floor(x), 4);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual([0, 3, 0, 9, 1, 1, 1, 7, 2, 4, 2, 4]);
  });

  test('a gap in the data breaks the run instead of drawing across it', () => {
    const points = [{ x: 0, y: 1 }, { x: 1, y: 1 }, { x: 3, y: 1 }];
    const runs = decimateTileSeries(points, (x) => Math.floor(x), 5);
    expect(runs).toHaveLength(2);
  });

  test('samples outside the axis are dropped, not clamped to the edge', () => {
    const points = [{ x: -5, y: 40 }, { x: 1, y: 1 }, { x: 99, y: 40 }];
    const runs = decimateTileSeries(points, (x) => (x < 0 || x > 4 ? -1 : Math.floor(x)), 5);
    expect(runs).toEqual([[1, 1, 1, 1]]);
  });

  // The regression this locks: the preview's limit line was missing its horizontal runs. A limit
  // is a staircase of breakpoints — the CISPR 11 Class B one below is four points for the whole
  // 30 MHz – 1 GHz sweep — so decimating it sample by sample kept only the two columns its
  // breakpoints land in, and the graph drew the step at 230 MHz and nothing either side of it.
  const STAIRCASE = [
    { x: 0, y: 40 }, { x: 50, y: 40 }, { x: 50.0000001, y: 47 }, { x: 100, y: 47 },
  ];
  // A hundred columns per unit of x, so the breakpoints land on columns 0, 500, 500 and 1000.
  const toColumn = (x: number) => x * 10;

  test('a joined line is drawn as its segments — the flat runs of a limit included', () => {
    const runs = decimateTileSeries(STAIRCASE, toColumn, 1000, true);
    expect(runs).toHaveLength(1);
    // Every column from the left end to the right one, as `[min, max]` per column: flat at
    // 40 dBµV up to the band edge, one column of step at 230 MHz, flat at 47 past it — the last
    // column, because the line runs on past the frame and is clipped there.
    const heights = new Map<number, [number, number]>();
    for (let i = 0; i < runs[0].length; i += 4) heights.set(runs[0][i], [runs[0][i + 1], runs[0][i + 3]]);
    expect(heights.size).toBe(1000);
    expect(heights.get(0)).toEqual([40, 40]);
    expect(heights.get(499)).toEqual([40, 40]);
    expect(heights.get(500)).toEqual([40, 47]);
    expect(heights.get(501)).toEqual([47, 47]);
    expect(heights.get(999)).toEqual([47, 47]);
  });

  test('a sweep keeps its jump — the same points decimated sample by sample', () => {
    const runs = decimateTileSeries(STAIRCASE, toColumn, 1000);
    // Two columns and no line between them: the flat runs are what a sweep's decimation drops,
    // which is why a limit has to say it is one continuous line.
    expect(runs.map((run) => run[0])).toEqual([0, 500]);
    expect(runs[1]).toEqual([500, 40, 500, 47]);
  });
});

/** A 2D context that records what it was asked to do, for the drawing smoke test. */
function stubContext() {
  const calls: string[] = [];
  const record = (name: string) => (...args: unknown[]) => { calls.push(name + '(' + args.length + ')'); };
  const ctx = {
    calls,
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '', textBaseline: '',
    save: record('save'), restore: record('restore'), fillRect: record('fillRect'),
    strokeRect: record('strokeRect'), beginPath: record('beginPath'), moveTo: record('moveTo'),
    lineTo: record('lineTo'), stroke: record('stroke'), fill: record('fill'),
    fillText: (...args: unknown[]) => { calls.push('fillText:' + String(args[0])); },
    rect: record('rect'), clip: record('clip'), setLineDash: record('setLineDash'),
    translate: record('translate'), rotate: record('rotate'),
  };
  return ctx as unknown as CanvasRenderingContext2D & { calls: string[] };
}

describe('computeTileFigure', () => {
  // The geometry the DO160D `[H]` record stores: axes 30 MHz – 6 GHz, Y to 80, plotting area
  // 60/10/18/70 %, legend 60/37/18/13 % (the owner's own Legend Left = 37 % save).
  const spec = {
    width: 1600,
    height: 1200,
    caption: 'DO160D Radiated emissions [H]',
    subtitle: 'Horizontal polarization',
    xMinHz: 30e6,
    xMaxHz: 6e9,
    yMax: 80,
    plotBox: { height: 60, left: 10, top: 18, width: 70 },
    legendBox: { height: 60, left: 37, top: 18, width: 13 },
    legendBackground: '#F4F7FC',
    xTitle: 'Frequency MHz',
    yTitle: 'Amplitude (dBuV)',
    series: [
      { caption: 'Limit', lines: [[{ x: 30, y: 36 }, { x: 108, y: 45.1 }, { x: 6000, y: 73 }]] },
      { caption: 'Limit -2dB', lines: [[{ x: 30, y: 34 }, { x: 108, y: 43.1 }, { x: 6000, y: 71 }]] },
      {
        caption: 'Emission',
        lines: [
          [{ x: 30, y: 8 }, { x: 100, y: 12 }, { x: 1000, y: 40 }],
          [{ x: 30, y: 5 }, { x: 100, y: 9 }, { x: 1000, y: 38 }],
        ],
      },
    ],
  };

  test('the boxes land on the percentages the record stores', () => {
    const f = computeTileFigure(spec);
    expect(f.plot.x).toBe(160);
    expect(f.plot.width).toBe(1120);
    expect(f.plot.y).toBe(216);
    expect(f.plot.height).toBe(720);
    expect(f.legend.x).toBe(592);
    expect(f.legend.width).toBe(208);
  });

  test('the axes are the ones the record stores, and the ends are labelled as TILE prints them', () => {
    const f = computeTileFigure(spec);
    expect(f.logX).toBe(true);
    expect(f.xMinHz).toBe(30e6);
    expect(f.xMaxHz).toBe(6e9);
    expect(f.yMin).toBe(0);
    expect(f.yMax).toBe(80);
    expect(f.xTicks.filter((t) => t.label).map((t) => t.label))
      .toEqual(['30.00M', '100.00M', '1.00G', '6.00G']);
    // 0, 5, … 80 — one decimal, as both of TILE's own renders label them, and the origin bare.
    expect(f.yTicks.map((t) => t.label)).toEqual(
      ['0', '5.0', '10.0', '15.0', '20.0', '25.0', '30.0', '35.0', '40.0', '45.0', '50.0', '55.0',
        '60.0', '65.0', '70.0', '75.0', '80.0'],
    );
  });

  test('every curve is decimated into the plot and keeps its TILE colour', () => {
    const f = computeTileFigure(spec);
    expect(f.series.map((s) => s.caption)).toEqual(['Limit', 'Limit -2dB', 'Emission']);
    expect(f.series.map((s) => s.color)).toEqual(['#FF0000', '#FF00FF', '#000080']);
    expect(f.series[2].curveCount).toBe(2);
    for (const s of f.series) {
      const xs = s.path.filter((_, i) => i % 2 === 0).filter((v) => Number.isFinite(v));
      const ys = s.path.filter((_, i) => i % 2 === 1).filter((v) => Number.isFinite(v));
      expect(xs.length).toBeGreaterThan(4);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(f.plot.x);
      expect(Math.max(...xs)).toBeLessThanOrEqual(f.plot.x + f.plot.width);
      expect(Math.min(...ys)).toBeGreaterThanOrEqual(f.plot.y - 1);
      expect(Math.max(...ys)).toBeLessThanOrEqual(f.plot.y + f.plot.height + 1);
    }
  });

  test('a limit line is one line across the plot, not a dot per breakpoint', () => {
    // The CISPR 11 Class B limit of the `01 - Sample A` fixture: four points, two flat runs and
    // the 40 → 47 dBµV step at 230 MHz, on the graph's own 30 MHz – 1 GHz axis.
    const f = computeTileFigure({
      width: 1600, height: 1200, caption: 'EN55014-1 Radiated Emissions',
      xMinHz: 30e6, xMaxHz: 1e9, yMax: 70,
      series: [{
        caption: 'Limit',
        continuous: true,
        lines: [[{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230.0000001, y: 47 }, { x: 1000, y: 47 }]],
      }],
    });
    const limit = f.series[0];
    const y40 = f.plot.y + f.plot.height - ((40 - f.yMin) / (f.yMax - f.yMin)) * f.plot.height;
    const flat: number[] = [];
    for (let i = 0; i < limit.path.length; i += 2) {
      if (Math.abs(limit.path[i + 1] - y40) < 0.5) flat.push(limit.path[i]);
    }
    // A vertex at each end of every column the run crosses: 30 → 230 MHz is 650 of the plot's
    // 1120 columns, and the figure this used to draw had one dot in the whole run.
    expect(flat.length).toBeGreaterThan(1200);
    expect(Math.min(...flat)).toBe(f.plot.x);
    expect(Math.max(...flat)).toBeGreaterThan(f.plot.x + f.plot.width * 0.55);
    // And the step at the band edge is drawn, at the column 230 MHz lands in.
    const stepped = limit.path.filter((v, i) => i % 2 === 1 && Math.abs(v - y40) > 1);
    expect(stepped.length).toBeGreaterThanOrEqual(2);
  });

  test('the legend entries are spread down the legend box, in legend order', () => {
    const f = computeTileFigure(spec);
    expect(f.legendEntries.map((e) => e.caption)).toEqual(['Limit', 'Limit -2dB', 'Emission']);
    const [a, b, c] = f.legendEntries.map((e) => e.y);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
    expect(a).toBeGreaterThanOrEqual(f.legend.y);
    expect(c).toBeLessThanOrEqual(f.legend.y + f.legend.height);
  });

  test('a graph whose record gives no axes falls back to the curves themselves', () => {
    const f = computeTileFigure({
      width: 1200, height: 900, caption: 'Derived',
      series: [{ caption: 'Emission', lines: [[{ x: 90, y: 20 }, { x: 160, y: 45 }]] }],
    });
    expect(f.logX).toBe(false);
    expect(f.xMinHz).toBe(90e6);
    expect(f.xMaxHz).toBe(160e6);
    expect(f.yMax).toBeGreaterThanOrEqual(45);
    expect(f.plot.width).toBeGreaterThan(0);
  });

  test('a derived log axis starts and stops where the curves do, not at a decade', () => {
    // TILE's own render of the CISPR 14 file labels its left end 30.00M, not 10.00M: a sweep
    // that starts at 30 MHz is drawn from 30 MHz, so the fallback does not round the range out.
    const f = computeTileFigure({
      width: 1600, height: 1200, caption: 'CISPR 14 sweep',
      series: [{ caption: 'Suspects', lines: [[{ x: 30, y: 20 }, { x: 1000, y: 42 }]] }],
    });
    expect(f.logX).toBe(true);
    expect(f.xMinHz).toBe(30e6);
    expect(f.xMaxHz).toBe(1e9);
    const labels = f.xTicks.filter((t) => t.label).map((t) => t.label);
    expect(labels[0]).toBe('30.00M');
    expect(labels[labels.length - 1]).toBe('1.00G');
  });

  test('a dense axis is a grid, not a grey slab', () => {
    // A wide linear sweep and a narrow one: what matters is that neither explodes into
    // hundreds of thousands of ticks (which is what painted the plot area grey).
    const wide = computeTileFigure({
      width: 1600, height: 1200, caption: 'wide', xMinHz: 30e6, xMaxHz: 6e9, yMax: 80,
      series: [{ caption: 'Emission', lines: [[{ x: 30, y: 10 }, { x: 6000, y: 50 }]] }],
    });
    const narrow = computeTileFigure({
      width: 1600, height: 1200, caption: 'narrow', xMinHz: 1500e6, xMaxHz: 1700e6, yMax: 80,
      series: [{ caption: 'Emission', lines: [[{ x: 1500, y: 10 }, { x: 1700, y: 50 }]] }],
    });
    const cispr = computeTileFigure({
      width: 1600, height: 1200, caption: 'cispr', xMinHz: 30e6, xMaxHz: 1e9, yMax: 70,
      series: [{ caption: 'Emission', lines: [[{ x: 30, y: 10 }, { x: 1000, y: 50 }]] }],
    });
    for (const f of [wide, narrow, cispr]) {
      expect(f.xTicks.length).toBeLessThan(200);
      expect(f.yTicks.length).toBeLessThan(60);
    }
    // 30 MHz – 6 GHz is log with the labels the export carries; 1.5–1.7 GHz is a linear sweep.
    expect(wide.xTicks.filter((t) => t.label).map((t) => t.label))
      .toEqual(['30.00M', '100.00M', '1.00G', '6.00G']);
    expect(narrow.logX).toBe(false);
    expect(narrow.xTicks.filter((t) => t.label).length).toBeGreaterThan(1);
    expect(cispr.logX).toBe(true);
    expect(cispr.xTicks.filter((t) => t.label).map((t) => t.label))
      .toEqual(['30.00M', '100.00M', '1.00G']);
  });

  test('drawing strokes every series and paints the legend with the record’s colour', () => {
    const ctx = stubContext();
    const f = computeTileFigure(spec);
    expect(() => drawTileFigure(ctx, f)).not.toThrow();
    expect(ctx.calls.filter((c) => c.startsWith('stroke(')).length).toBeGreaterThanOrEqual(3);
    expect(ctx.calls).toContain('fillText:Limit');
    expect(ctx.calls).toContain('fillText:Limit -2dB');
    expect(ctx.calls).toContain('fillText:Emission');
    expect(ctx.calls).toContain('fillText:Frequency MHz');
    expect(ctx.calls).toContain('fillText:Amplitude (dBuV)');
    expect(ctx.calls).toContain('fillText:DO160D Radiated emissions [H]');
    expect(ctx.calls).toContain('fillText:Horizontal polarization');
  });
});
