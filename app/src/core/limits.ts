// Pure emission-limit evaluation. No DOM, no state.
//
// The built-in DO-160 Category H table and the CISPR 11 rules are the runtime's
// evaluation reference (extracted verbatim). Imported ("limit-imported-*") limits
// are supplied by the caller instead of read from a global, keeping this pure.

import { logInterpolate } from './signal';
import type { LimitPoint, ImportedLimitPoint, ImportedLimitDef } from '../types/chart';

/** DO-160 Category H evaluation mapping table ({f: MHz, v: dBµV}). */
export const CUSTOM_DO160_LIMITS: readonly LimitPoint[] = [
  { f: 0.15, v: 45.1 }, { f: 2.0, v: 40.0 }, { f: 2.000001, v: 30.0 }, { f: 25.0, v: 25.0 }, { f: 25.000001, v: 25.0 },
  { f: 30.0, v: 26.3 }, { f: 30.000001, v: 36.3 }, { f: 108.0, v: 45.1 }, { f: 108.000001, v: 25.0 }, { f: 152.0, v: 27.0 },
  { f: 152.000001, v: 47.515 }, { f: 320.0, v: 52.677 }, { f: 320.000001, v: 37.7 }, { f: 340.0, v: 38.1 },
  { f: 340.000001, v: 53.097 }, { f: 960.0, v: 60.294 }, { f: 960.000001, v: 45.3 }, { f: 1215.0, v: 47.0 },
  { f: 1215.000001, v: 61.927 }, { f: 1525.0, v: 63.503 }, { f: 1525.000001, v: 48.5 }, { f: 1680.0, v: 49.2 },
  { f: 1680.000001, v: 64.174 }, { f: 5020.0, v: 71.764 }, { f: 5020.0, v: 56.8 }, { f: 5100.0, v: 56.9 },
  { f: 5100.000001, v: 71.873 }, { f: 6000.0, v: 73.0 },
];

/** Interpolate a stored {x,y} limit polyline at `freq`; Infinity outside its range. */
function polylineAt(pts: ImportedLimitPoint[] | undefined, freq: number): number {
  if (!pts || pts.length === 0) return Infinity;
  if (freq < pts[0].x || freq > pts[pts.length - 1].x) return Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    if (freq >= pts[i].x && freq <= pts[i + 1].x)
      return logInterpolate(freq, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
  }
  return Infinity;
}

/**
 * Limit value (dBµV) for a standard `key` at frequency `freq` (MHz), or Infinity
 * when the key is unknown or the frequency is outside the standard's range.
 *
 * A definition the caller supplies is authoritative when it is not one of the built-in
 * tables: imported lines, copied lines, and built-in lines shifted in a local limit editor
 * (`offsetDb`) are all polylines the chart actually draws, so their margins must be
 * measured against those same points.
 *
 * @param importedLimits optional map of limit definitions keyed by their limit key.
 *   Supplied by the caller so this stays pure.
 */
export function getLimitAtFreq(
  key: string,
  freq: number,
  importedLimits?: Record<string, ImportedLimitDef>,
): number {
  const supplied = importedLimits ? importedLimits[key] : undefined;
  if (supplied && (supplied.offsetDb !== undefined || key.startsWith('limit-imported-') || key.startsWith('limit-copy-'))) {
    return polylineAt(supplied.data, freq);
  }
  if (key.includes('cispr11-a-3m')) return freq <= 230 ? 50 : 57;
  if (key.includes('cispr11-b-3m')) return freq <= 230 ? 40 : 47;
  if (key.includes('do160')) {
    const pts = CUSTOM_DO160_LIMITS;
    if (freq < pts[0].f || freq > pts[pts.length - 1].f) return Infinity;
    for (let i = 0; i < pts.length - 1; i++) {
      if (freq >= pts[i].f && freq <= pts[i + 1].f)
        return logInterpolate(freq, pts[i].f, pts[i].v, pts[i + 1].f, pts[i + 1].v);
    }
  }
  return Infinity;
}
