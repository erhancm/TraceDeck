// Pure signal / downsampling math. No DOM, no state, no browser APIs.
// Logic extracted verbatim from graph_viewer.html (the embedded Web Worker scope
// and main scope) — behaviour must stay bit-identical so the worker and the report
// path agree with the tested baseline.

import type { Point, AxisRange } from '../types/chart';

/**
 * Binary search for targetX in an ascending freqs array. Returns the exact index
 * on a hit, otherwise the insertion index (0..length).
 */
export function locateXIndex(freqs: ArrayLike<number>, targetX: number): number {
  let low = 0,
    high = freqs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (freqs[mid] === targetX) return mid;
    else if (freqs[mid] < targetX) low = mid + 1;
    else high = mid - 1;
  }
  return low;
}

/**
 * Min/max downsample the [xMin, xMax] viewport of a trace to ~targetPoints buckets,
 * preserving visual extremes. Returns {x, y} points ready for a chart dataset.
 *
 * Bucket edges are uniform in log10(frequency), i.e. uniform in screen width on the
 * logarithmic x-axis. Chunking by array index instead (the original behaviour) sizes
 * buckets by how many points a band holds rather than by how many pixels it occupies,
 * which starves narrow-on-screen but point-dense bands — Tile! traces are stored as
 * equal-length per-band objects, so a 2-30 MHz band holding 20k points got ~7% of the
 * budget despite occupying ~34% of the chart width.
 */
export function getViewportSample(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
  xMin: number,
  xMax: number,
  targetPoints: number,
): Point[] {
  if (!freqs || freqs.length === 0) return [];
  const idxStart = Math.max(0, locateXIndex(freqs, xMin) - 1);
  const idxEnd = Math.min(freqs.length - 1, locateXIndex(freqs, xMax) + 1);
  const count = idxEnd - idxStart + 1;

  if (count <= targetPoints) {
    const result: Point[] = [];
    for (let i = idxStart; i <= idxEnd; i++) {
      result.push({ x: freqs[i], y: amps[i] });
    }
    return result;
  }

  const fLo = freqs[idxStart];
  const fHi = freqs[idxEnd];
  const logLo = Math.log10(fLo);
  const logHi = Math.log10(fHi);
  const useLog = fLo > 0 && isFinite(logLo) && isFinite(logHi) && logHi - logLo > 1e-9;
  const chunkSize = useLog ? (logHi - logLo) / targetPoints : count / targetPoints;
  const maxBucket = targetPoints - 1;
  // Hard cap on returned points; bounds pathological (non-monotonic / NaN) input.
  const maxPoints = targetPoints * 2 + 6;
  const maxBucketPoints = maxPoints - 1; // leaves room for the trailing endpoint

  const downsampled: Point[] = [];
  downsampled.push({ x: fLo, y: amps[idxStart] });

  let bucket = -1;
  let minIdx = -1;
  let maxIdx = -1;
  const flushBucket = () => {
    if (minIdx < 0) return;
      if (downsampled.length + 2 > maxBucketPoints) {
          minIdx = -1;
          maxIdx = -1;
          return;
      }
    if (freqs[minIdx] < freqs[maxIdx]) {
      downsampled.push({ x: freqs[minIdx], y: amps[minIdx] }, { x: freqs[maxIdx], y: amps[maxIdx] });
    } else {
      downsampled.push({ x: freqs[maxIdx], y: amps[maxIdx] }, { x: freqs[minIdx], y: amps[minIdx] });
    }
    minIdx = -1;
    maxIdx = -1;
  };

  for (let i = idxStart; i <= idxEnd; i++) {
    let b = useLog
      ? Math.floor((Math.log10(freqs[i]) - logLo) / chunkSize)
      : Math.floor((i - idxStart) / chunkSize);
    if (!(b >= 0)) b = 0; // also catches NaN frequencies
    else if (b > maxBucket) b = maxBucket;

    if (b !== bucket) {
      flushBucket();
      bucket = b;
      if (downsampled.length >= maxBucketPoints) break;
      minIdx = i;
      maxIdx = i;
    } else {
      if (amps[i] < amps[minIdx]) minIdx = i;
      if (amps[i] > amps[maxIdx]) maxIdx = i;
    }
  }
  if (downsampled.length < maxBucketPoints) flushBucket();

  downsampled.push({ x: fHi, y: amps[idxEnd] });
  return downsampled;
}

/** Index arrays: 16-bit while the trace has at most 32,768 samples, 32-bit above. */
export type EnvelopeIndex = Int16Array | Int32Array;

/**
 * A trace's amplitude envelope: the trace's frequency span cut into equal slices of
 * log10(frequency) — the same slices `getViewportSample` budgets by, i.e. equal widths on
 * screen — with the index of the lowest and the highest sample in each slice, and the same
 * thing again for buckets of 2, 4, 8 … slices.
 *
 * Sampling a window then costs O(points asked for) instead of O(points in the window).
 * That is the whole point: `getViewportSample` above walks every sample in the window and
 * takes a log10 of each one to decide its bucket, so a pan/zoom frame costs
 * O(traces × points) on the worker thread — measured 5.2 ms for a single 300k-point sweep,
 * with a fresh window asked for on every frame of a drag. The envelope is built once per
 * trace (one O(n) pass, ~1.6 bytes per sample for all levels together with 16-bit indices,
 * a tenth of what the raw Float64 pair costs) and then read back in ~0.05 ms.
 */
export interface EnvelopeLevel {
  /** Slices per bucket at this level: 1, 2, 4, 8 … */
  slicesPerBucket: number;
  /** Index of the lowest-amplitude sample in each bucket; -1 for an empty bucket. */
  min: EnvelopeIndex;
  /** Index of the highest-amplitude sample in each bucket; -1 for an empty bucket. */
  max: EnvelopeIndex;
}

export interface TraceEnvelope {
  /** log10 of the trace's first frequency (the left edge of slice 0). */
  logLo: number;
  /** log10 of the trace's last frequency (the right edge of the last slice). */
  logHi: number;
  /** How many slices the span is cut into. */
  sliceCount: number;
  levels: EnvelopeLevel[];
}

/** Smallest power of two >= n (n >= 1). */
function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/**
 * Build the envelope for one trace. `freqs` must be ascending and `amps[i]` must belong to
 * `freqs[i]` — the same contract `getViewportSample` works under. Returns an envelope with
 * no levels when there is nothing to index, which callers read as "fall back to a walk".
 */
export function buildTraceEnvelope(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
): TraceEnvelope {
  const empty: TraceEnvelope = { logLo: 0, logHi: 0, sliceCount: 0, levels: [] };
  const n = freqs ? freqs.length : 0;
  if (n < 2 || !amps || amps.length < n) return empty;

  const fLo = freqs[0];
  const fHi = freqs[n - 1];
  if (!(fLo > 0) || !(fHi > fLo)) return empty;
  const logLo = Math.log10(fLo);
  const logHi = Math.log10(fHi);
  if (!isFinite(logLo) || !isFinite(logHi) || logHi - logLo < 1e-12) return empty;

  // Roughly eight samples per slice: a window holding more than a few thousand samples —
  // the point at which walking it stops being cheap — still always sees at least a couple
  // of hundred slices, and the index costs ~2 bytes per sample for every level together.
  const sliceCount = Math.min(262144, Math.max(1024, nextPowerOfTwo(Math.ceil(n / 8))));
  const sliceWidth = (logHi - logLo) / sliceCount;

  // A trace of up to 32,768 samples fits a 16-bit index (indices 0..32767, -1 for an empty
  // bucket), which halves the index footprint: ~33 KB for a 20k-sample trace instead of
  // ~66 KB, i.e. ~2 MB off the 61 traces a cold DO160D view holds.
  const Index = n <= 32768 ? Int16Array : Int32Array;
  const min = new Index(sliceCount).fill(-1);
  const max = new Index(sliceCount).fill(-1);
  // Frequencies are ascending, so the slice index only ever moves forward. Walking a
  // pointer across the slice edges (one pow per crossed slice) replaces a Math.log10
  // call per sample — 20k calls on a typical cold-view trace. The extreme of the slice
  // being filled is held in locals and written to the index only when the slice moves
  // on: one array write per slice instead of reading `amps[min]` back to compare against
  // and writing both arrays on every improving sample.
  let slice = 0;
  let nextEdge = Math.pow(10, logLo + sliceWidth);
  let curMin = -1;
  let curMax = -1;
  let curMinAmp = 0;
  let curMaxAmp = 0;
  for (let i = 0; i < n; i++) {
    const f = freqs[i];
    if (!(f > 0)) continue;
    while (slice + 1 < sliceCount && f >= nextEdge) {
      if (curMin >= 0) {
        min[slice] = curMin;
        max[slice] = curMax;
        curMin = -1;
      }
      slice++;
      nextEdge = Math.pow(10, logLo + (slice + 1) * sliceWidth);
    }
    const a = amps[i];
    if (curMin < 0) {
      curMin = i;
      curMax = i;
      curMinAmp = a;
      curMaxAmp = a;
      continue;
    }
    if (a < curMinAmp) {
      curMin = i;
      curMinAmp = a;
    }
    if (a > curMaxAmp) {
      curMax = i;
      curMaxAmp = a;
    }
  }
  if (curMin >= 0) {
    min[slice] = curMin;
    max[slice] = curMax;
  }

  const levels: EnvelopeLevel[] = [{ slicesPerBucket: 1, min, max }];
  let buckets = sliceCount;
  while (buckets > 1) {
    const prev = levels[levels.length - 1];
    const nextCount = Math.ceil(buckets / 2);
    const mn = new Index(nextCount).fill(-1);
    const mx = new Index(nextCount).fill(-1);
    for (let b = 0; b < nextCount; b++) {
      const a = b * 2;
      const c = Math.min(buckets - 1, a + 1);
      const minA = prev.min[a];
      const minB = prev.min[c];
      const maxA = prev.max[a];
      const maxB = prev.max[c];
      if (minA < 0) {
        mn[b] = minB;
        mx[b] = maxB;
      } else if (minB < 0) {
        mn[b] = minA;
        mx[b] = maxA;
      } else {
        mn[b] = amps[minB] < amps[minA] ? minB : minA;
        mx[b] = amps[maxB] > amps[maxA] ? maxB : maxA;
      }
    }
    levels.push({ slicesPerBucket: prev.slicesPerBucket * 2, min: mn, max: mx });
    buckets = nextCount;
  }

  return { logLo, logHi, sliceCount, levels };
}

/**
 * Shared walk over a trace's envelope: hands each surviving sample's exact (x, y) to
 * `emit`, in ascending frequency, with adjacent duplicates collapsed. Same contract, and
 * the same visual guarantee — both extremes of every bucket survive, and buckets are equal
 * widths on the log x-axis — as `getViewportSample`, but bounded by `targetPoints` instead
 * of by the number of samples the window happens to hold. Falls back to
 * `getViewportSample` when there is no envelope, or when the window is small enough that
 * walking it is cheap. Returns how many points were emitted.
 */
function walkEnvelopeSample(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
  envelope: TraceEnvelope | null | undefined,
  xMin: number,
  xMax: number,
  targetPoints: number,
  emit: (x: number, y: number) => void,
): number {
  if (!freqs || freqs.length === 0) return 0;
  const levels = envelope && envelope.levels.length > 0 ? envelope.levels : null;
  if (!levels || !(envelope as TraceEnvelope).sliceCount) {
    const walked = getViewportSample(freqs, amps, xMin, xMax, targetPoints);
    for (let i = 0; i < walked.length; i++) emit(walked[i].x, walked[i].y);
    return walked.length;
  }
  const env = envelope as TraceEnvelope;

  // Each bucket contributes two points (its lowest and its highest sample), so half of
  // targetPoints is the bucket budget. A window small enough that the envelope would only
  // offer it a handful of buckets is walked raw instead — exact, and bounded: either four
  // buckets' worth of samples, or (for a trace so large that the slice count had to be
  // capped) however many samples it takes to still fill half the budget from slices.
  const wantedBuckets = Math.max(1, Math.floor(Math.max(1, targetPoints) / 2));
  const samplesPerSlice = freqs.length / env.sliceCount;
  const rawWalkLimit = Math.max(
    wantedBuckets * 4,
    Math.ceil((samplesPerSlice * wantedBuckets) / 2),
  );

  const n = freqs.length;
  const idxStart = Math.max(0, locateXIndex(freqs, xMin) - 1);
  const idxEnd = Math.min(n - 1, locateXIndex(freqs, xMax) + 1);
  if (idxEnd - idxStart + 1 <= rawWalkLimit) {
    const walked = getViewportSample(freqs, amps, xMin, xMax, targetPoints);
    for (let i = 0; i < walked.length; i++) emit(walked[i].x, walked[i].y);
    return walked.length;
  }

  const sliceWidth = (env.logHi - env.logLo) / env.sliceCount;
  const sliceOf = (f: number): number => {
    if (!(f > 0)) return 0;
    let s = Math.floor((Math.log10(f) - env.logLo) / sliceWidth);
    if (!(s >= 0)) s = 0;
    else if (s >= env.sliceCount) s = env.sliceCount - 1;
    return s;
  };
  const firstSlice = sliceOf(freqs[idxStart]);
  const lastSlice = sliceOf(freqs[idxEnd]);
  const sliceSpan = lastSlice - firstSlice + 1;

  let level = levels[0];
  for (let i = 0; i < levels.length; i++) {
    if (Math.ceil(sliceSpan / levels[i].slicesPerBucket) <= wantedBuckets) {
      level = levels[i];
      break;
    }
    level = levels[i];
  }

  const maxPoints = Math.max(1, targetPoints) * 2 + 6;
  let count = 0;
  let lastX = 0;
  let lastY = 0;
  const add = (i: number) => {
    if (i < 0) return;
    const x = freqs[i];
    const y = amps[i];
    if (count > 0 && lastX === x && lastY === y) return;
    emit(x, y);
    count++;
    lastX = x;
    lastY = y;
  };

  add(idxStart);
  const perBucket = level.slicesPerBucket;
  const firstBucket = Math.floor(firstSlice / perBucket);
  const lastBucket = Math.floor(lastSlice / perBucket);
  for (let b = firstBucket; b <= lastBucket && count + 2 < maxPoints; b++) {
    const lo = level.min[b];
    const hi = level.max[b];
    if (lo < 0 && hi < 0) continue;
    if (lo === hi || hi < 0) add(lo);
    else if (lo < 0) add(hi);
    else if (freqs[lo] <= freqs[hi]) {
      add(lo);
      add(hi);
    } else {
      add(hi);
      add(lo);
    }
  }
  add(idxEnd);
  return count;
}

/**
 * Min/max downsample a window from a trace's envelope into `Point` objects. See
 * `walkEnvelopeSample` for the sampling contract.
 */
export function getEnvelopeSample(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
  envelope: TraceEnvelope | null | undefined,
  xMin: number,
  xMax: number,
  targetPoints: number,
): Point[] {
  const out: Point[] = [];
  walkEnvelopeSample(freqs, amps, envelope, xMin, xMax, targetPoints, (x, y) => {
    out.push({ x, y });
  });
  return out;
}

/**
 * The same window sampling, written straight into a flat x,y buffer instead of a new
 * object per point — what the trace worker replies with. Pairs start at `offset` in
 * `out`; the returned count is the number of points written (so 2 × count floats).
 * `out` must have room for the window's point budget (at most targetPoints × 2 + 6
 * points, see `walkEnvelopeSample`).
 */
export function packEnvelopeSample(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
  envelope: TraceEnvelope | null | undefined,
  xMin: number,
  xMax: number,
  targetPoints: number,
  out: Float32Array | Float64Array,
  offset = 0,
): number {
  let at = offset;
  return walkEnvelopeSample(freqs, amps, envelope, xMin, xMax, targetPoints, (x, y) => {
    out[at] = x;
    out[at + 1] = y;
    at += 2;
  });
}

/**
 * Logarithmic interpolation of a value at frequency f between two (freq, value)
 * anchors. Degenerate (near-equal) anchors return the larger value.
 */
export function logInterpolate(f: number, f1: number, v1: number, f2: number, v2: number): number {
  if (Math.abs(f2 - f1) < 1e-6) return Math.max(v1, v2);
  return v1 + ((v2 - v1) * (Math.log10(f) - Math.log10(f1))) / (Math.log10(f2) - Math.log10(f1));
}

/**
 * Sort points ascending by x, then collapse exact-x duplicates keeping the max y
 * (used when combining several TIL trace objects into one dataset). Returns
 * parallel Float64Arrays ready for a worker ADD_TRACE payload.
 */
export function mergeSortedPointsDedupeMax(points: Point[]): { freqs: Float64Array; amps: Float64Array } {
  const sorted = points.slice().sort((a, b) => a.x - b.x);
  const deduped: Point[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (deduped.length > 0 && sorted[i].x === deduped[deduped.length - 1].x) {
      if (sorted[i].y > deduped[deduped.length - 1].y) {
        deduped[deduped.length - 1].y = sorted[i].y;
      }
    } else {
      deduped.push(sorted[i]);
    }
  }
  const n = deduped.length;
  const freqs = new Float64Array(n);
  const amps = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    freqs[i] = deduped[i].x;
    amps[i] = deduped[i].y;
  }
  return { freqs, amps };
}

/** Compute padded axis extents spanning every point of every supplied trace. */
export function computeAutoRange(tracesPayload: Array<{ data?: Point[] }>): AxisRange {
  let xMin = Infinity,
    xMax = -Infinity,
    yMin = Infinity,
    yMax = -Infinity;
  tracesPayload.forEach((t) => {
    (t.data || []).forEach((d) => {
      if (d.x < xMin) xMin = d.x;
      if (d.x > xMax) xMax = d.x;
      if (d.y < yMin) yMin = d.y;
      if (d.y > yMax) yMax = d.y;
    });
  });
  if (xMin === Infinity) {
    xMin = 30;
    xMax = 1000;
  }
  if (yMin === Infinity) {
    yMin = 0;
    yMax = 80;
  }
  const aPad = (yMax - yMin) * 0.1 || 10;
  return { xMin, xMax, yMin: yMin - aPad, yMax: yMax + aPad };
}
