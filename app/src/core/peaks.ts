// Pure exceedance-peak detection. No DOM, no state.
// Extracted verbatim from the Web Worker scope of graph_viewer.html.

import type { Peak, ImportedLimitDef } from '../types/chart';

/** DO-160 table inlined in the worker's peak scan ({f: MHz, v: dBµV}). */
const DO160_LIMIT_PTS: ReadonlyArray<{ f: number; v: number }> = [
  { f: 0.15, v: 45.1 }, { f: 2.0, v: 40.0 }, { f: 2.000001, v: 30.0 }, { f: 25.0, v: 25.0 }, { f: 25.000001, v: 25.0 },
  { f: 30.0, v: 26.3 }, { f: 30.000001, v: 36.3 }, { f: 108.0, v: 45.1 }, { f: 108.000001, v: 25.0 }, { f: 152.0, v: 27.0 },
  { f: 152.000001, v: 47.515 }, { f: 320.0, v: 52.677 }, { f: 320.000001, v: 37.7 }, { f: 340.0, v: 38.1 },
  { f: 340.000001, v: 53.097 }, { f: 960.0, v: 60.294 }, { f: 960.000001, v: 45.3 }, { f: 1215.0, v: 47.0 },
  { f: 1215.000001, v: 61.927 }, { f: 1525.0, v: 63.503 }, { f: 1525.000001, v: 48.5 }, { f: 1680.0, v: 49.2 },
  { f: 1680.000001, v: 64.174 }, { f: 5020.0, v: 71.764 }, { f: 5020.000001, v: 56.8 }, { f: 5100.0, v: 56.9 },
  { f: 5100.000001, v: 71.873 }, { f: 6000.0, v: 73.0 },
];

export interface PeakTraceInput {
  id: string;
  freqs: ArrayLike<number>;
  amps: ArrayLike<number>;
}

interface PolyResolver {
  /** Polyline anchor frequencies, copied once so the scan never touches the objects. */
  pf: Float64Array;
  /** Per segment: limit = segA[j] + segB[j] * log10(f), precomputed once per scan. */
  segA: Float64Array;
  segB: Float64Array;
  /** Per segment: lowest possible limit value on that segment = min(endpoint levels).
   *  A sample at or below it cannot exceed the limit, so the log can be skipped. */
  segMin: Float64Array;
  sorted: boolean;
  at: number;
}

interface StepResolver {
  stepAt: number;
  below: number;
  above: number;
}

type LimitResolver = PolyResolver | StepResolver;

/** log10 of every polyline frequency, computed once per scan. */
function logFreqs(points: ArrayLike<{ f: number }>): Float64Array {
  const out = new Float64Array(points.length);
  for (let i = 0; i < points.length; i++) out[i] = Math.log10(points[i].f);
  return out;
}

/** A polyline whose f values never decrease can share a segment cursor across samples. */
function isAscendingFreq(points: ArrayLike<{ f: number }>): boolean {
  for (let i = 1; i < points.length; i++) {
    if (points[i].f < points[i - 1].f) return false;
  }
  return true;
}

/**
 * Flatten a limit polyline into per-segment coefficients so the per-sample lookup is
 * one multiply-add instead of a division plus five property reads. A degenerate
 * (vertical, |Δf| < 1e-6) segment keeps the larger value; a segment whose ends carry
 * the same dB value is constant and stores slope 0, which lets the scan skip the
 * `Math.log10` call entirely for that segment.
 */
function polyResolver(points: ArrayLike<{ f: number; v: number }>): PolyResolver {
  const n = points.length;
  const pf = new Float64Array(n);
  for (let i = 0; i < n; i++) pf[i] = points[i].f;
  const lf = logFreqs(points);
  const segA = new Float64Array(n - 1);
  const segB = new Float64Array(n - 1);
  const segMin = new Float64Array(n - 1);
  for (let j = 0; j < n - 1; j++) {
    const v1 = points[j].v;
    const v2 = points[j + 1].v;
    if (Math.abs(pf[j + 1] - pf[j]) < 1e-6) {
      segA[j] = Math.max(v1, v2);
      segMin[j] = Math.max(v1, v2);
      continue;
    }
    const b = (v2 - v1) / (lf[j + 1] - lf[j]);
    if (b === 0) {
      segA[j] = v1;
      segMin[j] = Math.min(v1, v2);
      continue;
    }
    segB[j] = b;
    segA[j] = v1 - b * lf[j];
    segMin[j] = Math.min(v1, v2);
  }
  return { pf, segA, segB, segMin, sorted: isAscendingFreq(points), at: 0 };
}

/**
 * Resolve the active limits once per scan rather than once per sample: a supplied
 * polyline is authoritative (imported lines, copies and locally shifted built-in
 * lines draw those same points), the built-in tables are fallbacks. Keys that match
 * nothing contribute no limit, exactly as when their limit stayed Infinity.
 * Mirrors `limitResolvers` in the graph_viewer.html worker.
 */
function limitResolvers(
  activeLimitKeys: string[],
  customLimitsData?: Record<string, Array<{ f: number; v: number }>>,
): LimitResolver[] {
  const resolvers: LimitResolver[] = [];
  for (let k = 0; k < activeLimitKeys.length; k++) {
    const key = activeLimitKeys[k];
    const supplied = customLimitsData && customLimitsData[key];
    if (supplied && supplied.length > 0) {
      resolvers.push(polyResolver(supplied));
    } else if (key.includes('cispr11-a-3m')) {
      resolvers.push({ stepAt: 230, below: 50, above: 57 });
    } else if (key.includes('cispr11-b-3m')) {
      resolvers.push({ stepAt: 230, below: 40, above: 47 });
    } else if (key.includes('do160')) {
      resolvers.push(polyResolver(DO160_LIMIT_PTS));
    }
  }
  return resolvers;
}

/**
 * Detect local-maximum exceedances of the active limits within a trace. A sample
 * qualifies when it is above the safest (lowest) active limit at its frequency and
 * is the maximum over a ±40-sample neighborhood. `customLimitsData` supplies
 * imported-limit polylines keyed by limit key ({f, v} points).
 */
export function calculatePeaksForTrace(
  trace: PeakTraceInput,
  activeLimitKeys: string[],
  customLimitsData?: Record<string, Array<{ f: number; v: number }>>,
): Peak[] {
  const freqs = trace.freqs;
  const amps = trace.amps;
  const peaks: Peak[] = [];
  const neighborhood = 40;
  const resolvers = limitResolvers(activeLimitKeys, customLimitsData);

  // Sliding-window maximum over ±neighborhood samples. The old check compared every
  // sample against all 81 neighbours (O(neighborhood) per exceeding sample), which
  // dominated on dense traces. A monotonic index deque answers the same question in
  // O(1) amortised: it is advanced only when a sample exceeds its limit, holds at
  // most 2*neighborhood+1 indices, and its head is always the window maximum.
  // The ring is allocated on first use so a trace that never exceeds a limit pays
  // nothing for the gate.
  const dqMask = 127; // ring of 128 slots (≥ 2 * neighborhood + 1), power of two so & wraps
  let deque: Int32Array | null = null;
  let dqVal: Float64Array | null = null;
  let dqHead = 0;
  let dqCount = 0;
  let dqRight = -1;
  // log10(f) is needed only for sloped polyline segments, and only once per
  // sample no matter how many limits are active (the old scan took it once per limit).
  let logFreqVal = 0;
  let logReady = false;

  for (let i = neighborhood; i < freqs.length - neighborhood; i++) {
    const ampVal = amps[i];
    const freqVal = freqs[i];
    logReady = false;

    let safestLimit = Infinity;
    for (let r = 0; r < resolvers.length; r++) {
      const res = resolvers[r];
      let limitVal = Infinity;
      if ('pf' in res) {
        const pf = res.pf;
        const last = pf.length - 1;
        let seg = -1;
        if (res.sorted) {
          let p = res.at;
          if (freqVal < pf[p]) p = 0;
          while (p < last && freqVal > pf[p + 1]) p++;
          res.at = p;
          if (p < last && freqVal >= pf[p] && freqVal <= pf[p + 1]) seg = p;
        } else if (freqVal >= pf[0] && freqVal <= pf[last]) {
          // A hand-edited / unsorted import keeps the full segment scan.
          for (let j = 0; j < last; j++) {
            if (freqVal >= pf[j] && freqVal <= pf[j + 1]) {
              seg = j;
              break;
            }
          }
        }
        if (seg >= 0) {
          const minLimit = res.segMin[seg];
          if (ampVal <= minLimit) {
            // Cheap bound: the limit on this segment never drops below its lower
            // endpoint, so a sample at or below that endpoint cannot exceed it.
            // Skip the interpolation (and its log10) entirely.
            limitVal = Infinity;
          } else {
            const b = res.segB[seg];
            if (b === 0) limitVal = res.segA[seg];
            else {
              if (!logReady) {
                logFreqVal = Math.log10(freqVal);
                logReady = true;
              }
              limitVal = res.segA[seg] + b * logFreqVal;
            }
          }
        }
      } else {
        limitVal = freqVal <= res.stepAt ? res.below : res.above;
      }
      if (limitVal < safestLimit) safestLimit = limitVal;
    }

    if (ampVal > safestLimit) {
      // Cheap reject first: on noisy traces one of the direct neighbours is higher,
      // which is the case the old 81-sample scan hit on its first comparison anyway.
      if (amps[i - 1] > ampVal || amps[i + 1] > ampVal) continue;
      if (deque === null || dqVal === null) {
        deque = new Int32Array(dqMask + 1);
        dqVal = new Float64Array(dqMask + 1);
      }
      // Extend the deque to the window's right edge (i + neighborhood).
      const winHi = i + neighborhood;
      while (dqRight < winHi) {
        dqRight++;
        const raw = amps[dqRight];
        // A malformed (NaN) amplitude never wins a comparison, exactly like the old
        // neighbour scan where `amps[i + w] > ampVal` was false for it.
        const v = raw === raw ? raw : -Infinity;
        while (dqCount > 0 && dqVal[(dqHead + dqCount - 1) & dqMask] <= v) dqCount--;
        deque[(dqHead + dqCount) & dqMask] = dqRight;
        dqVal[(dqHead + dqCount) & dqMask] = v;
        dqCount++;
        // Drop the index that just fell out of the window's left edge.
        const winLo = dqRight - 2 * neighborhood;
        while (dqCount > 0 && deque[dqHead] < winLo) {
          dqHead = (dqHead + 1) & dqMask;
          dqCount--;
        }
      }
      // No sample in the window may be strictly higher than this one.
      if (dqVal[dqHead] <= ampVal) {
        peaks.push({ trace: trace.id, freq: freqVal, amp: ampVal, limitVal: safestLimit, margin: ampVal - safestLimit });
        i += neighborhood;
      }
    }
  }
  return peaks;
}

export interface PrintPeak {
  freq: number;
  amp: number;
  limitVal: number;
  margin: number;
}

/**
 * Peak detection for the printable report: every sample that exceeds a *checked*
 * limit's interpolated value at that frequency (no local-max/neighborhood gate,
 * unlike `calculatePeaksForTrace` — this is the print path's own simpler
 * algorithm, ported verbatim). `limitsData` values carry an {x,y} polyline
 * (imported-limit shape), not the {f,v} standards table.
 */
export function calculatePeaksForPrint(
  traceData: { freqs?: ArrayLike<number> | null; amps?: ArrayLike<number> | null },
  limitsData: Record<string, ImportedLimitDef>,
  limitCheckState: Record<string, boolean>,
): PrintPeak[] {
  const peaks: PrintPeak[] = [];
  const freqs = traceData.freqs;
  const amps = traceData.amps;
  if (!freqs || !amps || freqs.length === 0) return peaks;

  Object.keys(limitsData).forEach((key) => {
    const limit = limitsData[key];
    if (!limitCheckState[key]) return;
    const limData = limit.data;
    if (!limData || limData.length === 0) return;

    for (let i = 0; i < freqs.length; i++) {
      const f = freqs[i];
      const a = amps[i];
      let limVal: number | null = null;
      for (let j = 0; j < limData.length; j++) {
        if (limData[j].x >= f) {
          if (j === 0) {
            limVal = limData[j].y;
            break;
          }
          const prev = limData[j - 1];
          const next = limData[j];
          const t = (f - prev.x) / (next.x - prev.x);
          limVal = prev.y + t * (next.y - prev.y);
          break;
        }
      }
      if (limVal !== null && a > limVal) {
        peaks.push({ freq: f, amp: a, limitVal: limVal, margin: a - limVal });
      }
    }
  });
  return peaks;
}
