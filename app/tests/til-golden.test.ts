import { describe, test, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseTILBinary } from '../src/parsers/til';
import type { TILObject } from '../src/types/til';
import { hasFixture } from './fixtures';

// Golden test: run the reconciled parser against the real .TIL example files, so
// the runtime behavior is captured (the old pure.js baseline only covered a
// simplified variant). Locks against regressions when the inline parser is deleted
// and delegated to this module.

const exampleDir = fileURLToPath(new URL('../../data/examples/', import.meta.url));
const files = (hasFixture('examples') ? readdirSync(exampleDir) : [])
  .filter((f) => f.toLowerCase().endsWith('.til'))
  .sort();

function summarize(objects: TILObject[]) {
  return objects.map((o) => ({ name: o.name, type: o.type, pointCount: o.pointCount }));
}

// Exact golden for fixture 01, captured from the reconciled runtime-faithful parser.
// Any change to detection/classification/extraction that shifts this array is a
// regression and must be reviewed against the runtime.
// cf/other point counts below reflect the fix for two compounding extraction bugs
// (see til.ts): a missing magnitude floor let denormalized-garbage byte reads pass
// as "data", and the scan only tried a tightly-packed 8-byte-stride scalar layout,
// missing the real one-value-per-16-byte-record layout (or, for cf_cable_2, real
// frequency/amplitude-interleaved data where only the amplitude half is kept, per
// the cf/other type's flat-scalar contract). cf_PreAmp's 0 is correct — its bytes
// literally read "Set to 0" (fixed gain, no per-frequency table).
// `Max_` is a second object of its own (GUID 583A871D… against `Max_Limit`'s CBB92BFB…)
// carrying the same nine points: the record's name is preceded by its own Pascal length
// byte, which the name scanner used to read as a longer label and skip. It is listed
// because the file holds it, not because anything draws it.
const EXPECTED_01 = [
  { name: 'cal_peaks', type: 'trace', pointCount: 6 },
  { name: 'cal_QP', type: 'trace', pointCount: 6 },
  { name: 'cal_quickscan', type: 'trace', pointCount: 10961 },
  { name: 'ccf_Total', type: 'cf', pointCount: 971 },
  { name: 'cf_cable_1', type: 'cf', pointCount: 93 },
  { name: 'cf_cable_2', type: 'cf', pointCount: 1229 },
  { name: 'cf_PreAmp', type: 'cf', pointCount: 0 },
  { name: 'CNDataObject/cf_bilog', type: 'other', pointCount: 485 },
  { name: 'data_PeakCount', type: 'trace', pointCount: 0 },
  { name: 'lim_Current', type: 'limit', pointCount: 4 },
  { name: 'lim_Margin', type: 'limit', pointCount: 6 },
  { name: 'Max_', type: 'trace', pointCount: 9 },
  { name: 'Max_Limit', type: 'limit', pointCount: 9 },
  { name: 'raw_peaks', type: 'trace', pointCount: 6 },
  { name: 'raw_pos_TT', type: 'trace', pointCount: 6 },
  { name: 'raw_QP', type: 'trace', pointCount: 6 },
  { name: 'raw_quickscan', type: 'trace', pointCount: 10001 },
];

const fingerprint = (value: unknown) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

describe.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('parseTILBinary on real .TIL fixtures', () => {
  test('there are example fixtures to test', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  test('fixture 01 matches the exact golden summary', () => {
    const f = files.find((n) => n.startsWith('01'))!;
    const bytes = new Uint8Array(readFileSync(exampleDir + f));
    expect(summarize(parseTILBinary(bytes).objects)).toEqual(EXPECTED_01);
  });

  for (const f of files) {
    test(`parses ${f}`, () => {
      const bytes = new Uint8Array(readFileSync(exampleDir + f));
      const result = parseTILBinary(bytes);
      const summary = summarize(result.objects);
      // Emit for review / golden capture.
      console.log(`GOLDEN ${f} ::`, JSON.stringify(summary));

      // Structural invariants that must hold for any real sweep export.
      expect(result.objects.length).toBeGreaterThan(0);
      const traces = result.objects.filter((o) => o.type === 'trace' && o.pointCount > 0);
      expect(traces.length).toBeGreaterThan(0);
      // Deterministic: parsing the same bytes twice yields identical structure.
      expect(summarize(parseTILBinary(bytes).objects)).toEqual(summary);
    });
  }
});

// ─── What the file says about itself ─────────────────────────────────────────────
// The file name is not an identity: fixture 02 is named "…Vertical…" and titles itself
// "…Horizontal…". These lock the reads that make a queued file identifiable — the
// document title, the EUT/client conditions, the free-text "Setup description" comment
// and the graph/table captions — plus the per-object text fields (expression, source
// file, description) the picker shows on each trace and limit row.
describe.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('test identity inside a real .TIL', () => {
  const load = (name: string) => parseTILBinary(new Uint8Array(readFileSync(exampleDir + name)));
  const f01 = '01 - Sample A, Vertical, 30-1000 MHz.TIL';
  const f02 = '02 - Sample A, Vertical, 30-1000 MHz.TIL';
  const f10 = '10 - Sample B, Horizontal, 30-1000 MHz.TIL';

  test('the document title is the file\'s own, not its name', () => {
    expect(load(f01).documentTitle).toBe('01 - Sample A, Vertical, 30-1000 MHz');
    // The case the name cannot be trusted for.
    expect(load(f02).documentTitle).toBe('02 - Sample A, Horizontal, 30-1000 MHz');
  });

  test('EUT conditions are read as field/value pairs', () => {
    const meta = load(f01).metaCandidates || [];
    const byKey = Object.fromEntries(meta.filter((m) => m.targetKey).map((m) => [m.targetKey, m.value]));
    // Real fixture values are pinned by fingerprint so the client name is not spelled out here.
    expect(fingerprint(byKey.equipmentId)).toBe('f25986929896fff1');
    expect(byKey.serialNumber).toBe('Sample A');
    expect(byKey.operatingMode).toBe('No Load');
    expect(byKey.polarity).toBe('Vertical');
  });

  test('the free-text setup description is found one slot past its caption', () => {
    // The EUT object stores 10 value slots against 8 captions; "Setup description" is
    // written to slot 8, so reading only its own slot reported no comment for every file.
    const notes = (load(f10).metaCandidates || []).filter((m) => m.targetKey === 'notes');
    expect(notes.map((n) => n.value)).toEqual(['Y-Capacitor cut']);
    // Fixtures whose comment field is empty must not invent one.
    expect((load(f01).metaCandidates || []).filter((m) => m.targetKey === 'notes')).toHaveLength(0);
  });

  test('graph and table captions are recovered, flowchart labels are not', () => {
    const windows = load(f01).windows || [];
    expect(windows).toContain('EN55014-1 Radiated Emissions');
    expect(windows).toContain('QuickScan Peaks');
    // A block label from the flowchart is not a window caption.
    expect(windows).not.toContain('Main Menu');
    expect(windows).not.toContain('Find Peaks');
  });

  test('a limit line carries the standards file it was loaded from', () => {
    const limit = load(f01).objects.find((o) => o.name === 'lim_Current');
    expect(limit?.origin).toBe('file');
    expect(limit?.spec).toBe('CISPR11_CLASSB_GROUP1_30M1G.dat');
    expect(limit?.note).toBe('Limit loaded from text file');
    expect(limit?.sourcePath).toMatch(/Limits\\$/);
  });

  test('a computed trace carries its expression, a measurement carries none', () => {
    const objects = load(f01).objects;
    const computed = objects.find((o) => o.name === 'cal_peaks');
    expect(computed?.origin).toBe('equation');
    expect(computed?.spec).toBe('raw_peaks+ccf_Total');

    const measured = objects.find((o) => o.name === 'raw_peaks');
    expect(measured?.origin).toBe('measurement');
    // A unit ("dBuV") is a column heading, not something the trace came from.
    expect(measured?.spec).toBeNull();
  });

  test('correction factors are never mistaken for importable sources', () => {
    const cf = load(f01).objects.find((o) => o.type === 'cf');
    expect(cf?.origin).toBe('correction');
  });
});

// The importer scopes an import by graph window ("bring in what this graph shows").
// These lock the window inventory: the captions come from the file, and the windows that
// are written as back-references (no class name in front of them) must be found too —
// otherwise a 12-graph document offers three of them.
describe.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('graph windows in a real .TIL', () => {
  const load = (name: string) => parseTILBinary(new Uint8Array(readFileSync(exampleDir + name)));
  // The multi-graph fixture is the 12.5 MB file already in the repo; the newer 19.8 MB
  // document the format work was done against is not committed (it is real lab data), so
  // the same assertions run against it only when it is present.
  const multiGraphDir = fileURLToPath(new URL('../../data/', import.meta.url));
  const multiGraphFiles = ['testfile 2.til', '20 - Radiated Emission TEST - DO160D.TIL']
    .filter((f) => existsSync(multiGraphDir + f));
  const do160 = (name: string) => parseTILBinary(new Uint8Array(readFileSync(multiGraphDir + name)));

  test('a single-graph fixture reports its graph and its table', () => {
    const graphs = load('01 - Sample A, Vertical, 30-1000 MHz.TIL').graphs || [];
    expect(graphs).toEqual([
      // The record repeats the caption as the graph's own title, and writes no line under it —
      // the string after it is the X axis title, which the adjacency rule correctly refuses.
      {
        name: 'EN55014-1 Radiated Emissions',
        kind: 'graph',
        series: ['Limit', 'Suspects', 'Result QP', 'Result PK'],
        // This record's Graph Setup block, and TILE's own render of this very file agrees with
        // every field: the axis runs 30 MHz – 1 GHz (its left label reads 30.00M), Y tops out at
        // 70 dBµV, the plotting box is TILE's 60/10/18/70 and the legend its 60/82/18/13. The
        // Y title is two characters longer than the DO160D/DO160G one, which is what moved the
        // legend fields two bytes and hid this whole block from the reader.
        setup: {
          title: 'EN55014-1 Radiated Emissions',
          xMinHz: 30e6,
          xMaxHz: 1e9,
          yMax: 70,
          plotBox: { height: 60, left: 10, top: 18, width: 70 },
          legendBox: { height: 60, left: 82, top: 18, width: 13 },
          legendBackgroundEnum: 19, // Off White, TILE's default
          xTitle: 'Frequency MHz',
          yTitle: 'Amplitude (dBuV/m)',
        },
        // This graph's own Display Data list: one entry per series, in the order the record
        // lists them, each labelled with that series' caption. The limit line's object is not
        // named by this document's handle table; the other three resolve (19 = Max_Top,
        // 7 = cal_QP, 21 = cal_quickscan).
        display: [
          { handle: null, label: 'Limit', name: null },
          { handle: 19, label: 'Suspects', name: 'Max_Top' },
          { handle: 7, label: 'Result QP', name: 'cal_QP' },
          { handle: 21, label: 'Result PK', name: 'cal_quickscan' },
        ],
        members: ['Max_Top', 'cal_QP', 'cal_quickscan'],
      },
      // The table window carries a line under its title too ("Benchmark"), so the reader is
      // not returning "the next string" — it returns the one that abuts the title. It carries a
      // settings block of its own as well, with the plain titles and the 0–100 Y a window that
      // is not a graph gets; nothing draws from it (only graph windows are previewed).
      {
        name: 'QuickScan Peaks',
        kind: 'table',
        series: [],
        setup: {
          title: 'QuickScan Peaks',
          line1: 'Benchmark',
          xMinHz: 30e6,
          xMaxHz: 1e9,
          yMax: 100,
          plotBox: { height: 60, left: 15, top: 20, width: 80 },
          legendBox: { height: 15, left: 16, top: 21, width: 10 },
          legendBackgroundEnum: 15,
          xTitle: 'Frequency',
          yTitle: 'Amplitude',
        },
        // A table has columns, not curves, but it keeps the same kind of list and reads out the
        // same way. Only a graph's list is staged from.
        display: [
          { handle: 19, label: 'AVG', name: 'Max_Top' },
          { handle: 8, label: 'Limit', name: null },
          { handle: 11, label: 'Margin', name: 'lim_Margin' },
          { handle: 2, label: 'Ant Fac', name: null },
          { handle: 3, label: 'Cable Fac', name: null },
        ],
        members: ['Max_Top', 'lim_Margin'],
      },
    ]);
  });

  for (const fixture of multiGraphFiles) test(`all twelve graphs of ${fixture} are found, with kinds`, () => {
    const graphs = do160(fixture).graphs || [];
    const names = graphs.map((g) => g.name);
    expect(names).toContain('DO160D Radiated emissions [H]');
    expect(names).toContain('DO160D Radiated emissions [V] Notch1');
    expect(names).toContain('DO160D Radiated emissions [H] Notch5');
    expect(graphs.filter((g) => g.kind === 'graph').length).toBe(12);
    // The table is not offered as a graph to import from.
    expect(graphs.filter((g) => g.kind === 'table').map((g) => g.name)).toEqual(['QuickScan Peaks']);
  });

  for (const fixture of multiGraphFiles) test(`every graph of ${fixture} lists the series it draws`, () => {
    const graphs = (do160(fixture).graphs || []).filter((g) => g.kind === 'graph');
    expect(graphs.length).toBe(12);
    for (const g of graphs) {
      // A graph window's record always carries its legend; an empty list would mean the read
      // stopped short (the twelve records sit ~1.2 kB apart, each with its own captions).
      expect(g.series!.length).toBeGreaterThan(0);
      for (const series of g.series!) {
        expect(['Limit', 'Emission', 'Suspects', 'Result QP', 'Result PK']).toContain(series.replace(/\s*-\s*\d+\s*dB$/i, ''));
      }
    }
  });


  for (const fixture of multiGraphFiles) test(`every graph of ${fixture} carries its own setup line`, () => {
    const graphs = (do160(fixture).graphs || []).filter((g) => g.kind === 'graph');
    expect(graphs.length).toBe(12);
    for (const g of graphs) {
      // The line under the title is the polarisation, and it must agree with the caption —
      // two independent places in the same record, so a wrong offset cannot pass both.
      const polarity = /\[V\]/.test(g.name) ? 'Vertical polarization' : 'Horizontal polarization';
      expect(g.setup?.title).toBe(g.name);
      expect(g.setup?.line1).toBe(polarity);
    }
    // And the two polarisations really are both present, so this is not one value repeated.
    const lines = new Set(graphs.map((g) => g.setup?.line1));
    expect(lines).toEqual(new Set(['Horizontal polarization', 'Vertical polarization']));
  });

  for (const fixture of multiGraphFiles) test(`every graph of ${fixture} names the objects it draws`, () => {
    const { graphs = [], objects } = do160(fixture);
    const known = new Set(objects.map((o) => o.name));
    const drawn = new Set<string>();
    for (const g of graphs.filter((g) => g.kind === 'graph')) {
      // A graph's own Display Data selection: the objects it draws, not the test's whole pool.
      expect(g.members!.length).toBeGreaterThan(0);
      for (const name of g.members!) {
        expect(known.has(name)).toBe(true);
        drawn.add(name);
      }
      // The caption's polarisation and the objects selected must agree — two independent reads
      // of the same record (a string, and a list of handles), so a bad offset cannot pass both.
      const polarity = /\[V\]/.test(g.name) ? '_V' : '_H';
      expect(g.members!.filter((n) => /_[HV]$/.test(n) && !n.endsWith(polarity))).toEqual([]);
    }
    // The twelve graphs together name a fraction of the file. Staging one of them used to bring
    // in the whole pool, and this is the test that says so no longer happens.
    expect(drawn.size).toBeLessThan(objects.length / 2);
  });

  for (const fixture of multiGraphFiles) test(`a notch graph draws only sweeps of its own polarisation (${fixture})`, () => {
    const { graphs = [], objects } = do160(fixture);
    const sweepNames = new Set(objects.filter((o) => o.type === 'trace').map((o) => o.name));
    const notches = graphs.filter((g) => g.kind === 'graph' && /Notch/.test(g.name));
    expect(notches.length).toBe(10);
    for (const g of notches) {
      // The caption and the selection are two independent fields of the same record: a [V]
      // window cannot name an H sweep. (Which *bands* it names is checked against the axes in
      // the full document below — this fixture is a trimmed copy whose sweeps stop short.)
      const polarity = /\[V\]/.test(g.name) ? '_V' : '_H';
      for (const name of g.members!.filter((n) => sweepNames.has(n))) {
        expect(name.endsWith(polarity)).toBe(true);
      }
    }
  });

  for (const fixture of multiGraphFiles) test(`a window is not confused with a data object (${fixture})`, () => {    const names = (do160(fixture).graphs || []).map((g) => g.name);
    // Data objects in these documents are underscore names; they must never be offered
    // as windows, however close to a window record they sit.
    expect(names).not.toContain('lim_DO160D_catH');
    expect(names).not.toContain('Max_Limit');
    expect(names).not.toContain('20 - Radiated Emission TEST - DO160D');
  });
});

// ─── The series a real graph window draws ────────────────────────────────────────
// The window record lists the series its legend shows. This is the one part of "what does
// this graph draw" the file answers, and the import preview reads it out of here.
describe.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('graph windows in a real .TIL carry their series', () => {
  const f01 = '01 - Sample A, Vertical, 30-1000 MHz.TIL';

  test('the graph lists its series in legend order', () => {
    const result = parseTILBinary(new Uint8Array(readFileSync(exampleDir + f01)));
    const graph = (result.graphs || []).find((g) => g.name === 'EN55014-1 Radiated Emissions');
    expect(graph?.kind).toBe('graph');
    expect(graph?.series).toEqual(['Limit', 'Suspects', 'Result QP', 'Result PK']);
  });

  test('the table window is not a graph and lists no series', () => {
    const result = parseTILBinary(new Uint8Array(readFileSync(exampleDir + f01)));
    const table = (result.graphs || []).find((g) => g.name === 'QuickScan Peaks');
    expect(table?.kind).toBe('table');
    expect(table?.series).toEqual([]);
  });
});

// ─── What each window draws, against the axes it draws them on ─────────────────────
// A window's membership is a list of object handles; the axes are a double in the same record.
// Reading the second as "the sweeps of this document's own family whose frequency span meets
// these axes" reproduces the first exactly, on all ten notch windows — twenty independent
// agreements (polarisation and band, per window) is what makes this a decode, not a guess.
// The test runs on the full document: the 12-graph fixture above is a trimmed copy whose sweeps
// stop short of their band, so a band comparison there would fail for a reason that is not the
// parser's.
describe.skipIf(!hasFixture('RE Emissions DO160G.TIL'))('a window draws the sweeps its own axes cover', () => {
  const do160g = fileURLToPath(new URL('../../data/RE Emissions DO160G.TIL', import.meta.url));

  test('every notch window names exactly the sweeps that meet its axes', () => {
    const { graphs = [], objects } = parseTILBinary(new Uint8Array(readFileSync(do160g)));
    const traces = objects.filter((o) => o.type === 'trace' && o.pointCount > 0);
    const span = (o: TILObject): [number, number] => {
      const data = o.data as Array<{ x: number; y: number }>;
      return [data[0].x, data[data.length - 1].x];
    };
    // The family the document's graphs select from — taken from the document as a whole, so a
    // single graph's list is never compared against itself.
    const family = new Set<string>();
    for (const g of graphs.filter((g) => g.kind === 'graph')) for (const n of g.members || []) family.add(n);
    expect(family.has('cal_peak_B1A_H')).toBe(true);
    // The raw sweeps cover the same bands and are deliberately not selected.
    expect(family.has('raw_peak_B1A_H')).toBe(false);

    const notches = graphs.filter((g) => g.kind === 'graph' && /Notch/.test(g.name));
    expect(notches.length).toBe(10);
    for (const g of notches) {
      const [lo, hi] = [g.setup!.xMinHz! / 1e6, g.setup!.xMaxHz! / 1e6];
      const polarity = /\[V\]/.test(g.name) ? '_V' : '_H';
      const expected = traces
        .filter((o) => family.has(o.name) && o.name.endsWith(polarity))
        .filter((o) => span(o)[1] >= lo && span(o)[0] <= hi)
        .map((o) => o.name)
        .sort();
      const selected = g.members!.filter((n) => traces.some((o) => o.name === n)).sort();
      expect(selected).toEqual(expected);
    }
  });

  test('the base graphs name every sweep of their own polarisation', () => {
    const { graphs = [] } = parseTILBinary(new Uint8Array(readFileSync(do160g)));
    const h = graphs.find((g) => g.name === 'DO160D Radiated emissions [H]')!;
    const v = graphs.find((g) => g.name === 'DO160D Radiated emissions [V]')!;
    // 30 MHz – 6 GHz and 2 MHz – 6 GHz: the whole H family and the whole V family (V adds B0).
    expect(h.members!.filter((n) => /cal_peak/.test(n)).length).toBe(14);
    expect(v.members!.filter((n) => /cal_peak/.test(n)).length).toBe(15);
    expect(v.members).toContain('cal_peak_B0_V');
    expect(h.members).not.toContain('cal_peak_B0_V');
  });
});

// ─── The Graph Setup block: the axes and boxes each window was drawn with ─────────
// Per window, and *in* the record — which is what lets the import preview draw a figure for a
// graph the file stores no picture of. The [H] graph is the calibration case: DO160G's own
// stored screenshot of it is labelled 100.00M … 6.00G and Y 0–80, and that is what the block
// reads back, from two independent places in one file.
describe.skipIf(!hasFixture('RE Emissions DO160G.TIL'))('the Graph Setup block of a window record', () => {
  const do160g = fileURLToPath(new URL('../../data/RE Emissions DO160G.TIL', import.meta.url));
  const loadG = () => parseTILBinary(new Uint8Array(readFileSync(do160g))).graphs || [];

  test('the base graph decodes to the axes its own stored picture shows', () => {
    const h = loadG().find((g) => g.name === 'DO160D Radiated emissions [H]');
    expect(h?.setup?.xMinHz).toBe(100e6);
    expect(h?.setup?.xMaxHz).toBe(6e9);
    expect(h?.setup?.yMax).toBe(80);
    expect(h?.setup?.plotBox).toEqual({ height: 60, left: 10, top: 18, width: 70 });
    expect(h?.setup?.legendBox).toEqual({ height: 60, left: 82, top: 18, width: 13 });
    expect(h?.setup?.legendBackgroundEnum).toBe(19); // Off White, TILE's default
    expect(h?.setup?.xTitle).toBe('Frequency MHz');
    expect(h?.setup?.yTitle).toBe('Amplitude (dBuV)');
  });

  test('every graph carries its own axes, and the notch windows are their own sweeps', () => {
    const graphs = loadG().filter((g) => g.kind === 'graph');
    expect(graphs.length).toBe(12);
    const ranges: Array<[number, number]> = [];
    for (const g of graphs) {
      const s = g.setup || {};
      // A record whose block was read at the wrong offset would fail these three.
      expect(s.xMinHz).toBeGreaterThan(0);
      expect(s.xMaxHz!).toBeGreaterThan(s.xMinHz!);
      expect(s.yMax).toBeGreaterThan(0);
      expect(s.plotBox?.width).toBe(70);
      ranges.push([s.xMinHz!, s.xMaxHz!]);
    }
    // The five notch windows of each polarisation, read per record rather than guessed.
    for (const [lo, hi] of [[90e6, 160e6], [310e6, 350e6], [990e6, 1120e6], [1500e6, 1700e6], [5000e6, 5120e6]]) {
      expect(ranges.filter(([a, b]) => a === lo && b === hi).length).toBe(2);
    }
    // A per-graph Y top, not one shared default: of the two 310–350 MHz windows, one tops out
    // at 65 dBµV and the other at 80 — the same frequency window, two different graphs.
    const notch = graphs.filter((g) => g.setup?.xMinHz === 310e6);
    expect(notch.map((g) => g.setup?.yMax).sort()).toEqual([65, 80]);
  });

  // The DO160D `[V]` window is what the pair of unit enums is for: its record stores `2 … 6`, and
  // TILE prints `2.00M … 6.00G` on its own render of that window, because the two ends are written
  // in different units — an MHz enum beside the 2, a GHz one beside the 6. Read as two MHz ends it
  // is a 2–6 MHz axis, and the figure then draws the first thousandth of the sweep: a flat noise
  // floor where the real graph has the whole emission mass. No arithmetic on the two numbers can
  // tell those readings apart, so this is the case that pins the enums rather than the fallback.
  test.skipIf(!hasFixture('20 - Radiated Emission TEST - DO160D.TIL'))('an axis whose two ends are written in different units reads back as TILE prints it', () => {
    const do160d = fileURLToPath(new URL('../../data/20 - Radiated Emission TEST - DO160D.TIL', import.meta.url));
    const graphs = parseTILBinary(new Uint8Array(readFileSync(do160d))).graphs || [];
    const v = graphs.find((g) => g.name === 'DO160D Radiated emissions [V]');
    expect([v?.setup?.xMinHz, v?.setup?.xMaxHz]).toEqual([2e6, 6e9]);
    // Windows whose ends share a unit are not moved by the newer reading: the base [H] graph keeps
    // 30 MHz – 6 GHz, and the notch windows keep their own band, in both polarisations.
    const h = graphs.find((g) => g.name === 'DO160D Radiated emissions [H]');
    expect([h?.setup?.xMinHz, h?.setup?.xMaxHz]).toEqual([30e6, 6e9]);
    for (const g of graphs.filter((g) => /Notch1$/.test(g.name))) {
      expect([g.setup?.xMinHz, g.setup?.xMaxHz]).toEqual([90e6, 160e6]);
    }
  });

  test('a table window carries the window-default block, and no graph reads it', () => {
    const table = loadG().find((g) => g.kind === 'table');
    expect(table?.name).toBe('QuickScan Peaks');
    // A table's record holds the same kind of block with the plain titles and the 0–100 Y a
    // window that is not a graph is written with — the reader reports the block it finds, and
    // nothing draws from a table's: only graph windows are previewed.
    expect(table?.setup?.xMinHz).toBe(30e6);
    expect(table?.setup?.xMaxHz).toBe(1e9);
    expect(table?.setup?.yMax).toBe(100);
    expect(table?.setup?.plotBox).toEqual({ height: 60, left: 15, top: 20, width: 80 });
    expect(table?.setup?.xTitle).toBe('Frequency');
    // Every graph in the same file keeps its own axes — none of them the table's defaults.
    for (const g of loadG().filter((g) => g.kind === 'graph')) {
      expect(g.setup?.plotBox?.width).toBe(70);
      expect(g.setup?.legendBox).toEqual({ height: 60, left: 82, top: 18, width: 13 });
    }
  });

  // The two controlled-diff saves the owner made on one graph of the 19.8 MB DO160D document:
  // Legend → Left 37 % and Legend → Background Lt Blue. Neither file is committed (real lab
  // data), so these run only where the file is present — the same rule as the other fixtures.
  const legendDiff = '/mnt/host/20 - Radiated Emission TEST - DO160D font 14.TIL';
  const legendDiffAlt = fileURLToPath(new URL('../../data/20 - Radiated Emission TEST - DO160D font 14.TIL', import.meta.url));
  const legendDiffPath = existsSync(legendDiff) ? legendDiff : legendDiffAlt;
  const legendDiffTest = existsSync(legendDiffPath) ? test : test.skip;

  legendDiffTest('the window saved with Legend Left 37 % and Lt Blue reads back that way', () => {
    const graphs = parseTILBinary(new Uint8Array(readFileSync(legendDiffPath))).graphs || [];
    const h = graphs.find((g) => g.name === 'DO160D Radiated emissions [H]');
    expect(h?.setup?.xMinHz).toBe(30e6);
    expect(h?.setup?.xMaxHz).toBe(6e9);
    expect(h?.setup?.legendBox).toEqual({ height: 60, left: 37, top: 18, width: 13 });
    expect(h?.setup?.legendBackgroundEnum).toBe(9); // Lt Blue
    // The change moved that one graph: every other graph in the same file still reads 82/19.
    // (The file's table window holds the window-default block, 16/15 — it is not a graph.)
    const others = graphs.filter((g) => g.kind === 'graph' && g.setup?.legendBox);
    expect(others.length).toBeGreaterThan(1);
    for (const g of others) {
      if (g.name === 'DO160D Radiated emissions [H]') continue;
      expect(g.setup?.legendBox?.left).toBe(82);
      expect(g.setup?.legendBackgroundEnum).toBe(19);
    }
  });
});
