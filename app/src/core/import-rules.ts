// Import Workspace rule model — the pure half of the staged bulk importer.
//
// A queue holds one ImportRule per import decision. Rules reference their source file
// by id, so the *same file* can feed several rules: "combine every cal_* trace into one"
// and "combine every raw_* trace into one" are two rules over one queued file, and both
// commit in the same pass.
//
// DOM, FileReader and the Web Worker stay in graph_viewer.html; everything here is
// pure so the queue semantics can be unit-tested without a browser.

import { mergeSortedPointsDedupeMax } from './signal';

export interface Point {
  x: number;
  y: number;
}

/**
 * What one object of a queued file is, as the .TIL parser classifies it.
 *
 * `trace` and `limit` are the two types the importer can land in a tab: a trace becomes a
 * chart series and a limit becomes a limit line. `cf` (correction factors) and `other`
 * (container objects such as CNDataObject/cf_bilog) are stored as flat sample runs with no
 * frequency axis of their own — the parser reads them as plain float sequences — so
 * importing one would plot it against a sample index, which is noise on a log-frequency
 * axis. They are still listed, badged and filterable, because "what is in this file?" is a
 * real question, but they are not importable and the picker says so instead of dropping
 * them without a word.
 */
export type ImportObjectType = 'trace' | 'limit' | 'cf' | 'other';

/** One object of a queued file, as it would be imported if the rule imports it alone. */
export interface ImportObject {
  /** Object name inside a .TIL file, or the file-derived label for one-point-set formats. */
  name: string;
  points: Point[];
  type: ImportObjectType;
  /**
   * What the object's own text fields say about it: the expression or source file that
   * produced it ("raw_QP+ccf_Total", "Limits DO160D CATH.csv") and the description it
   * carries ("Raw values measured in band 1a, 30MHz-108MHz, horizontal, using peak
   * detector"). Names alone are near-useless for picking — cal_peak_B1A_V and
   * raw_peak_B1A_V differ by one letter and by everything that matters — so these are
   * shown on the row and searched by the filter box.
   */
  spec?: string | null;
  note?: string | null;
  origin?: string;
  /** Display name for the row/limit line, when `name` is an internal identifier. */
  label?: string | null;
  /** `standard` when the points were resolved from a built-in table, not read from the file. */
  dataSource?: 'file' | 'standard';
}

/** Whether a queued file's objects may be combined (TIL traces) or only imported whole. */
export type ImportFileKind = 'til' | 'plain';

export interface ImportFile {
  id: string;
  name: string;
  kind: ImportFileKind;
  objects: ImportObject[];
  /** Parser failure, or null. A file with an error contributes nothing. */
  error: string | null;
}

/** The buckets the picker's quick filter switches between. */
export type TypeFilter = 'all' | 'trace' | 'limit' | 'other';

/** Whether an object of this type can actually be landed in a tab. */
export function isImportableType(type: ImportObjectType): boolean {
  return type === 'trace' || type === 'limit';
}

/** True when `type` belongs to the filter's bucket; 'other' is the catch-all bucket. */
export function matchesTypeFilter(type: ImportObjectType, filter: TypeFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'other') return type === 'cf' || type === 'other';
  return type === filter;
}

/** How many objects each quick-filter bucket holds, for the chip labels. */
export function typeCounts(objects: ImportObject[]): Record<TypeFilter, number> {
  const counts: Record<TypeFilter, number> = { all: objects.length, trace: 0, limit: 0, other: 0 };
  objects.forEach((o) => {
    if (o.type === 'trace') counts.trace++;
    else if (o.type === 'limit') counts.limit++;
    else counts.other++;
  });
  return counts;
}

/**
 * Everything about an object the filter box may match: its name, plus the text fields it
 * carries. Searching "band 2" or "CISPR11" is how a user finds the sweep they mean.
 */
export function objectSearchText(o: ImportObject): string {
  return [o.name, o.spec, o.note].filter((s) => typeof s === 'string' && s.length > 0).join(' ');
}

/** Objects matching a type bucket and the name/description box, in file order. */
export function filterObjects(objects: ImportObject[], filter: TypeFilter, terms: string): ImportObject[] {
  const tokens = filterTokens(terms);
  return objects.filter(
    (o) => matchesTypeFilter(o.type, filter)
      && (tokens.length === 0 || matchesTokens(objectSearchText(o), tokens)),
  );
}

/**
 * The destination a rule lands in. Absent/'current' means the tab that was active at
 * commit time; 'new' or 'new:<name>' creates a tab; anything else is an existing graph id.
 */
export interface ImportRule {
  id: string;
  /**
   * Every file the rule draws on, in the order they were added. Combining traces from
   * two different files into one envelope is the point of the workspace, so a rule is
   * not tied to a single file.
   */
  sourceFileIds: string[];
  /** 'merge' = one trace from many; 'each' = one trace per selected source trace. */
  kind: 'merge' | 'each';
  /**
   * Trace name written for a 'merge'. For 'each' it is only the row's own label (the
   * graph a rule came from, say): each trace there has its own name, see outputNames.
   */
  label: string;
  /**
   * Trace names the rule covers. For a one-file rule, null = every trace in that file.
   * A rule spanning several files always names its traces, because "everything" would
   * silently pull in traces the user never looked at in the second file.
   */
  traceNames: string[] | null;
  /**
   * Names the user gave the traces of an 'each' rule, keyed by `ruleObjectKey`.
   *
   * A merge has one name (`label`) because it produces one envelope; an 'each' rule
   * produces one trace per source object, so "the trace you are importing" cannot be named
   * through the merge box. Keyed by file *and* object name: the same trace name in two
   * files is two different sweeps, and renaming one must not rename the other.
   */
  outputNames?: Record<string, string>;
  /** Which tab this staged import lands in. See TabTarget. */
  targetTab?: TabTarget | null;
}

/**
 * Stable key for one object instance of a rule.
 *
 * A rule may draw on several files, and the same name in two of them is a real case (one
 * sweep per polarity). The file id is part of the key so a rename applies to the instance
 * the user typed in, not to every trace with that name.
 */
export function ruleObjectKey(fileId: string, objectName: string): string {
  return fileId + '\u0000' + objectName;
}

/** The name an 'each' rule writes for one trace: the user's rename, else its own name. */
export function ruleOutputName(rule: ImportRule, fileId: string, objectName: string): string {
  const renamed = rule.outputNames ? rule.outputNames[ruleObjectKey(fileId, objectName)] : '';
  return typeof renamed === 'string' && renamed.trim() !== '' ? renamed.trim() : objectName;
}

/**
 * Names matching a filter box's terms. Every whitespace-separated term must appear in the
 * name (AND, not OR) and an empty term list matches everything.
 *
 * This is the behaviour of the single-file TIL importer's "Filter by name…" box, kept
 * identical so `cal_ _H` means the same thing in both places. A .TIL file's object list is
 * long and mostly noise — cf_ tints, lim_ limits, data_PeakCount — so filtering is how a
 * sweep gets found at all.
 */
export function filterNamesByTerms(names: string[], terms: string): string[] {
  const tokens = filterTokens(terms);
  if (tokens.length === 0) return names.slice();
  return names.filter((name) => matchesTokens(name, tokens));
}

function filterTokens(terms: string): string[] {
  return String(terms || '').trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0);
}

function matchesTokens(name: string, tokens: string[]): boolean {
  const lower = String(name).toLowerCase();
  return tokens.every((t) => lower.includes(t));
}

/**
 * A sensible default name for a set of traces being combined.
 *
 * Two shapes cover how LabVIEW names traces, and both occur when combining across files:
 *   cal_Avg / cal_QP / cal_peaks  → the shared *leading* token, "cal"
 *   cal_quickscan / raw_quickscan → the shared *trailing* token, "quickscan"
 *
 * Taking the leading token alone is worse than useless for the second shape: it silently
 * labels the combination after one of its members ("cal_quickscan"), which reads as if the
 * raw sweep were not in there at all. So the leading token only wins when it is separated
 * from what follows — a prefix that eats the whole name has no distinguishing power.
 */
export function suggestCombinedName(names: string[]): string {
  const clean = names.filter((n) => typeof n === 'string' && n.trim().length > 0);
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0];
  // Same trace name from several files (one per polarity or position, say): the name is
  // already the honest one, and re-deriving it could only make it vaguer.
  if (clean.every((n) => n === clean[0])) return clean[0];

  // Leading text every name shares.
  let prefix = clean[0];
  for (let i = 1; i < clean.length && prefix.length > 0; i++) {
    const other = clean[i];
    let j = 0;
    while (j < prefix.length && j < other.length && prefix[j] === other[j]) j++;
    prefix = prefix.slice(0, j);
  }

  // Use it only when a separator bounds it, i.e. the prefix is a complete token rather than
  // a word cut in half. The long common prefix often *ends* inside the separator run
  // ("cal_" for cal_Avg/cal_QP/cal_peaks), so both sides have to be considered — and
  // `search` takes no start index, hence the direct character test.
  const boundary = clean[0].charAt(prefix.length);
  const boundedAfter = /^[\s_.\-:/]$/.test(boundary);
  const boundedAtEnd = /[\s_.\-:/]$/.test(prefix);
  if (prefix.length > 0 && (boundedAfter || boundedAtEnd)) {
    return prefix.replace(/[\s_.\-:/]+$/, '');
  }

  // Otherwise fall back to whatever follows the longest shared leading token.
  const firstSep = clean[0].search(/[\s_.\-:/]/);
  if (firstSep >= 0) {
    const tails = clean.map((n) => n.slice(n.search(/[\s_.\-:/]/) + 1)).filter((t) => t.length > 0);
    if (tails.length === clean.length && tails.every((t) => t === tails[0])) return tails[0];
  }

  // Nothing useful is shared — the caller gets to name it rather than inherit a wrong one.
  return 'Combined trace';
}

/**
 * Default name for a merge that draws on `files`.
 *
 * A merge over several files is the case where a trace-derived name fails outright: the
 * sweeps are usually named identically inside each file (`raw_quickscan` in both the
 * vertical and the horizontal run), so the only honest short label names the files. One
 * file keeps the trace-derived name, because there the traces are what distinguish it.
 *
 * Lab report filenames carry a lot both of context and of noise — "01 - Sample A,
 * Vertical, 30-1000 MHz.TIL" and "03 - Sample A, Horizontal, 30-1000 MHz.TIL" differ only
 * in the first two words. Everything every file shares is dropped, so the label shows the
 * axes that actually distinguish the sweeps: "01 - Vertical + 03 - Horizontal".
 */
export function suggestMergeLabel(fileNames: string[], traceNames: string[]): string {
  const files = Array.from(new Set(fileNames.filter((n) => typeof n === 'string' && n.length > 0)));
  if (files.length === 0) return suggestCombinedName(traceNames);
  if (files.length === 1) return suggestCombinedName(traceNames);

  const strip = (n: string) =>
    n
      .replace(/\.[^.]{1,5}$/, '')  // extension
      .replace(/\([^)]*\)/g, '')    // (parenthetical)
      .replace(/\s{2,}/g, ' ')
      .trim();

  const splitSegments = (n: string) =>
    strip(n)
      .split(/\s*[,;]\s*|\s+[-–—]\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

  const segments = files.map(splitSegments);

  // Drop every segment present in *all* files — shared context, not distinguishing detail.
  const shared = (segments[0] || []).filter((seg) => segments.every((segs) => segs.includes(seg)));
  const kept = segments.map((segs) => segs.filter((seg) => !shared.includes(seg)));

  // If a file had nothing but shared segments, name it by its original short form rather
  // than leaving an empty slot in the label.
  let labels = kept.map((segs, i) => (segs.length > 0 ? segs.join(' - ') : strip(files[i])));

  // What still repeats at the front is boilerplate ("01 - " in both) — say it once.
  let common = labels[0];
  labels.forEach((l) => {
    let j = 0;
    while (j < common.length && j < l.length && common[j] === l[j]) j++;
    common = common.slice(0, j);
  });
  const cut = common.search(/[\s\-–—,;:]+$/);
  if (cut > 0) labels = labels.map((l) => '… ' + l.slice(cut).replace(/^[\s\-–—,;:]+/, ''));

  return labels.join(' + ');
}

/**
 * Where a staged import lands:
 *   'current'     → the tab that was active when the queue was committed
 *   'new'         → a new tab named after the rule's source file
 *   'new:<name>'  → a new tab with that name
 *   anything else → the id of an existing tab
 *
 * A "new" destination belongs to the *commit*, not to a rule: two rules naming the same
 * new tab land in one tab together, which is how several traces end up in one custom tab.
 */
export type TabTarget = string;

export interface TabAssignment {
  /** Landing names in commit order; 'current' first because the active tab is the default. */
  keys: TabTarget[];
  /** True when the target is a tab this commit has to create. */
  isNew: (key: TabTarget) => boolean;
  /** Display name for a target, for grouping and for the "→" summary. */
  nameFor: (key: TabTarget) => string;
}

/** The target key for a new tab with `name` ('' = name it after the source file). */
export function newTabTarget(name: string): TabTarget {
  return name ? 'new:' + name : 'new';
}

const isNewTarget = (key: TabTarget) => key === 'new' || key.startsWith('new:');

/**
 * Plan the destinations a set of staged rules asks for.
 *
 * `newTabName` supplies the name for a 'new' destination the user did not name — normally
 * the source file's name, so an unnamed new tab still says where it came from.
 * `existingTabName` resolves an existing graph id to its display name, so summaries say
 * "Main View" rather than an opaque id. Both are only consulted for new/unknown keys.
 */
export function planTabAssignments(
  rules: Array<{ id: string; targetTab?: TabTarget | null }>,
  currentTabName: string,
  newTabName: (rule: { id: string }) => string,
  existingTabName?: (id: string) => string,
): { byRule: Map<string, TabTarget>; plan: TabAssignment } {
  const byRule = new Map<string, TabTarget>();
  const keys: TabTarget[] = [];
  const names = new Map<TabTarget, string>([['current', currentTabName]]);

  rules.forEach((rule) => {
    const key = rule.targetTab || 'current';
    if (!names.has(key)) {
      if (isNewTarget(key)) names.set(key, key === 'new' ? newTabName(rule) : key.slice(4));
      else if (existingTabName) names.set(key, existingTabName(key) || key);
    }
    byRule.set(rule.id, key);
    if (keys.indexOf(key) === -1) keys.push(key);
  });

  const nameFor = (key: TabTarget) => {
    if (key === 'current') return currentTabName;
    return names.get(key) || key;
  };

  // Wrapped rather than passed by reference: `isNew: isNewTarget` would hand the caller a
  // function that ignores its argument and is merely *truthy* when called — so every target,
  // including an existing tab id, would look like a tab that still needs creating.
  return { byRule, plan: { keys, isNew: (key: TabTarget) => isNewTarget(key), nameFor } };
}

/** Append a trace's points to a merge accumulator, skipping malformed points. */
export function accumulatePoints(target: Point[], points: Point[] | null | undefined): void {
  if (!points || points.length === 0) return;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    target.push({ x: p.x, y: p.y });
  }
}

/** The rule's live source files, in the order they were added (missing ones dropped). */
export function ruleSourceFiles(rule: ImportRule, files: ImportFile[]): ImportFile[] {
  return rule.sourceFileIds
    .map((id) => files.find((f) => f.id === id))
    .filter((f): f is ImportFile => !!f && !f.error);
}

/**
 * The object names a rule covers, or [] when none of its files are available.
 *
 * A name is kept if *any* source file provides it: the same trace name in two files is a
 * real case (one sweep per polarity), not a duplicate to be resolved away.
 */
export function ruleObjectNames(rule: ImportRule, files: ImportFile[]): string[] {
  const sources = ruleSourceFiles(rule, files);
  if (sources.length === 0) return [];
  const available: string[] = [];
  sources.forEach((file) => {
    file.objects.forEach((o) => {
      if (available.indexOf(o.name) === -1) available.push(o.name);
    });
  });
  if (!rule.traceNames) return available;
  const wanted = new Set(rule.traceNames);
  return available.filter((n) => wanted.has(n));
}

/**
 * Every object instance a rule covers, across every source file, in file order, each with
 * the id of the file it came from.
 *
 * Not deduplicated by name on purpose: the same name in two files is two *instances* with
 * two different point sets, and a merge has to accumulate both (see ruleObjectNames, which
 * answers the other question — which names exist at all). The file id is what lets a
 * per-instance output name (ruleOutputName) land on the right one.
 */
export function ruleObjectInstances(
  rule: ImportRule,
  files: ImportFile[],
): Array<{ fileId: string; object: ImportObject }> {
  const wanted = rule.traceNames ? new Set(rule.traceNames) : null;
  const out: Array<{ fileId: string; object: ImportObject }> = [];
  rule.sourceFileIds.forEach((fileId) => {
    const file = files.find((f) => f.id === fileId);
    if (!file || file.error) return;
    file.objects.forEach((o) => {
      if (!wanted || wanted.has(o.name)) out.push({ fileId, object: o });
    });
  });
  return out;
}

/** The objects a rule covers, without their source file ids. */
export function ruleObjects(rule: ImportRule, files: ImportFile[]): ImportObject[] {
  return ruleObjectInstances(rule, files).map((i) => i.object);
}

/** What a rule will land in a tab, split by type. Drives the "Import …" button's count. */
export interface ImportCounts {
  traces: number;
  limits: number;
  total: number;
}

/** How many traces and how many limit lines a rule will produce. */
export function ruleOutputCounts(rule: ImportRule, files: ImportFile[]): ImportCounts {
  const covered = ruleObjects(rule, files);
  const limits = rule.kind === 'merge'
    ? dedupeLimitNames(covered.filter((o) => o.type === 'limit')).length
    : covered.filter((o) => o.type === 'limit').length;
  const traces = rule.kind === 'merge'
    ? (mergeRulePoints(rule, files).freqs.length > 0 ? 1 : 0)
    : covered.filter((o) => o.type === 'trace').length;
  return { traces, limits, total: traces + limits };
}

/** Total across every staged rule — two rules over the same file both count. */
export function totalStagedCounts(rules: ImportRule[], files: ImportFile[]): ImportCounts {
  return rules.reduce<ImportCounts>(
    (sum, rule) => {
      const c = ruleOutputCounts(rule, files);
      sum.traces += c.traces;
      sum.limits += c.limits;
      sum.total += c.total;
      return sum;
    },
    { traces: 0, limits: 0, total: 0 },
  );
}

/**
 * One limit per name, keeping the first instance's points.
 *
 * A merge is one envelope from many sweeps, so the same nominal limit arriving from two
 * source files must not become two overlapping limit lines. An 'each' rule keeps every
 * instance: there the user picked them one by one and a duplicate name is their call.
 */
function dedupeLimitNames(limits: ImportObject[]): ImportObject[] {
  const seen = new Set<string>();
  return limits.filter((l) => {
    if (seen.has(l.name)) return false;
    seen.add(l.name);
    return true;
  });
}

/**
 * Merge every point of every covered *trace* into one frequency-sorted series.
 *
 * Limit objects never take part: combining limit lines is meaningless, and blending one
 * into an envelope would silently drop the limit. They are emitted separately by
 * ruleOutputs instead.
 *
 * Duplicate frequencies keep the *maximum* amplitude: combining sweeps from different
 * files is a worst-case envelope, and the max is what makes an envelope honest. This is
 * the same rule the single-file "Combine into one" path uses.
 */
export function mergeRulePoints(rule: ImportRule, files: ImportFile[]): { freqs: Float64Array; amps: Float64Array } {
  const empty = { freqs: new Float64Array(0), amps: new Float64Array(0) };
  const acc: Point[] = [];

  ruleObjects(rule, files).forEach((o) => {
    if (o.type !== 'trace') return;
    accumulatePoints(acc, o.points);
  });

  if (acc.length === 0) return empty;
  return mergeSortedPointsDedupeMax(acc);
}

/**
 * The objects a rule imports, each carrying the type its destination needs: 'each' imports
 * every covered object of an importable type, 'merge' imports the one combined envelope
 * plus the covered limit lines (individually — that is what the single-file importer did
 * with "Combine into one" checked, and what a limit line has to be).
 *
 * An 'each' rule writes the name staged for each trace (ruleOutputName); a limit line keeps
 * its own name, because the Limit Lines panel is where it is identified.
 */
export function ruleOutputs(rule: ImportRule, files: ImportFile[]): ImportObject[] {
  const covered = ruleObjectInstances(rule, files)
    .filter(({ object }) => isImportableType(object.type));
  if (rule.kind !== 'merge') {
    return covered.map(({ fileId, object }) => (
      object.type === 'trace'
        ? { ...object, name: ruleOutputName(rule, fileId, object.name) }
        : object
    ));
  }

  const limits = dedupeLimitNames(
    covered.filter(({ object }) => object.type === 'limit').map(({ object }) => object),
  );

  const { freqs, amps } = mergeRulePoints(rule, files);
  if (freqs.length === 0) return limits;
  const points: Point[] = new Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) points[i] = { x: freqs[i], y: amps[i] };
  return [{ name: rule.label, points, type: 'trace' }, ...limits];
}
