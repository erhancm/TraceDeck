// Emission category: the two kinds of EMC test the app organizes.
//
// A radiated test measures field strength on an antenna's two polarisations (H/V) and
// reports dBµV/m; a conducted test measures the voltage at a port and reports dBµV. The
// category therefore decides the printed unit and which tests may be compared with each
// other — not the lanes: a radiated lane is a polarisation, a conducted lane is a
// detector, and a conducted test names the one conductor it measures.
//
// This module is the one definition of those facts. The organizer, the importer and the
// report builders all read it rather than re-deriving a category from a range.

import type { Conductor, EmissionCategory, TestPolarity, TestViewKind } from '../types/project';

export const EMISSION_CATEGORIES: EmissionCategory[] = ['radiated', 'conducted'];

export const CATEGORY_LABELS: Record<EmissionCategory, string> = {
  radiated: 'Radiated',
  conducted: 'Conducted',
};

/** The amplitude unit a category's figures are printed in. */
export const CATEGORY_UNITS: Record<EmissionCategory, string> = {
  radiated: 'dBµV/m',
  conducted: 'dBµV',
};

/**
 * Every measurement role a category can hold; ambient is common to both. Conducted lanes
 * are detectors — QP and Average are the CISPR 11 mains-port measurements, and Peak is the
 * pre-scan lane a file carrying only a peak sweep lands in.
 */
export const CATEGORY_VIEWS: Record<EmissionCategory, TestViewKind[]> = {
  radiated: ['horizontal', 'vertical'],
  conducted: ['qp', 'avg', 'pk'],
};

export const CATEGORY_POLARITIES: Record<EmissionCategory, TestPolarity[]> = {
  radiated: ['H', 'V'],
  conducted: ['QP', 'AVG', 'PK'],
};

/**
 * The lanes a newly planned test is created with. A conducted test is planned on QP and
 * Average; the Peak lane is added only when a peak-only file needs somewhere to land.
 */
export const CATEGORY_DEFAULT_VIEWS: Record<EmissionCategory, TestViewKind[]> = {
  radiated: ['horizontal', 'vertical'],
  conducted: ['qp', 'avg'],
};

/** The mains conductors a conducted test can be made on: one conductor per test. */
export const CONDUCTORS: Conductor[] = ['L', 'N', 'PE'];

export const CONDUCTOR_LABELS: Record<Conductor, string> = {
  L: 'Line',
  N: 'Neutral',
  PE: 'Protective earth',
};

export const CONDUCTOR_SHORT: Record<Conductor, string> = {
  L: 'L',
  N: 'N',
  PE: 'PE',
};

export function isConductor(value: unknown): value is Conductor {
  return value === 'L' || value === 'N' || value === 'PE';
}

export function conductorLabel(conductor: string | null | undefined): string {
  return isConductor(conductor) ? CONDUCTOR_LABELS[conductor] : '';
}

export function categoryLabel(category: EmissionCategory): string {
  return CATEGORY_LABELS[category] || CATEGORY_LABELS.radiated;
}

export function categoryUnit(category: EmissionCategory): string {
  return CATEGORY_UNITS[category] || CATEGORY_UNITS.radiated;
}

export function categoryViews(category: EmissionCategory): TestViewKind[] {
  return (CATEGORY_VIEWS[category] || CATEGORY_VIEWS.radiated).slice();
}

export function categoryDefaultViews(category: EmissionCategory): TestViewKind[] {
  return (CATEGORY_DEFAULT_VIEWS[category] || CATEGORY_DEFAULT_VIEWS.radiated).slice();
}

export function categoryPolarities(category: EmissionCategory): TestPolarity[] {
  return (CATEGORY_POLARITIES[category] || CATEGORY_POLARITIES.radiated).slice();
}

export function isEmissionCategory(value: unknown): value is EmissionCategory {
  return value === 'radiated' || value === 'conducted';
}

/**
 * The category a phrase names, or null when it names neither.
 *
 * "CE" is checked first because a conducted limit's own spec says "CISPR11 CE - QP limit
 * - AC pwr"; a radiated file does not carry that wording, while both kinds carry
 * "CISPR 11". "RE" is the radiated counterpart in file names ("RE Emissions DO160G").
 */
export function categoryFromText(text: string): EmissionCategory | null {
  const t = String(text || '');
  const conducted = /conducted|\bCE\b|AC[\s-]*pwr|AC[\s-]*power|mains|\bLISN\b|power\s*port/i.test(t);
  const radiated = /radiated|\bRE\b/i.test(t);
  if (conducted && !radiated) return 'conducted';
  if (radiated && !conducted) return 'radiated';
  return null;
}

/**
 * A category from a measurement band. 150 kHz – 30 MHz is the conducted mains band; a
 * band whose top is above 30 MHz is radiated. Anything else is inconclusive, because
 * radiated measurements are also made below 30 MHz (magnetic-loop tests).
 */
export function categoryFromRange(rangeMin: number, rangeMax: number): EmissionCategory | null {
  const min = Number(rangeMin);
  const max = Number(rangeMax);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= 0) return null;
  if (max <= 30.1 && min < 1) return 'conducted';
  if (max > 30.1) return 'radiated';
  return null;
}

/**
 * The category an object belongs to: its own wording first (a test named "Conducted
 * emissions" is conducted at any band), then its band, then radiated as the app's
 * default. Callers that must not guess use `categoryFromText`/`categoryFromRange`.
 */
export function inferEmissionCategory(input: {
  text?: string;
  rangeMin?: number;
  rangeMax?: number;
}): EmissionCategory {
  const byText = categoryFromText(input.text || '');
  if (byText) return byText;
  const byRange = categoryFromRange(Number(input.rangeMin), Number(input.rangeMax));
  return byRange || 'radiated';
}
