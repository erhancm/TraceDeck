// Pure formatting / escaping helpers. No DOM, no state.

/**
 * Escape a user-controlled string before interpolating it into innerHTML. Shared
 * snapshots can carry attacker-chosen text, so this prevents stored XSS in the
 * read-only viewer. Safe for both text nodes and quoted attributes.
 */
export function escHtml(s: unknown): string {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Derive the DOM id for a custom metadata field. Centralized so the creation-time
 * collision check and every lookup use one normalization — two field names that
 * normalize to the same id must never both exist.
 */
export function customFieldDomId(ck: unknown): string {
  // Normalize a custom-field key into a safe, stable DOM id. Strip every
  // character that is not a valid id character (letters, digits, hyphen,
  // underscore) so a key containing quotes, angle brackets, control or
  // bidi/format characters cannot break getElementById()/querySelector()
  // calls or inject markup; collapse runs and trim leading/trailing
  // underscores; fall back to 'field' for an empty/all-special key.
  const slug = String(ck == null ? '' : ck)
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return 'meta-custom-' + (slug || 'field');
}

/**
 * Generate a locally-unique id: `<prefixWithSep><timestamp><sep><random base36>`.
 * `prefixWithSep` already carries its own trailing separator (e.g. `'trace_'`,
 * `'limit-imported-'`), so this inserts exactly one separator, before the
 * random suffix.
 */
export function genId(prefixWithSep: string, sep: string, randLen: number): string {
  return prefixWithSep + Date.now() + sep + Math.random().toString(36).slice(2, 2 + randLen);
}

/** Human-readable labels for the built-in report/metadata doc fields. */
export const META_FIELD_LABELS: Record<string, string> = {
  eut: 'Equipment Under Test (EUT)',
  engineer: 'Test Engineer',
  notes: 'Setup / Lab Notes',
  equipmentId: 'Equipment ID',
  serialNumber: 'Serial Number',
  operationCondition: 'Operation Condition',
  polarity: 'Polarity',
  operatingMode: 'Operating Mode',
  client: 'Client',
  operator: 'Operator',
  customNotes: 'Custom Notes',
};
