import { describe, test, expect } from 'vitest';
import {
  filterNamesByTerms,
  filterObjects,
  objectSearchText,
  isImportableType,
  matchesTypeFilter,
  suggestCombinedName,
  suggestMergeLabel,
  newTabTarget,
  planTabAssignments,
  ruleSourceFiles,
  ruleObjectNames,
  ruleOutputCounts,
  totalStagedCounts,
  typeCounts,
  mergeRulePoints,
  ruleOutputs,
  ruleObjectInstances,
  ruleObjectKey,
  ruleOutputName,
} from '../src/core/import-rules';
import type { ImportFile, ImportObject, ImportObjectType, ImportRule } from '../src/core/import-rules';

function pt(x: number, y: number) {
  return { x, y };
}

/** One object of a fixture file; `type` defaults to a trace, the common case. */
function obj(name: string, points: Array<{ x: number; y: number }>, type: ImportObjectType = 'trace'): ImportObject {
  return { name, points, type };
}

/**
 * A .TIL fixture. `traces` keeps the original terse shape (name → points, all traces); pass
 * `extra` for the limits and correction factors a real file also carries.
 */
function tilFile(
  id: string,
  name: string,
  traces: Record<string, Array<{ x: number; y: number }>>,
  extra: ImportObject[] = [],
): ImportFile {
  return {
    id,
    name,
    kind: 'til',
    objects: [...Object.keys(traces).map((n) => obj(n, traces[n])), ...extra],
    error: null,
  };
}

function rule(
  partial: Partial<ImportRule> & Pick<ImportRule, 'sourceFileIds' | 'kind'>,
): ImportRule {
  return { id: 'r1', label: 'Combined', traceNames: null, ...partial };
}

describe('filterNamesByTerms', () => {
  const names = ['cal_Avg', 'cal_QP', 'cal_quickscan', 'raw_quickscan', 'raw_H_scan', 'raw_V_scan'];

  test('an empty filter matches every name', () => {
    expect(filterNamesByTerms(names, '')).toEqual(names);
    expect(filterNamesByTerms(names, '   ')).toEqual(names);
  });

  test('a single term matches a substring', () => {
    expect(filterNamesByTerms(names, 'raw')).toEqual(['raw_quickscan', 'raw_H_scan', 'raw_V_scan']);
  });

  test('space-separated terms all have to match (AND, not OR)', () => {
    expect(filterNamesByTerms(names, 'cal _q')).toEqual(['cal_QP', 'cal_quickscan']);
    expect(filterNamesByTerms(names, 'cal _H')).toEqual([]);
    expect(filterNamesByTerms(names, 'raw _scan')).toEqual(['raw_H_scan', 'raw_V_scan']);
  });

  test('matching is case-insensitive in both directions', () => {
    expect(filterNamesByTerms(names, 'CAL_avg')).toEqual(['cal_Avg']);
    expect(filterNamesByTerms(['RAW_Quickscan'], 'raw')).toEqual(['RAW_Quickscan']);
  });

  test('extra whitespace does not create empty terms that match nothing', () => {
    expect(filterNamesByTerms(names, '  cal   _q  ')).toEqual(['cal_QP', 'cal_quickscan']);
  });

  test('a term matching nothing yields no names', () => {
    expect(filterNamesByTerms(names, 'ghost')).toEqual([]);
  });

  test('does not mutate the input list', () => {
    const input = ['a_x', 'b_y'];
    filterNamesByTerms(input, 'a');
    expect(input).toEqual(['a_x', 'b_y']);
  });
});

describe('the object text fields in the picker', () => {
  // A limit line loaded from a standard, and a computed trace, as the parser reads them
  // out of a .TIL record.
  const loaded = {
    name: 'lim_DO160D_catH',
    points: [pt(2, 40)],
    type: 'limit' as ImportObjectType,
    spec: 'Limits DO160D CATH.csv',
    note: 'Radiated Emissions limit DO160D, Cat. H, 1m distance',
    origin: 'file',
  };
  const computed = {
    name: 'cal_peak_B1A_V',
    points: [pt(30, 12)],
    type: 'trace' as ImportObjectType,
    spec: 'raw_peak_B1A_V+ccf_B1',
    note: 'Calculated corrected emission values for band 1, 100MHz-200MHz, vertical',
    origin: 'equation',
  };
  const plain = obj('raw_peak_B1A_H', [pt(30, 12)]);

  test('a search term matches the description, not only the name', () => {
    expect(filterObjects([loaded, computed, plain], 'all', 'cat. h')).toEqual([loaded]);
    expect(filterObjects([loaded, computed, plain], 'all', 'band 1')).toEqual([computed]);
    expect(filterObjects([loaded, computed, plain], 'all', 'vertical')).toEqual([computed]);
  });

  test('terms still AND together across name and description', () => {
    expect(filterObjects([loaded, computed, plain], 'all', 'cal_peak band 1')).toEqual([computed]);
    expect(filterObjects([loaded, computed, plain], 'all', 'cal_peak cat. h')).toEqual([]);
  });

  test('the type filter is applied on top of the text match', () => {
    expect(filterObjects([loaded, computed, plain], 'limit', 'band 1')).toEqual([]);
    expect(filterObjects([loaded, computed, plain], 'limit', 'do160d')).toEqual([loaded]);
  });

  test('objects with no text fields match on their name alone', () => {
    expect(filterObjects([loaded, computed, plain], 'all', 'raw_peak_B1A_H')).toEqual([plain]);
    expect(filterObjects([loaded, computed, plain], 'all', '')).toHaveLength(3);
  });

  test('objectSearchText joins name, spec and note without inventing separators for nulls', () => {
    expect(objectSearchText(plain)).toBe('raw_peak_B1A_H');
    expect(objectSearchText({ ...plain, spec: 'dBuV', note: null })).toBe('raw_peak_B1A_H dBuV');
  });
});

describe('suggestCombinedName', () => {
  test('uses the shared leading token when a separator follows it', () => {
    expect(suggestCombinedName(['cal_Avg', 'cal_QP', 'cal_peaks'])).toBe('cal');
  });

  test('falls back to a shared trailing token when the leading one differs', () => {
    // The real regression: combining a calibration and a raw sweep of the same scan must
    // not be labelled "cal_quickscan", which reads as though the raw sweep is missing.
    expect(suggestCombinedName(['cal_quickscan', 'raw_quickscan'])).toBe('quickscan');
  });

  test('does not truncate a prefix that runs into the middle of a word', () => {
    expect(suggestCombinedName(['rawscan1', 'rawscan2'])).toBe('Combined trace');
  });

  test('never relabels a single trace', () => {
    expect(suggestCombinedName(['cal_Avg'])).toBe('cal_Avg');
  });

  test('asks to be named when nothing meaningful is shared', () => {
    expect(suggestCombinedName(['alpha', 'beta'])).toBe('Combined trace');
  });

  test('handles identical names from two different files', () => {
    expect(suggestCombinedName(['raw_quickscan', 'raw_quickscan'])).toBe('raw_quickscan');
  });

  test('returns empty for no names', () => {
    expect(suggestCombinedName([])).toBe('');
  });
});

describe('suggestMergeLabel', () => {
  test('one file keeps the trace-derived name', () => {
    expect(suggestMergeLabel(['01 - Sample A, Vertical, 30-1000 MHz.TIL'], ['raw_quickscan', 'cal_quickscan'])).toBe('quickscan');
  });

  test('several files are named by what distinguishes them', () => {
    // Real lab report names: sample, band and extension are identical across the set, so
    // only the position/axis words survive into the label.
    const label = suggestMergeLabel(
      ['01 - Sample A, Vertical, 30-1000 MHz.TIL', '03 - Sample A, Horizontal, 30-1000 MHz.TIL'],
      ['raw_quickscan'],
    );
    expect(label).toBe('01 - Vertical + 03 - Horizontal');
  });

  test('the same file twice is still a one-file merge', () => {
    expect(suggestMergeLabel(['a.til', 'a.til'], ['cal_Avg', 'cal_QP'])).toBe('cal');
  });

  test('files with nothing in common keep their names', () => {
    expect(suggestMergeLabel(['vertical.til', 'horizontal.til'], ['raw_quickscan'])).toBe('vertical + horizontal');
  });

  test('falls back to trace names when there are no file names', () => {
    expect(suggestMergeLabel([], ['cal_Avg', 'cal_QP'])).toBe('cal');
  });
});

describe('ruleObjectNames / ruleOutputCounts', () => {
  const files = [tilFile('f1', 'a.til', { cal_Avg: [pt(1, 2)], cal_QP: [pt(1, 3)], raw_1: [pt(2, 4)] })];

  test('null traceNames covers every object in the file', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: null });
    expect(ruleObjectNames(r, files)).toEqual(['cal_Avg', 'cal_QP', 'raw_1']);
  });

  test('a subset is filtered to objects that actually exist', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: ['cal_Avg', 'ghost'] });
    expect(ruleObjectNames(r, files)).toEqual(['cal_Avg']);
  });

  test('a merge produces one trace, an each rule one per selected object', () => {
    const merge = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: ['cal_Avg', 'cal_QP'] });
    const each = rule({ sourceFileIds: ['f1'], kind: 'each', traceNames: ['cal_Avg', 'cal_QP'] });
    expect(ruleOutputCounts(merge, files).traces).toBe(1);
    expect(ruleOutputCounts(each, files).traces).toBe(2);
    expect(ruleOutputCounts(each, files)).toEqual({ traces: 2, limits: 0, total: 2 });
  });

  test('a merge with nothing selected produces nothing', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: [] });
    expect(ruleOutputCounts(r, files).total).toBe(0);
  });

  test('an errored file produces nothing', () => {
    const bad: ImportFile = { id: 'bad', name: 'x.til', kind: 'til', objects: [], error: 'Not a valid TIL file' };
    const r = rule({ sourceFileIds: ['bad'], kind: 'merge', traceNames: null });
    expect(ruleOutputCounts(r, [bad]).total).toBe(0);
    expect(ruleOutputs(r, [bad])).toEqual([]);
  });

  test('totalStagedCounts sums the queue — two rules over the same file both count', () => {
    const rules = [
      rule({ id: 'a', sourceFileIds: ['f1'], kind: 'merge', traceNames: ['cal_Avg', 'cal_QP'] }),
      rule({ id: 'b', sourceFileIds: ['f1'], kind: 'merge', traceNames: ['raw_1'] }),
    ];
    expect(totalStagedCounts(rules, files).traces).toBe(2);
    expect(totalStagedCounts(rules, files).total).toBe(2);
  });
});

describe('object types in the picker', () => {
  const objects = [
    obj('cal_Avg', [pt(1, 2)]),
    obj('raw_1', [pt(2, 3)]),
    obj('lim_Current', [pt(30, 50), pt(230, 50)], 'limit'),
    obj('ccf_Total', [pt(1, 20), pt(2, 19)], 'cf'),
    obj('CNDataObject/cf_bilog', [pt(1, 20)], 'other'),
  ];

  test('only traces and limits can be landed in a tab', () => {
    expect(objects.filter((o) => isImportableType(o.type)).map((o) => o.name)).toEqual([
      'cal_Avg',
      'raw_1',
      'lim_Current',
    ]);
    expect(isImportableType('cf')).toBe(false);
    expect(isImportableType('other')).toBe(false);
  });

  test('the quick filter buckets every type, with cf folded into "other"', () => {
    expect(typeCounts(objects)).toEqual({ all: 5, trace: 2, limit: 1, other: 2 });
    expect(objects.filter((o) => matchesTypeFilter(o.type, 'other')).map((o) => o.name)).toEqual([
      'ccf_Total',
      'CNDataObject/cf_bilog',
    ]);
    expect(matchesTypeFilter('limit', 'limit')).toBe(true);
    expect(matchesTypeFilter('trace', 'limit')).toBe(false);
  });

  test('type and name filters combine, and an empty name box keeps every type', () => {
    expect(filterObjects(objects, 'limit', '').map((o) => o.name)).toEqual(['lim_Current']);
    expect(filterObjects(objects, 'all', 'cal').map((o) => o.name)).toEqual(['cal_Avg']);
    expect(filterObjects(objects, 'trace', 'cf')).toEqual([]);
    // 'all' still answers the name box, in file order.
    expect(filterObjects(objects, 'all', 'cf').map((o) => o.name)).toEqual(['ccf_Total', 'CNDataObject/cf_bilog']);
  });
});

describe('limits in the rule model', () => {
  const files = [
    tilFile(
      'f1',
      'a.til',
      { cal_Avg: [pt(10, 30)], cal_QP: [pt(20, 35)] },
      [
        obj('lim_Current', [pt(30, 50), pt(230, 50)], 'limit'),
        obj('Max_Limit', [pt(33, 39), pt(48, 33)], 'limit'),
        obj('ccf_Total', [pt(1, 20), pt(2, 19)], 'cf'),
      ],
    ),
  ];

  test('an each rule imports limits as limit lines, cf objects never', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'each', traceNames: ['cal_Avg', 'lim_Current', 'ccf_Total'] });
    const out = ruleOutputs(r, files);
    expect(out.map((o) => o.name + ':' + o.type)).toEqual(['cal_Avg:trace', 'lim_Current:limit']);
    expect(ruleOutputCounts(r, files)).toEqual({ traces: 1, limits: 1, total: 2 });
  });

  test('selecting everything imports the traces and the limits a .TIL really holds', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'each', traceNames: null });
    const counts = ruleOutputCounts(r, files);
    expect(counts).toEqual({ traces: 2, limits: 2, total: 4 });
    expect(ruleObjectNames(r, files)).toContain('ccf_Total');
    // The cf object is listed in the picker but contributes no output.
    expect(ruleOutputs(r, files).some((o) => o.name === 'ccf_Total')).toBe(false);
  });

  test('a merge combines traces only and still lands its limits individually', () => {
    const r = rule({
      sourceFileIds: ['f1'],
      kind: 'merge',
      label: 'Cal sweep',
      traceNames: ['cal_Avg', 'cal_QP', 'lim_Current'],
    });
    const out = ruleOutputs(r, files);
    expect(out.map((o) => o.name + ':' + o.type)).toEqual(['Cal sweep:trace', 'lim_Current:limit']);
    expect(out[0].points).toEqual([pt(10, 30), pt(20, 35)]);
    // The limit's own shape survives untouched — merging must not bend a limit line.
    expect(out[1].points).toEqual([pt(30, 50), pt(230, 50)]);
    expect(ruleOutputCounts(r, files)).toEqual({ traces: 1, limits: 1, total: 2 });
  });

  test('a merge with only limits selected produces the limits, not an empty trace', () => {
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', label: 'Limits', traceNames: ['lim_Current', 'Max_Limit'] });
    const out = ruleOutputs(r, files);
    expect(out.map((o) => o.name)).toEqual(['lim_Current', 'Max_Limit']);
    expect(ruleOutputCounts(r, files)).toEqual({ traces: 0, limits: 2, total: 2 });
  });

  test('the same limit arriving from two files stays one line in a merge', () => {
    const twoFiles = [
      tilFile('f1', 'vert.til', { raw_quickscan: [pt(10, 30)] }, [obj('lim_Current', [pt(30, 50)], 'limit')]),
      tilFile('f2', 'horiz.til', { raw_quickscan: [pt(20, 44)] }, [obj('lim_Current', [pt(30, 50)], 'limit')]),
    ];
    const r = rule({ sourceFileIds: ['f1', 'f2'], kind: 'merge', traceNames: ['raw_quickscan', 'lim_Current'] });
    expect(ruleOutputCounts(r, twoFiles)).toEqual({ traces: 1, limits: 1, total: 2 });
  });
});

describe('merging across files', () => {
  const files = [
    tilFile('f1', 'vert.til', { raw_quickscan: [pt(10, 30), pt(30, 25)], cal_Avg: [pt(10, 20)] }),
    tilFile('f2', 'horiz.til', { raw_quickscan: [pt(20, 44), pt(30, 21)], cal_Avg: [pt(20, 19)] }),
  ];

  test('one rule can draw the same trace name from two files', () => {
    const r = rule({ sourceFileIds: ['f1', 'f2'], kind: 'merge', traceNames: ['raw_quickscan'] });
    expect(ruleObjectNames(r, files)).toEqual(['raw_quickscan']);
    expect(ruleOutputCounts(r, files).total).toBe(1);

    const { freqs, amps } = mergeRulePoints(r, files);
    expect(Array.from(freqs)).toEqual([10, 20, 30]);
    // 30 appears as 25 (vertical) and 21 (horizontal) — the envelope keeps the worse one.
    expect(Array.from(amps)).toEqual([30, 44, 25]);
  });

  test('a merge rule spanning two files yields one trace with both files points', () => {
    const r = rule({
      sourceFileIds: ['f1', 'f2'],
      kind: 'merge',
      label: 'vert + horiz',
      traceNames: ['raw_quickscan'],
    });
    const out = ruleOutputs(r, files);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('vert + horiz');
    expect(out[0].points.map((p) => p.x)).toEqual([10, 20, 30]);
  });

  test('a source file that fails to parse is dropped, the rest still merge', () => {
    const withBad: ImportFile[] = [
      ...files,
      { id: 'bad', name: 'bad.til', kind: 'til', objects: [], error: 'Not a valid TIL file' },
    ];
    const r = rule({ sourceFileIds: ['f1', 'bad'], kind: 'merge', traceNames: ['raw_quickscan'] });
    expect(ruleSourceFiles(r, withBad).map((f) => f.id)).toEqual(['f1']);
    expect(Array.from(mergeRulePoints(r, withBad).freqs)).toEqual([10, 30]);
  });

  test('the same file can back two independent merge rules', () => {
    const single = [tilFile('f1', 'a.til', { cal_Avg: [pt(10, 30)], cal_QP: [pt(10, 35)], raw_1: [pt(20, 40)], raw_2: [pt(21, 42)] })];
    const rules = [
      rule({ id: 'cal', sourceFileIds: ['f1'], kind: 'merge', label: 'cal', traceNames: ['cal_Avg', 'cal_QP'] }),
      rule({ id: 'raw', sourceFileIds: ['f1'], kind: 'merge', label: 'raw', traceNames: ['raw_1', 'raw_2'] }),
    ];
    const out = rules.flatMap((r) => ruleOutputs(r, single));
    expect(out.map((t) => t.name)).toEqual(['cal', 'raw']);
    expect(out[0].points).toEqual([pt(10, 35)]);
    expect(out[1].points.map((p) => p.y)).toEqual([40, 42]);
  });
});

describe('mergeRulePoints', () => {
  test('sorts by frequency and keeps the maximum amplitude at duplicates', () => {
    const files = [
      tilFile('f1', 'a.til', { cal_Avg: [pt(10, 30), pt(20, 41)], cal_QP: [pt(20, 47), pt(30, 25)] }),
    ];
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: ['cal_Avg', 'cal_QP'] });
    const { freqs, amps } = mergeRulePoints(r, files);
    expect(Array.from(freqs)).toEqual([10, 20, 30]);
    // 20 appears as 41 and 47 — the envelope keeps 47.
    expect(Array.from(amps)).toEqual([30, 47, 25]);
  });

  test('skips non-finite points instead of corrupting the envelope', () => {
    const files = [
      tilFile('f1', 'a.til', { s: [pt(10, 30), { x: NaN, y: 99 }, { x: 20, y: Infinity }, pt(30, 25)] }),
    ];
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', traceNames: null });
    const { freqs, amps } = mergeRulePoints(r, files);
    expect(Array.from(freqs)).toEqual([10, 30]);
    expect(Array.from(amps)).toEqual([30, 25]);
  });
});

describe('ruleOutputs', () => {
  test('a merge rule yields exactly one trace named by the rule label', () => {
    const files = [tilFile('f1', 'a.til', { cal_Avg: [pt(10, 30)], cal_QP: [pt(11, 31)] })];
    const r = rule({ sourceFileIds: ['f1'], kind: 'merge', label: 'Cal sweep', traceNames: ['cal_Avg', 'cal_QP'] });
    const out = ruleOutputs(r, files);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('Cal sweep');
    expect(out[0].points.map((p) => p.x)).toEqual([10, 11]);
  });

  test('an each rule keeps the source names and payloads', () => {
    const files = [tilFile('f1', 'a.til', { cal_Avg: [pt(10, 30)], raw_1: [pt(20, 40)] })];
    const r = rule({ sourceFileIds: ['f1'], kind: 'each', traceNames: ['raw_1'] });
    const out = ruleOutputs(r, files);
    expect(out.map((t) => t.name)).toEqual(['raw_1']);
    expect(out[0].points).toEqual([pt(20, 40)]);
  });
});

describe('naming the traces of an each rule', () => {
  const files = [
    tilFile(
      'f1',
      'vert.til',
      { raw_quickscan: [pt(10, 30)], raw_scan: [pt(20, 40)] },
      [obj('lim_Current', [pt(30, 50), pt(230, 50)], 'limit')],
    ),
    tilFile('f2', 'horiz.til', { raw_quickscan: [pt(11, 33)] }),
  ];

  test('the staged name replaces the trace\'s own name, in place', () => {
    const r = rule({
      sourceFileIds: ['f1'],
      kind: 'each',
      traceNames: ['raw_quickscan', 'raw_scan'],
      outputNames: { [ruleObjectKey('f1', 'raw_quickscan')]: 'Vertical sweep' },
    });
    const out = ruleOutputs(r, files);
    expect(out.map((o) => o.name)).toEqual(['Vertical sweep', 'raw_scan']);
    expect(out[0].points).toEqual([pt(10, 30)]);
    expect(ruleOutputName(r, 'f1', 'raw_quickscan')).toBe('Vertical sweep');
  });

  // One sweep per polarity is the ordinary case: both files call it raw_quickscan, and the
  // user names them apart. A rename keyed by name alone would relabel both.
  test('the same name in two files can be named independently', () => {
    const r = rule({
      sourceFileIds: ['f1', 'f2'],
      kind: 'each',
      traceNames: ['raw_quickscan'],
      outputNames: {
        [ruleObjectKey('f1', 'raw_quickscan')]: 'Vertical scan',
        [ruleObjectKey('f2', 'raw_quickscan')]: 'Horizontal scan',
      },
    });
    const instances = ruleObjectInstances(r, files);
    expect(instances.map((i) => i.fileId + ':' + i.object.name))
      .toEqual(['f1:raw_quickscan', 'f2:raw_quickscan']);
    expect(ruleOutputs(r, files).map((o) => o.name)).toEqual(['Vertical scan', 'Horizontal scan']);
  });

  test('a blank or whitespace name falls back to the object\'s own name', () => {
    const r = rule({
      sourceFileIds: ['f1'],
      kind: 'each',
      traceNames: ['raw_quickscan', 'raw_scan'],
      outputNames: {
        [ruleObjectKey('f1', 'raw_quickscan')]: '   ',
        [ruleObjectKey('f1', 'raw_scan')]: '',
      },
    });
    expect(ruleOutputs(r, files).map((o) => o.name)).toEqual(['raw_quickscan', 'raw_scan']);
  });

  test('a limit line keeps its own name whatever the trace names say', () => {
    const r = rule({
      sourceFileIds: ['f1'],
      kind: 'each',
      traceNames: ['raw_scan', 'lim_Current'],
      outputNames: { [ruleObjectKey('f1', 'lim_Current')]: 'Not used' },
    });
    const out = ruleOutputs(r, files);
    expect(out.map((o) => o.name + ':' + o.type)).toEqual(['raw_scan:trace', 'lim_Current:limit']);
  });

  test('a merge is named by its label and ignores per-trace names', () => {
    const r = rule({
      sourceFileIds: ['f1'],
      kind: 'merge',
      label: 'Envelope',
      traceNames: ['raw_quickscan', 'raw_scan'],
      outputNames: { [ruleObjectKey('f1', 'raw_quickscan')]: 'Not used' },
    });
    expect(ruleOutputs(r, files).map((o) => o.name)).toEqual(['Envelope']);
  });
});

describe('planTabAssignments', () => {
  const rules = (targets: Array<string | null | undefined>) =>
    targets.map((t, i) => ({ id: 'r' + i, targetTab: t }));
  const fileOf = (rule: { id: string }) => ({ r0: 'vert.til', r1: 'horiz.til' } as Record<string, string>)[rule.id] || 'file.til';
  const plan = (targets: Array<string | null | undefined>) =>
    planTabAssignments(rules(targets), 'Main View', fileOf);

  test('the default destination is the tab that was active', () => {
    const { byRule, plan: p } = plan([null, undefined]);
    expect(byRule.get('r0')).toBe('current');
    expect(byRule.get('r1')).toBe('current');
    expect(p.keys).toEqual(['current']);
    expect(p.nameFor('current')).toBe('Main View');
    expect(p.isNew('current')).toBe(false);
  });

  test('an unnamed new tab borrows its source file name', () => {
    const { plan: p } = plan(['new', 'new']);
    expect(p.keys).toEqual(['new']);
    expect(p.isNew('new')).toBe(true);
    // 'new' is a single key, so two rules asking for "a new tab" share one tab — that is
    // what grouping several traces into one custom tab means.
    expect(p.nameFor('new')).toBe('vert.til');
  });

  test('a named new tab groups every rule that names it', () => {
    const { byRule, plan: p } = plan([newTabTarget('Sample A'), newTabTarget('Sample A'), newTabTarget('Sample B')]);
    expect(p.keys).toEqual(['new:Sample A', 'new:Sample B']);
    expect(p.nameFor('new:Sample A')).toBe('Sample A');
    expect(p.nameFor('new:Sample B')).toBe('Sample B');
    expect(byRule.get('r0')).toBe(byRule.get('r1'));
    expect(byRule.get('r1')).not.toBe(byRule.get('r2'));
  });

  test('an existing tab id is passed through by id', () => {
    const { byRule, plan: p } = plan(['graph_123', 'current']);
    expect(byRule.get('r0')).toBe('graph_123');
    expect(p.isNew('graph_123')).toBe(false);
    expect(p.nameFor('graph_123')).toBe('graph_123');
  });

  test('landing order follows the staged order', () => {
    const { plan: p } = plan([newTabTarget('B'), 'current', newTabTarget('A')]);
    expect(p.keys).toEqual(['new:B', 'current', 'new:A']);
  });

  test('a name that looks like a key is not mistaken for one', () => {
    const { plan: p } = plan([newTabTarget('current'), newTabTarget('new')]);
    expect(p.keys).toEqual(['new:current', 'new:new']);
    expect(p.nameFor('new:current')).toBe('current');
    expect(p.nameFor('new:new')).toBe('new');
  });

  test('isNew() answers for the key it is given, not for the planner', () => {
    // Regression: `isNew: isNewTarget` handed callers a bare function reference, which is
    // merely truthy when called — so every existing tab id looked like a tab to create and
    // a commit made a duplicate instead of using the tab the user had staged into.
    const { plan: p } = plan(['graph_123', 'new', 'current']);
    expect(p.isNew('graph_123')).toBe(false);
    expect(p.isNew('current')).toBe(false);
    expect(p.isNew('new')).toBe(true);
    expect(p.isNew('new:Sample A')).toBe(true);
  });

  test('an existing tab id is shown by name when a resolver is supplied', () => {
    const { plan: p } = planTabAssignments(
      rules(['graph_123']),
      'Main View',
      () => 'file.til',
      (id) => (id === 'graph_123' ? 'Sample A' : id),
    );
    expect(p.nameFor('graph_123')).toBe('Sample A');
  });

  test('an empty queue plans nothing', () => {
    const { byRule, plan: p } = plan([]);
    expect(byRule.size).toBe(0);
    expect(p.keys).toEqual([]);
  });
});
