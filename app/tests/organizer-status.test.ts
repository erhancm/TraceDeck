import { describe, expect, test } from 'vitest';
import { evaluateGraphStatus } from '../src/state/organizer-status';

const graph = (amp: number, checked = true) => ({
  id: 'g',
  name: 'G',
  traces: [{ id: 't', name: 'Trace', freqs: [100], amps: [amp], hidden: false }],
  limits: { l: { label: 'Limit 60', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } },
  limitCheckedStates: { l: checked },
}) as never;

describe('organizer-status (standalone module)', () => {
  test('judges a checked limit line', () => {
    expect(evaluateGraphStatus(graph(40))).toEqual({ status: 'pass', marginDb: 20, traceCount: 1 });
    expect(evaluateGraphStatus(graph(65))).toEqual({ status: 'fail', marginDb: 5, traceCount: 1 });
  });

  test('an unchecked limit without a test limit key is pending, not a verdict', () => {
    expect(evaluateGraphStatus(graph(40, false)).status).toBe('pending');
  });

  test('missing graph is notRun', () => {
    expect(evaluateGraphStatus(null)).toEqual({ status: 'notRun', marginDb: null, traceCount: 0 });
  });
});

// The scanner below replaced a per-point limit lookup with a prepared line and a forward
// cursor (item 045). This reference is that old lookup, written out again so the fast path
// is checked against it on point sets the original tests never reached: unsorted traces,
// staircase steps, limits that cover only part of a trace, several limit lines and NaN
// samples.
function referenceLimitAt(points: { x: number; y: number }[], f: number): number | null {
  if (f < points[0].x || f > points[points.length - 1].x) return null;
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].x <= f) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  if (found >= points.length - 1) return points[found].y;
  const a = points[found];
  const b = points[found + 1];
  if (b.x - a.x < 1e-5) return Math.max(a.y, b.y);
  const x0 = Math.log10(a.x);
  const x1 = Math.log10(b.x);
  return a.y + ((b.y - a.y) * (Math.log10(f) - x0)) / (x1 - x0);
}

function referenceStatus(graph: {
  traces: { freqs: number[]; amps: number[]; hidden?: boolean }[];
  limits: Record<string, { label: string; data: { x: number; y: number }[] }>;
  limitCheckedStates?: Record<string, boolean>;
}) {
  const pointsFor = (key: string) => graph.limits[key].data.slice().sort((a, b) => a.x - b.x);
  const keys = Object.keys(graph.limits).filter((key) => {
    const label = graph.limits[key].label.toLowerCase();
    const text = key + ' ' + label;
    if (/margin|correction|calibration|cal_|max[_-]?hold|trace/.test(text)) return false;
    return key.toLowerCase().startsWith('limit') || label.startsWith('limit');
  }).filter((key) => {
    const state = graph.limitCheckedStates && Object.prototype.hasOwnProperty.call(graph.limitCheckedStates, key)
      ? graph.limitCheckedStates[key]
      : true;
    return state === true;
  });
  const lines = keys.map(pointsFor);
  const traces = graph.traces.filter((t) => !t.hidden);
  let worst = Infinity;
  let compared = 0;
  traces.forEach((trace) => {
    for (let i = 0; i < trace.freqs.length; i++) {
      const f = trace.freqs[i];
      const amp = trace.amps[i];
      if (!Number.isFinite(f) || !Number.isFinite(amp)) continue;
      for (let l = 0; l < lines.length; l++) {
        const limit = referenceLimitAt(lines[l], f);
        if (limit === null) continue;
        const margin = limit - amp;
        if (margin < worst) worst = margin;
        compared++;
      }
    }
  });
  if (compared === 0 || worst === Infinity) return { status: 'pending', marginDb: null, traceCount: traces.length };
  return worst < 0
    ? { status: 'fail', marginDb: Math.abs(worst), traceCount: traces.length }
    : { status: 'pass', marginDb: worst, traceCount: traces.length };
}

describe('organizer-status scanner (item 045)', () => {
  test('matches the per-point lookup on unsorted, partial and stepped limits', () => {
    const stepped = [
      { x: 30, y: 66 },
      { x: 500, y: 66 },
      { x: 500.000001, y: 56 },
      { x: 1000, y: 56 },
    ];
    const sloping = [
      { x: 100, y: 70 },
      { x: 400, y: 40 },
      { x: 6000, y: 40 },
    ];
    const trace = [
      // descending run, a staircase point inside the hair, points outside the lines' domains
      900, 500.0000002, 700, 6000, 150, 400, 100, 20, 2000, 520, 300, 1000, 99.9,
    ].map((f, i) => ({ f, amp: 30 + ((i * 7) % 13) }));
    const g = {
      traces: [
        { id: 't1', name: 'T', freqs: trace.map((p) => p.f), amps: trace.map((p) => p.amp), hidden: false },
        { id: 't2', name: 'H', freqs: [200, 300], amps: [80, 80], hidden: true },
        { id: 't3', name: 'N', freqs: [NaN, 0, -5, 250], amps: [1, 2, 3, 41], hidden: false },
      ],
      limits: {
        'limit-step': { label: 'Limit step', defaultChecked: true, data: stepped },
        'limit-slope': { label: 'Limit slope', defaultChecked: true, data: sloping },
        'limit-partial': { label: 'Limit partial', defaultChecked: true, data: [{ x: 200, y: 55 }, { x: 520, y: 55 }] },
      },
      limitCheckedStates: {},
    };
    const got = evaluateGraphStatus(g as never);
    const want = referenceStatus(g);
    expect(got).toEqual(want);
    expect(got.status).toBe('fail');
    expect(got.marginDb).toBeCloseTo(want.marginDb as number, 12);
  });

  test('matches the per-point lookup on random traces and limits', () => {
    let seed = 123456789;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let round = 0; round < 30; round++) {
      const lineA = [70, 60, 55, 50, 45].map((y, i) => ({ x: 30 * Math.pow(10, i * 1.1), y }));
      const lineB = [66, 66, 56, 56].map((y, i) => ({ x: [150, 500, 500.000001, 30000][i], y }));
      const traces = [];
      for (let t = 0; t < 3; t++) {
        const n = 40 + Math.floor(rnd() * 60);
        const freqs: number[] = [];
        const amps: number[] = [];
        let f = 20 + rnd() * 200;
        for (let i = 0; i < n; i++) {
          // Mostly ascending, with occasional shuffled values.
          f *= 1 + rnd() * 0.15;
          freqs.push(rnd() < 0.1 ? 20 + rnd() * 8000 : f);
          amps.push(20 + rnd() * 60);
        }
        traces.push({ id: 't' + t, name: 'T' + t, freqs, amps, hidden: rnd() < 0.2 });
      }
      const g = {
        traces,
        limits: {
          'limit-a': { label: 'Limit A', defaultChecked: true, data: lineA },
          'limit-b': { label: 'Limit B', defaultChecked: true, data: lineB },
        },
        limitCheckedStates: { 'limit-b': round % 2 === 0 },
      };
      expect(evaluateGraphStatus(g as never)).toEqual(referenceStatus(g));
    }
  });

  test('staircase step is judged at its stricter end', () => {
    const g = {
      traces: [{ id: 't', name: 'T', freqs: [500.0000005], amps: [58], hidden: false }],
      limits: { 'limit-s': { label: 'Limit S', defaultChecked: true, data: [{ x: 30, y: 60 }, { x: 500, y: 60 }, { x: 500.000001, y: 50 }, { x: 1000, y: 50 }] } },
      limitCheckedStates: { 'limit-s': true },
    };
    expect(evaluateGraphStatus(g as never)).toEqual({ status: 'pass', marginDb: 2, traceCount: 1 });
    expect(evaluateGraphStatus(g as never)).toEqual(referenceStatus(g as never));
  });
});
