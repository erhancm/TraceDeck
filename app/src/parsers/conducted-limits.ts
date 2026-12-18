// Conducted-emission limit tables and the resolver for TILE limit objects that only
// *reference* a standard table.
//
// A conducted .TIL usually does not embed its limit points: TILE stores the path of the
// pack's `.dat` (e.g. "CISPR11 CE - QP limit - AC pwr - Class B Group 1.dat") and resolves
// the staircase from its own installation. The import therefore receives a limit object
// with a name, a spec and a note but no points. This module is the app's own copy of the
// mains-port limits those names refer to, so the graph can be judged against the line TILE
// would have drawn.
//
// Tables are the CISPR 11 / EN 55011 mains-terminal limits; CISPR 32 Class A/B uses the
// same numbers for AC power ports. The 150–500 kHz QP/AVG limits fall linearly with log
// frequency, which is why only the two endpoints are stored — `logInterpolate` in
// core/limits.ts evaluates the slope.

import type { LimitPoint } from '../types/chart';

export type ConductedClass = 'A' | 'B';
export type ConductedDetector = 'QP' | 'AVG';

export interface ConductedLimitTable {
  /** Stable key, e.g. `cispr11-b-qp`. */
  key: string;
  standard: 'CISPR 11' | 'CISPR 32' | 'EN 55011';
  /** Display name TILE's own object label is replaced with, e.g. "CISPR 11 Class B QP (CE)". */
  label: string;
  points: readonly LimitPoint[];
}

/** Mains-port limits in dBµV, 150 kHz – 30 MHz. */
const CISPR_B_QP: readonly LimitPoint[] = [
  { f: 0.15, v: 66 }, { f: 0.5, v: 56 },
  { f: 5, v: 56 }, { f: 5.000001, v: 60 }, { f: 30, v: 60 },
];
const CISPR_B_AVG: readonly LimitPoint[] = [
  { f: 0.15, v: 56 }, { f: 0.5, v: 46 },
  { f: 5, v: 46 }, { f: 5.000001, v: 50 }, { f: 30, v: 50 },
];
const CISPR_A_QP: readonly LimitPoint[] = [
  { f: 0.15, v: 79 }, { f: 0.5, v: 79 }, { f: 0.500001, v: 73 }, { f: 30, v: 73 },
];
const CISPR_A_AVG: readonly LimitPoint[] = [
  { f: 0.15, v: 66 }, { f: 0.5, v: 66 }, { f: 0.500001, v: 60 }, { f: 30, v: 60 },
];

/** `pointsFor(standard, class, detector)` — the staircase a referenced table stands for. */
export function conductedLimitPoints(
  klass: ConductedClass,
  detector: ConductedDetector,
): readonly LimitPoint[] {
  if (klass === 'A') return detector === 'AVG' ? CISPR_A_AVG : CISPR_A_QP;
  return detector === 'AVG' ? CISPR_B_AVG : CISPR_B_QP;
}

/** The label the app shows for a resolved standard table. */
export function conductedLimitLabel(
  standard: ConductedLimitTable['standard'],
  klass: ConductedClass,
  detector: ConductedDetector,
): string {
  return standard + ' Class ' + klass + ' ' + detector + ' (CE)';
}

/**
 * Resolve a TILE limit object's own text to a conducted standard table, or null.
 *
 * Only objects that say they are conducted are resolved: a radiated CISPR 11 limit also
 * carries "CISPR11" and "Class A/B" in its spec, so the CE / AC-power / mains wording is
 * what separates the two. Detector defaults to QP and class to B — the common case, and
 * the one an unlabelled mains limit means.
 */
export function resolveConductedLimit(text: string): ConductedLimitTable | null {
  const t = String(text || '');
  if (!/conducted|\bCE\b|AC\s*pwr|AC\s*power|mains|power\s*port/i.test(t)) return null;
  const standard: ConductedLimitTable['standard'] =
    /CISPR\s*32/i.test(t) ? 'CISPR 32'
      : /EN\s*55011/i.test(t) ? 'EN 55011'
        : 'CISPR 11';
  if (standard === 'CISPR 11' && !/CISPR\s*11|EN\s*55011/i.test(t)) return null;
  const klass: ConductedClass = /Class\s*A/i.test(t) ? 'A' : 'B';
  const detector: ConductedDetector = /AVG|Average/i.test(t) ? 'AVG' : 'QP';
  const points = conductedLimitPoints(klass, detector);
  return {
    key: standard.toLowerCase().replace(/\s+/g, '') + '-' + klass.toLowerCase() + '-' + detector.toLowerCase(),
    standard,
    label: conductedLimitLabel(standard, klass, detector),
    points,
  };
}

// --- The limit lines a CISPR 11 test template brings with it -------------------
//
// A conducted test created from a standard template must draw the same staircase the
// import would resolve from a TILE limit object, so both readers come from the tables
// above. The key is what the test's per-view `limitKeys` names and what the graph stores
// the definition under.

export interface ConductedLimitTemplate extends ConductedLimitTable {
  klass: ConductedClass;
  detector: ConductedDetector;
}

/** The stable graph key for a mains-port limit, e.g. `limit-cispr11-b-qp-ce`. */
export function conductedLimitDefKey(
  standard: ConductedLimitTable['standard'],
  klass: ConductedClass,
  detector: ConductedDetector,
): string {
  const slug = standard.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return 'limit-' + slug + '-' + klass.toLowerCase() + '-' + detector.toLowerCase() + '-ce';
}

const TEMPLATE_COMBOS: Array<[ConductedLimitTable['standard'], ConductedClass, ConductedDetector]> = [
  ['CISPR 11', 'A', 'QP'],
  ['CISPR 11', 'A', 'AVG'],
  ['CISPR 11', 'B', 'QP'],
  ['CISPR 11', 'B', 'AVG'],
  ['CISPR 32', 'B', 'QP'],
  ['CISPR 32', 'B', 'AVG'],
];

/** The mains-port tables a test template can name (CISPR 32 Class B shares CISPR 11's numbers). */
export const CONDUCTED_LIMIT_TEMPLATES: ConductedLimitTemplate[] = TEMPLATE_COMBOS.map(
  ([standard, klass, detector]) => ({
    key: conductedLimitDefKey(standard, klass, detector),
    standard,
    klass,
    detector,
    label: conductedLimitLabel(standard, klass, detector),
    points: conductedLimitPoints(klass, detector),
  }),
);

export function conductedLimitTemplate(key: string): ConductedLimitTemplate | null {
  return CONDUCTED_LIMIT_TEMPLATES.find((table) => table.key === key) || null;
}

export interface ConductedLimitDef {
  label: string;
  color: string;
  thickness: number;
  dashType: 'dashed';
  defaultChecked: boolean;
  data: Array<{ x: number; y: number }>;
}

/**
 * The graph's limit definition for a template key: a dashed staircase, checked on, in the
 * QP/Average colour the comparison and report palettes already use for the two detectors.
 */
export function conductedLimitDefinition(key: string): ConductedLimitDef | null {
  const table = conductedLimitTemplate(key);
  if (!table) return null;
  return {
    label: table.label,
    color: table.detector === 'AVG' ? '#8b5cf6' : '#ef4444',
    thickness: 2,
    dashType: 'dashed',
    defaultChecked: true,
    data: table.points.map((point) => ({ x: point.f, y: point.v })),
  };
}
