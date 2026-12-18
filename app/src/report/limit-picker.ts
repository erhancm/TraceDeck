// Identity helpers for the HTML export's limit-line picker.
//
// The picker collapses the same limit definition on many views into one row. Comparing whole
// definitions with JSON.stringify was exact but built a copy of every point for every view:
// a project with a large imported limit and many views spent hundreds of milliseconds
// stringifying arrays before the modal could open. Identity is split here into a cheap style
// key (label, styling, offset, point count) and a point-by-point comparison that only runs
// for definitions whose style key already matches, so a grouped row still means every field
// and point is equal.

export interface LimitPickerDef {
  label?: unknown;
  color?: unknown;
  thickness?: unknown;
  dashType?: unknown;
  offsetDb?: unknown;
  data?: unknown;
}

/** The cheap bucket key: everything that identifies a line except its points. */
export function limitStyleKey(def: LimitPickerDef | null | undefined): string {
  const d = def || {};
  const data = Array.isArray(d.data) ? d.data : [];
  return JSON.stringify([
    d.label || '',
    d.color || '#ef4444',
    Number(d.thickness) || 2,
    d.dashType || 'dashed',
    Number(d.offsetDb) || 0,
    data.length,
  ]);
}

function pointValue(point: unknown, key: 'x' | 'y'): number {
  // Matches the picker's original `Number(pt && pt.x)` coercion, including nullish entries.
  const value = point ? (point as Record<string, unknown>)[key] : point;
  return Number(value);
}

function sameNumber(a: number, b: number): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/** True when two definitions' point lists are identical after the same Number() coercion. */
export function limitDataEqual(a: unknown, b: unknown): boolean {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!sameNumber(pointValue(left[i], 'x'), pointValue(right[i], 'x'))) return false;
    if (!sameNumber(pointValue(left[i], 'y'), pointValue(right[i], 'y'))) return false;
  }
  return true;
}
