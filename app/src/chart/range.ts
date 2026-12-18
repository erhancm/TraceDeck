// Pure math to compute auto-scale viewport range from frequency & amplitude arrays,
// plus the project-level default viewport (the range the user configures once and
// every view / report / reset falls back to).
// No DOM, no Chart.js, no side effects. Ported from autoScaleToData in legacy inline JS.

import type { AxisRange } from '../types/chart';

/** Factory default viewport for a brand-new project: 30–1000 MHz, 0–80 dBµV. */
export const DEFAULT_VIEWPORT: AxisRange = { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };

/** Fresh mutable copy of the factory default. */
export function createDefaultViewport(): AxisRange {
  return { ...DEFAULT_VIEWPORT };
}

/**
 * Coerce user-typed / persisted viewport values into a usable range: non-finite
 * fields fall back to the factory default per-field, and degenerate extents are
 * repaired (the x axis is logarithmic, so xMin <= 0 renders nothing at all).
 */
export function sanitizeViewport(v: Partial<AxisRange> | null | undefined): AxisRange {
  const out = createDefaultViewport();
  (['xMin', 'xMax', 'yMin', 'yMax'] as const).forEach((k) => {
    const n = Number(v ? v[k] : undefined);
    if (Number.isFinite(n)) out[k] = n;
  });
  if (out.xMin <= 0) out.xMin = DEFAULT_VIEWPORT.xMin;
  if (out.xMax <= out.xMin) out.xMax = Math.max(out.xMin * 2, DEFAULT_VIEWPORT.xMax);
  if (out.yMax <= out.yMin) out.yMax = out.yMin + 10;
  return out;
}

export interface AutoScaleRange {
  fMin: number;
  fMax: number;
  aMin: number;
  aMax: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export function computeAutoScaleRange(
  freqs: ArrayLike<number>,
  amps: ArrayLike<number>,
): AutoScaleRange | null {
  if (freqs.length === 0) return null;

  let fMin = Infinity;
  let fMax = -Infinity;
  let aMin = Infinity;
  let aMax = -Infinity;

  for (let i = 0; i < freqs.length; i++) {
    const f = freqs[i];
    const a = amps[i];
    if (f < fMin) fMin = f;
    if (f > fMax) fMax = f;
    if (a < aMin) aMin = a;
    if (a > aMax) aMax = a;
  }

  // X axis: logarithmic — multiplicative 10% margin on each side
  const fRatio = Math.pow(fMax / fMin, 0.1);
  const xMin = fMin / fRatio;
  const xMax = fMax * fRatio;

  // Y axis: linear — additive 10% margin, minimum pad of 10 when range is zero
  const aPad = (aMax - aMin) * 0.1 || 10;
  const yMin = aMin - aPad;
  const yMax = aMax + aPad;

  return { fMin, fMax, aMin, aMax, xMin, xMax, yMin, yMax };
}
