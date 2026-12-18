import { describe, test, expect } from 'vitest';
import { validateExportedSnapshot, validateImportedProject, validateViewSnapshot } from '../src/services/project-file';

/** The smallest payload the app would ever export: one view, no traces. */
function minimal() {
  return {
    type: 'project',
    version: 5,
    project: {
      name: 'Minimal',
      currentGraphId: 'default',
      graphs: {
        default: { id: 'default', name: 'Main View', traces: [], limits: {} },
      },
    },
  };
}

/** A payload shaped like an exported project with one plotted trace. */
function withTrace() {
  const data = minimal();
  data.project.graphs.default.traces = [
    {
      id: 'tr-1',
      label: 'Emission',
      freqs: [30, 55.5, 100],
      amps: [42.5, 38.1, 33],
      hidden: false,
    },
  ] as never;
  return data;
}

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected the payload to be rejected');
}

describe('validateImportedProject', () => {
  test('accepts a minimal one-view project and returns it normalized', () => {
    const project = validateImportedProject(minimal());
    expect(project.name).toBe('Minimal');
    expect(project.graphs.default.traces).toEqual([]);
    // Normalization fills in the defaults the viewer expects.
    expect(typeof project.defaultViewport.xMin).toBe('number');
    expect(project.schemaVersion).toBe(2);
    expect(project.tests).toEqual({});
  });

  test('accepts a project carrying trace sample arrays', () => {
    const project = validateImportedProject(withTrace());
    const trace = project.graphs.default.traces[0] as unknown as { id: string; freqs: number[] };
    expect(trace.id).toBe('tr-1');
    // normalizeGraphShape stores live samples as Float64Array; the saved JSON arrays were
    // converted on the way in (see model-array.test.ts for the round trip).
    expect(trace.freqs).toBeInstanceOf(Float64Array);
    expect(Array.from(trace.freqs)).toEqual([30, 55.5, 100]);
  });

  test('rejects payloads that carry no project at all', () => {
    expect(messageOf(() => validateImportedProject(null))).toMatch(/not a TraceDeck project file/);
    expect(messageOf(() => validateImportedProject('hello'))).toMatch(/not a TraceDeck project file/);
    expect(messageOf(() => validateImportedProject({ type: 'project' }))).toMatch(/no "project" section/);
    expect(messageOf(() => validateImportedProject({ project: {} }))).toMatch(/no views/);
    expect(messageOf(() => validateImportedProject({ project: { graphs: [] } }))).toMatch(/no views/);
  });

  test('rejects a project with zero views', () => {
    expect(messageOf(() => validateImportedProject({ project: { graphs: {} } }))).toMatch(
      /holds no views/,
    );
  });

  test('rejects views whose records are not objects', () => {
    const data = { project: { graphs: { default: 'nope' } } };
    expect(messageOf(() => validateImportedProject(data))).toMatch(/view "default" is not a view record/);
  });

  test('rejects a view whose traces are not a list', () => {
    const data = minimal();
    (data.project.graphs.default as { traces: unknown }).traces = 'oops';
    expect(messageOf(() => validateImportedProject(data))).toMatch(/Main View.*traces is not a list/);
  });

  test('rejects a trace entry that is not an object or has no id', () => {
    const data = minimal();
    (data.project.graphs.default.traces as unknown[]) = [null];
    expect(messageOf(() => validateImportedProject(data))).toMatch(/trace #1 is not a trace record/);

    const noId = minimal();
    (noId.project.graphs.default.traces as unknown[]) = [{ label: 'x', freqs: [1], amps: [2] }];
    expect(messageOf(() => validateImportedProject(noId))).toMatch(/trace #1 has no id/);
  });

  test('rejects truncated or non-numeric trace sample data', () => {
    const truncated = withTrace();
    (truncated.project.graphs.default.traces[0] as { amps: number[] }).amps = [42.5];
    expect(messageOf(() => validateImportedProject(truncated))).toMatch(/3 sample frequencies and 1 amplitudes/);

    const nonNumeric = withTrace();
    (nonNumeric.project.graphs.default.traces[0] as { freqs: unknown[] }).freqs = ['30', 55.5, 100];
    expect(messageOf(() => validateImportedProject(nonNumeric))).toMatch(/non-numeric sample data/);

    const notAList = withTrace();
    (notAList.project.graphs.default.traces[0] as { amps: unknown }).amps = 12;
    expect(messageOf(() => validateImportedProject(notAList))).toMatch(/amps is not a list/);
  });

  test('rejects malformed limits, markers and organiser sections', () => {
    const limits = minimal();
    (limits.project.graphs.default as { limits: unknown }).limits = [];
    expect(messageOf(() => validateImportedProject(limits))).toMatch(/limits is not a list of lines/);

    const limitData = minimal();
    (limitData.project.graphs.default as { limits: unknown }).limits = { l1: { data: 'bad' } };
    expect(messageOf(() => validateImportedProject(limitData))).toMatch(/limit line "l1" has malformed points/);

    const markers = minimal();
    (markers.project.graphs.default as unknown as { markers: unknown }).markers = {};
    expect(messageOf(() => validateImportedProject(markers))).toMatch(/malformed marker list/);

    const tests = minimal();
    (tests.project as unknown as { tests: unknown }).tests = 'nope';
    expect(messageOf(() => validateImportedProject(tests))).toMatch(/tests section is malformed/);

    const fieldKeys = minimal();
    (fieldKeys.project as unknown as { sharedFieldKeys: unknown }).sharedFieldKeys = 'eut';
    expect(messageOf(() => validateImportedProject(fieldKeys))).toMatch(/shared field list is malformed/);
  });

  test('rejects prototype-pollution keys in view, limit and trace maps', () => {
    const graphs = JSON.parse(
      '{"project":{"graphs":{"__proto__":{"id":"__proto__","name":"P","traces":[],"limits":{}}}}}',
    );
    expect(messageOf(() => validateImportedProject(graphs))).toMatch(/reserved name "__proto__"/);

    const limits = JSON.parse(
      '{"project":{"graphs":{"default":{"id":"default","name":"M","traces":[],"limits":{"__proto__":{"data":[]}}}}}}',
    );
    expect(messageOf(() => validateImportedProject(limits))).toMatch(/reserved name "__proto__"/);

    const trace = withTrace();
    (trace.project.graphs.default.traces[0] as { id: string }).id = 'constructor';
    expect(messageOf(() => validateImportedProject(trace))).toMatch(/reserved name "constructor"/);
  });

  test('currentGraphId pointing at an inherited Object property is repointed, not honoured', () => {
    const data = minimal() as unknown as Record<string, unknown>;
    (data.project as { currentGraphId: string }).currentGraphId = 'constructor';
    const project = validateImportedProject(data);
    expect(project.currentGraphId).toBe('default');
    expect(project.graphs.default.id).toBe('default');
  });

  test('rejects deeply nested payloads that would overflow on the next save', () => {
    const data = minimal();
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 80; i++) nested = { child: nested };
    (data.project.graphs.default as unknown as { doc: unknown }).doc = { customFields: nested };
    expect(messageOf(() => validateImportedProject(data))).toMatch(/nested too deeply/);
  });

  test('depth guard still runs with valid trace samples and sample errors keep the trace location', () => {
    const data = withTrace();
    let nested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 80; i++) nested = { child: nested };
    (data.project.graphs.default as unknown as { doc: unknown }).doc = { customFields: nested };
    expect(messageOf(() => validateImportedProject(data))).toMatch(/nested too deeply/);

    const bad = withTrace();
    (bad.project.graphs.default.traces[0] as { amps: unknown[] }).amps = [42.5, 38.1, { nope: true }];
    expect(messageOf(() => validateImportedProject(bad)))
      .toMatch(/View "Main View" trace #1 \(tr-1\) has non-numeric sample data/);
  });

  test('rejects out-of-range or non-positive coordinates instead of plotting garbage', () => {
    const zeroFreq = withTrace();
    (zeroFreq.project.graphs.default.traces[0] as { freqs: number[] }).freqs = [30, 0, 100];
    expect(messageOf(() => validateImportedProject(zeroFreq))).toMatch(/zero or negative/);

    const negativeFreq = withTrace();
    (negativeFreq.project.graphs.default.traces[0] as { freqs: number[] }).freqs = [30, 55.5, -100];
    expect(messageOf(() => validateImportedProject(negativeFreq))).toMatch(/zero or negative/);

    const hugeFreq = withTrace();
    (hugeFreq.project.graphs.default.traces[0] as { freqs: number[] }).freqs = [30, 55.5, 1e13];
    expect(messageOf(() => validateImportedProject(hugeFreq))).toMatch(/outside the plottable range/);

    const hugeAmp = withTrace();
    (hugeAmp.project.graphs.default.traces[0] as { amps: number[] }).amps = [42.5, 1e9, 33];
    expect(messageOf(() => validateImportedProject(hugeAmp))).toMatch(/amplitude outside the plottable range/);

    const badLimit = minimal();
    (badLimit.project.graphs.default as { limits: unknown }).limits = {
      l1: { data: [{ x: 0, y: 40 }] },
    };
    expect(messageOf(() => validateImportedProject(badLimit))).toMatch(/limit line "l1".*outside the plottable range/);
  });

  test('accepts well-formed zoom windows and rejects malformed ones', () => {
    const good = minimal();
    (good.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = [
      { name: 'Band 1', xMin: 30, xMax: 100, yMin: 0, yMax: 60, visible: true, enabled: true },
      { xMin: 200, xMax: 300, yMin: -10, yMax: 40, visible: false, enabled: true },
    ];
    const project = validateImportedProject(good);
    expect(project.graphs.default.zoomWindows).toHaveLength(2);

    const notRecord = minimal();
    (notRecord.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = ['oops'];
    expect(messageOf(() => validateImportedProject(notRecord))).toMatch(/zoom window #1 is not a zoom window record/);

    const badName = minimal();
    (badName.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = [
      { name: 42, xMin: 30, xMax: 100, yMin: 0, yMax: 60 },
    ];
    expect(messageOf(() => validateImportedProject(badName))).toMatch(/zoom window #1 has a name that is not text/);

    const missingBound = minimal();
    (missingBound.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = [
      { name: 'Band', xMin: 30, xMax: '100', yMin: 0, yMax: 60 },
    ];
    expect(messageOf(() => validateImportedProject(missingBound))).toMatch(/non-numeric xMax bound/);

    const outOfRange = minimal();
    (outOfRange.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = [
      { name: 'Band', xMin: 0, xMax: 100, yMin: 0, yMax: 60 },
    ];
    expect(messageOf(() => validateImportedProject(outOfRange))).toMatch(/bounds outside the plottable range/);

    const inverted = minimal();
    (inverted.project.graphs.default as unknown as { zoomWindows: unknown }).zoomWindows = [
      { name: 'Band', xMin: 100, xMax: 30, yMin: 0, yMax: 60 },
    ];
    expect(messageOf(() => validateImportedProject(inverted))).toMatch(/bounds that do not form a usable frame/);
  });

  test('rejects primitive organiser entries with a readable message', () => {
    const tests = minimal();
    (tests.project as unknown as { tests: unknown }).tests = { t1: 'oops' };
    expect(messageOf(() => validateImportedProject(tests))).toMatch(/tests entry "t1" is not a valid record/);

    const runs = minimal();
    (runs.project as unknown as { runs: unknown }).runs = { r1: true };
    expect(messageOf(() => validateImportedProject(runs))).toMatch(/runs entry "r1" is not a valid record/);

    const modes = minimal();
    (modes.project as unknown as { modes: unknown }).modes = { m1: [] };
    expect(messageOf(() => validateImportedProject(modes))).toMatch(/modes entry "m1" is not a valid record/);

    const badPols = minimal();
    (badPols.project as unknown as { tests: unknown }).tests = { t1: { name: 'CE', expectedPols: 'L' } };
    expect(messageOf(() => validateImportedProject(badPols))).toMatch(/test "t1" has a malformed polarity list/);
  });
});

describe('validateExportedSnapshot', () => {
  /** An offline HTML export carries serializeSnapshot(): the project plus export metadata. */
  function exported() {
    const base = minimal();
    return {
      type: 'project',
      version: 1,
      createdAt: '2026-12-18T00:00:00.000Z',
      project: base.project,
      theme: 'dark',
    };
  }

  test('accepts an export snapshot and keeps its wrapper fields', () => {
    const raw = exported();
    const snapshot = validateExportedSnapshot(raw);
    expect(snapshot.type).toBe('project');
    expect(snapshot.version).toBe(1);
    expect(snapshot.createdAt).toBe('2026-12-18T00:00:00.000Z');
    expect(snapshot.theme).toBe('dark');
    expect(snapshot.project.name).toBe('Minimal');
    expect(snapshot.project.schemaVersion).toBe(2);
    expect(snapshot.project.tests).toEqual({});
  });

  test('rejects non-object snapshots with a readable message', () => {
    expect(messageOf(() => validateExportedSnapshot(null))).toMatch(/does not contain a TraceDeck project/);
    expect(messageOf(() => validateExportedSnapshot('oops'))).toMatch(/does not contain a TraceDeck project/);
    expect(messageOf(() => validateExportedSnapshot([]))).toMatch(/does not contain a TraceDeck project/);
  });

  test('applies the project shape checks to the embedded project', () => {
    const noProject = { type: 'project', version: 1 };
    expect(messageOf(() => validateExportedSnapshot(noProject))).toMatch(/no "project" section/);

    const badTraces = exported();
    (badTraces.project.graphs.default as { traces: unknown }).traces = 'oops';
    expect(messageOf(() => validateExportedSnapshot(badTraces))).toMatch(/traces is not a list/);

    const badSamples = exported();
    badSamples.project.graphs.default.traces = [
      { id: 'tr-1', label: 'Emission', freqs: [30], amps: [1, 2] },
    ] as never;
    expect(messageOf(() => validateExportedSnapshot(badSamples))).toMatch(/1 sample frequencies and 2 amplitudes/);

    const reserved = JSON.parse(
      '{"project":{"graphs":{"__proto__":{"id":"__proto__","name":"P","traces":[],"limits":{}}}}}',
    );
    expect(messageOf(() => validateExportedSnapshot(reserved))).toMatch(/reserved name "__proto__"/);
  });
});

describe('validateViewSnapshot', () => {
  /** A legacy version-1 share snapshot: flat traces and limits, no project section. */
  function legacy() {
    return {
      version: 1,
      traces: [{ id: 'tr-1', label: 'Emission', freqs: [30, 100], amps: [42, 33] }],
      limits: [{ key: 'limit-1', checked: true, def: { label: 'EN 55032 B', color: '#f00', data: [{ x: 30, y: 40 }] } }],
      markers: [],
      zoomWindows: [],
      doc: { eut: 'EUT-1' },
      markerSettings: { color: '#f00', shape: 'circle' },
      axis: { xMin: 30, xMax: 100, yMin: 0, yMax: 80 },
      theme: 'dark',
    };
  }

  test('accepts a project snapshot and applies the .lvproj shape checks', () => {
    const raw = minimal();
    const snapshot = validateViewSnapshot(raw);
    expect(snapshot.project).toBeTruthy();
    expect((snapshot.project as { name: string }).name).toBe('Minimal');

    const bad = minimal();
    (bad.project.graphs.default as { traces: unknown }).traces = 'oops';
    expect(messageOf(() => validateViewSnapshot(bad))).toMatch(/traces is not a list/);
  });

  test('accepts a well-formed legacy version-1 snapshot', () => {
    const raw = legacy();
    expect(validateViewSnapshot(raw)).toBe(raw);
  });

  test('rejects non-object snapshots and project snapshots without a project section', () => {
    expect(messageOf(() => validateViewSnapshot(null))).toMatch(/does not contain a TraceDeck project/);
    expect(messageOf(() => validateViewSnapshot('oops'))).toMatch(/does not contain a TraceDeck project/);
    expect(messageOf(() => validateViewSnapshot({ version: 2, project: null }))).toMatch(/no "project" section/);
  });

  test('rejects a legacy snapshot with malformed traces, limits or blocks', () => {
    const badTraces = legacy();
    (badTraces as { traces: unknown }).traces = 'oops';
    expect(messageOf(() => validateViewSnapshot(badTraces))).toMatch(/traces section is malformed/);

    const badTrace = legacy();
    (badTrace.traces[0] as { freqs: unknown }).freqs = [30, 'x'];
    expect(messageOf(() => validateViewSnapshot(badTrace))).toMatch(/non-numeric sample data/);

    const noId = legacy();
    delete (noId.traces[0] as { id?: unknown }).id;
    expect(messageOf(() => validateViewSnapshot(noId))).toMatch(/has no id/);

    const badLimits = legacy();
    (badLimits as { limits: unknown }).limits = { not: 'a list' };
    expect(messageOf(() => validateViewSnapshot(badLimits))).toMatch(/limits section is malformed/);

    const badDoc = legacy();
    (badDoc as { doc: unknown }).doc = 'oops';
    expect(messageOf(() => validateViewSnapshot(badDoc))).toMatch(/doc block is malformed/);
  });

  test('rejects reserved map keys or malformed zoom windows in a legacy snapshot', () => {
    const badZoom = legacy();
    (badZoom as { zoomWindows: unknown }).zoomWindows = [
      { name: 'Band', xMin: 30, xMax: 100, yMin: 0, yMax: 'high' },
    ];
    expect(messageOf(() => validateViewSnapshot(badZoom))).toMatch(/zoom window #1 has a missing or non-numeric yMax bound/);

    const badLimit = legacy();
    (badLimit.limits[0] as { key: string }).key = '__proto__';
    expect(messageOf(() => validateViewSnapshot(badLimit))).toMatch(/reserved name "__proto__"/);

    const badTrace = legacy();
    (badTrace.traces[0] as { id: string }).id = 'constructor';
    expect(messageOf(() => validateViewSnapshot(badTrace))).toMatch(/reserved name "constructor"/);
  });

  test('rejects a legacy snapshot nested too deeply', () => {
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 80; i++) { cur.next = {}; cur = cur.next as Record<string, unknown>; }
    expect(messageOf(() => validateViewSnapshot(deep))).toMatch(/nested too deeply/);
  });
});
