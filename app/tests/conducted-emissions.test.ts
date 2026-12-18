import { beforeAll, describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseTILBinary } from '../src/parsers/til';
import { resolveConductedLimit, conductedLimitPoints, conductedLimitLabel } from '../src/parsers/conducted-limits';
import { hasFixture } from './fixtures';

// The owner's conducted scan: 150 kHz–30 MHz on the N line, no load. The file stores its
// sweep and limit tables as Hz-valued doubles, which is exactly the shape the old
// "first value > 1 MHz means Hz" rule rejected below 1 MHz.
const CE_FILE = fileURLToPath(new URL('../../data/01, CE, N, No Load.TIL', import.meta.url));

describe('conducted limit resolver', () => {
  test('reads the standard, class and detector from a TILE .dat reference', () => {
    const qp = resolveConductedLimit('CISPR11 CE - QP limit - AC pwr - Class B Group 1.dat');
    expect(qp).not.toBeNull();
    expect(qp!.standard).toBe('CISPR 11');
    expect(qp!.label).toBe('CISPR 11 Class B QP (CE)');
    expect(qp!.points.map((p) => [p.f, p.v])).toEqual([
      [0.15, 66], [0.5, 56], [5, 56], [5.000001, 60], [30, 60],
    ]);

    const avg = resolveConductedLimit('CISPR32 CE - AVG limit - AC pwr - Class B Group 1.dat');
    expect(avg!.standard).toBe('CISPR 32');
    expect(avg!.label).toBe('CISPR 32 Class B AVG (CE)');
    expect(avg!.points.map((p) => [p.f, p.v])).toEqual([
      [0.15, 56], [0.5, 46], [5, 46], [5.000001, 50], [30, 50],
    ]);
  });

  test('class A and the 500 kHz step', () => {
    const a = resolveConductedLimit('CISPR 11 conducted Class A average');
    expect(a!.label).toBe('CISPR 11 Class A AVG (CE)');
    expect(a!.points.map((p) => [p.f, p.v])).toEqual([
      [0.15, 66], [0.5, 66], [0.500001, 60], [30, 60],
    ]);
    expect(conductedLimitPoints('B', 'QP').length).toBe(5);
    expect(conductedLimitLabel('EN 55011', 'B', 'QP')).toBe('EN 55011 Class B QP (CE)');
  });

  test('leaves a radiated CISPR 11 limit alone', () => {
    expect(resolveConductedLimit('CISPR11_CLASSA_GROUP1_30M1G.dat')).toBeNull();
    expect(resolveConductedLimit('CISPR 11 Class B (3m)')).toBeNull();
  });
});

describe.skipIf(!hasFixture('01, CE, N, No Load.TIL'))('the CE file parses as a conducted test', () => {
  let result!: ReturnType<typeof parseTILBinary>;
  beforeAll(() => {
    result = parseTILBinary(new Uint8Array(readFileSync(CE_FILE)));
  });

  test('the document itself says it is conducted', () => {
    expect(result.category).toBe('conducted');
  });

  test('the whole 150 kHz–30 MHz sweep is extracted, not just its 1 MHz–12 MHz slice', () => {
    const trace = result.objects.find((o) => o.name === 'cal_quickscan_pk')!;
    expect(trace).toBeTruthy();
    expect(trace.pointCount).toBeGreaterThanOrEqual(50_000);
    const points = trace.data as Array<{ x: number; y: number }>;
    expect(points[0].x).toBeCloseTo(0.15, 6);
    expect(points[points.length - 1].x).toBeCloseTo(30, 6);
    expect(trace.label).toBe('Peak detector');
  });

  test('the raw sweep keeps the same band', () => {
    const trace = result.objects.find((o) => o.name === 'raw_quickscan_pk')!;
    expect(trace.pointCount).toBe(50_005);
    const points = trace.data as Array<{ x: number; y: number }>;
    expect(points[0].x).toBeCloseTo(0.15, 6);
    expect(points[points.length - 1].x).toBeCloseTo(30, 6);
  });

  test('the embedded QP and AVG limit tables are read and named', () => {
    const qp = result.objects.find((o) => o.name === 'limit_qp')!;
    expect(qp.pointCount).toBe(5);
    expect(qp.label).toBe('CISPR 11 Class B QP (CE)');
    expect(qp.dataSource).toBe('file');
    expect((qp.data as Array<{ x: number; y: number }>).map((p) => [
      Math.round(p.x * 1e5) / 1e5, p.y,
    ])).toEqual([
      [0.15, 66], [0.5, 56], [5, 56], [5, 60], [30, 60],
    ]);

    const avg = result.objects.find((o) => o.name === 'limit_avg')!;
    expect(avg.pointCount).toBe(5);
    expect(avg.label).toBe('CISPR 32 Class B AVG (CE)');
  });

  test('the window that draws the peak sweep is found', () => {
    expect(result.windows).toContain('Results - PK');
    const graph = result.graphs!.find((g) => g.name === 'Results - PK')!;
    expect(graph).toBeTruthy();
    // The window names a transient "Peak det" handle; the parser resolves it to the sweep
    // the file actually holds, which is what the graph draws.
    expect(graph.members).toContain('cal_quickscan_pk');
  });
});
