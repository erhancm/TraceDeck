import { describe, test, expect } from 'vitest';
import {
  planImportSet,
  conductorFromValue,
  conductorFromFileName,
  importSetIsReady,
  type ImportSetFile,
  type ImportSetOptions,
} from '../src/core/import-set';
import {
  conductedLimitDefKey,
  conductedLimitTemplate,
  type ConductedClass,
  type ConductedDetector,
  type ConductedLimitTable,
} from '../src/parsers/conducted-limits';

const QP = [
  { x: 0.15, y: 66 }, { x: 0.5, y: 56 }, { x: 5, y: 56 }, { x: 5.000001, y: 60 }, { x: 30, y: 60 },
];
const AVG = [
  { x: 0.15, y: 56 }, { x: 0.5, y: 46 }, { x: 5, y: 46 }, { x: 5.000001, y: 50 }, { x: 30, y: 50 },
];

const standardOptions: ImportSetOptions = {
  limitKey: (spec) => conductedLimitDefKey(
    spec.standard as ConductedLimitTable['standard'],
    spec.klass as ConductedClass,
    spec.detector as ConductedDetector,
  ),
  limitPoints: (spec) => {
    const table = conductedLimitTemplate(conductedLimitDefKey(
      spec.standard as ConductedLimitTable['standard'],
      spec.klass as ConductedClass,
      spec.detector as ConductedDetector,
    ));
    return table ? table.points.map((point) => ({ x: point.f, y: point.v })) : null;
  },
};

interface FileOptions {
  mode?: string;
  coupling?: string;
  date?: string | null;
  equipment?: string;
  serial?: string;
  category?: string;
  limitQpLabel?: string;
  limitAvgLabel?: string;
  limitQpPoints?: Array<{ x: number; y: number }>;
  limitAvgPoints?: Array<{ x: number; y: number }>;
  sweeps?: Array<'pk' | 'avg' | 'qp'>;
}

function setFile(name: string, opts: FileOptions = {}): ImportSetFile {
  const mode = opts.mode || 'No Load';
  const equipment = opts.equipment || 'Calypso';
  const sweeps = opts.sweeps || ['pk', 'avg'];
  const objects = [];
  if (sweeps.indexOf('pk') !== -1) {
    objects.push({
      name: 'cal_quickscan_pk', type: 'trace', label: 'Peak detector',
      points: [{ x: 0.15, y: 40 }, { x: 1, y: 35 }, { x: 30, y: 20 }],
    });
  }
  if (sweeps.indexOf('avg') !== -1) {
    objects.push({
      name: 'cal_quickscan_av', type: 'trace', label: 'Average detector',
      points: [{ x: 0.15, y: 30 }, { x: 1, y: 25 }, { x: 30, y: 15 }],
    });
  }
  if (sweeps.indexOf('qp') !== -1) {
    objects.push({
      name: 'cal_detailscan_qp', type: 'trace', label: 'QP detector',
      points: [{ x: 0.15, y: 25 }, { x: 1, y: 20 }, { x: 30, y: 10 }],
    });
  }
  if (sweeps.indexOf('pk') !== -1 || sweeps.indexOf('qp') !== -1) {
    objects.push({
      name: 'limit_qp', type: 'limit',
      label: opts.limitQpLabel || 'CISPR 11 Class B QP (CE)',
      points: opts.limitQpPoints || QP,
    });
  }
  if (sweeps.indexOf('avg') !== -1) {
    objects.push({
      name: 'limit_avg', type: 'limit',
      label: opts.limitAvgLabel || 'CISPR 32 Class B AVG (CE)',
      points: opts.limitAvgPoints || AVG,
    });
  }
  return {
    id: 'f_' + name,
    name,
    category: opts.category || 'conducted',
    profileDate: opts.date === undefined ? '2026-10-29T12:37:20.000Z' : opts.date,
    metaCandidates: [
      { label: 'Equipment ID', value: equipment, targetKey: 'equipmentId' },
      { label: 'Serial #', value: opts.serial || 'SN-0042-7731', targetKey: 'serialNumber' },
      { label: 'Operating mode', value: mode, targetKey: 'operatingMode' },
      ...(opts.coupling ? [{ label: 'Coupling (EUT)', value: opts.coupling, targetKey: null }] : []),
      { label: 'Contact (EUT)', value: '206', targetKey: null },
      { label: 'Client', value: 'Northwind', targetKey: 'client' },
    ],
    objects,
  };
}

describe('conductors', () => {
  test('maps the values TILE and file names use onto the one conductor a test measures', () => {
    expect(conductorFromValue('L1')).toBe('L');
    expect(conductorFromValue('L2')).toBe('L');
    expect(conductorFromValue('Line')).toBe('L');
    expect(conductorFromValue('N')).toBe('N');
    expect(conductorFromValue('Neutral')).toBe('N');
    expect(conductorFromValue('PE')).toBe('PE');
    expect(conductorFromValue('Protective earth')).toBe('PE');
    expect(conductorFromValue('Full load')).toBeNull();
  });

  test('reads the conductor from whole file-name tokens, never from a word it sits inside', () => {
    expect(conductorFromFileName('01, CE, N, No Load.TIL')).toBe('N');
    expect(conductorFromFileName('04, CE, L1, Full load.TIL')).toBe('L');
    expect(conductorFromFileName('06, CE, PE, Half load.TIL')).toBe('PE');
    expect(conductorFromFileName('01, CE, No Load.TIL')).toBeNull();
  });
});

describe('one EUT at several modes and conductors', () => {
  const files = [
    setFile('01, CE, N, No Load.TIL', { mode: 'No Load' }),
    setFile('04, CE, L1, Full load.TIL', { mode: 'Full Load', coupling: 'L1' }),
    setFile('05, CE, L1, No load.TIL', { mode: 'No Load', coupling: 'L1' }),
  ];
  const plan = planImportSet(files, standardOptions);

  test('the files become one EUT, its modes, and one test per mode and conductor', () => {
    expect(plan.errors).toEqual([]);
    expect(plan.eut.name).toBe('Calypso');
    expect(plan.eut.serial).toBe('SN-0042-7731');
    expect(plan.eut.customer).toBe('Northwind');
    expect(plan.eut.contact).toBe('206');
    expect(plan.modes).toEqual(['No Load', 'Full Load']);
    expect(plan.tests.map((test) => [test.mode, test.conductor])).toEqual([
      ['No Load', 'N'],
      ['Full Load', 'L'],
      ['No Load', 'L'],
    ]);
    expect(plan.tests.map((test) => test.name)).toEqual([
      'CISPR 11/32 Class B (CE) · Neutral',
      'CISPR 11/32 Class B (CE) · Line',
      'CISPR 11/32 Class B (CE) · Line',
    ]);
  });

  test('each file is one run of one test, dated from its own profile', () => {
    expect(plan.runCount).toBe(3);
    expect(plan.tests[0].runs).toHaveLength(1);
    expect(plan.tests[0].runs[0].file).toBe('01, CE, N, No Load.TIL');
    expect(plan.tests[0].runs[0].date).toBe('2026-10-29T12:37:20.000Z');
    expect(plan.tests[2].runs[0].date).toBe('2026-10-29T12:37:20.000Z');
  });

  test('the File name supplies the conductor the document leaves empty', () => {
    expect(plan.tests[0].conductor).toBe('N');
  });

  test('a Peak + Average file plans Peak and Average lanes, judged by QP and AVG limits', () => {
    const test = plan.tests[0];
    expect(test.lanes).toEqual(['pk', 'avg']);
    expect(test.limitKeys.pk).toBe('limit-cispr11-b-qp-ce');
    expect(test.limitKeys.avg).toBe('limit-cispr32-b-avg-ce');
    expect(test.runs[0].lanes.map((lane) => [lane.view, lane.traceName])).toEqual([
      ['pk', 'cal_quickscan_pk'],
      ['avg', 'cal_quickscan_av'],
    ]);
    expect(test.rangeMin).toBeCloseTo(0.15, 6);
    expect(test.rangeMax).toBeCloseTo(30, 6);
    expect(test.detector).toBe('Peak + Average');
  });

  test('the file limits are checked against the standard tables, not assumed', () => {
    expect(plan.tests[0].runs[0].lanes.every((lane) => lane.limitMatched)).toBe(true);
  });

  test('the plan is ready to commit', () => {
    expect(importSetIsReady(plan)).toBe(true);
    expect(plan.viewCount).toBe(6);
  });
});

describe('runs of one test', () => {
  test('two files for the same mode and conductor become two runs, in date order', () => {
    const plan = planImportSet([
      setFile('02, CE, N, half load.TIL', { mode: 'Half Load', date: '2026-10-29T12:41:31.000Z' }),
      setFile('07, CE, N, half load repeat.TIL', { mode: 'Half Load', date: '2026-10-30T08:00:00.000Z' }),
    ], standardOptions);
    expect(plan.errors).toEqual([]);
    expect(plan.tests).toHaveLength(1);
    expect(plan.tests[0].runs.map((run) => run.date)).toEqual([
      '2026-10-29T12:41:31.000Z',
      '2026-10-30T08:00:00.000Z',
    ]);
    expect(plan.runCount).toBe(2);
    expect(plan.viewCount).toBe(4);
  });
});

describe('what blocks a set import', () => {
  test('a file with no conductor anywhere is reported, not guessed', () => {
    const plan = planImportSet([setFile('01, CE, No Load.TIL')], standardOptions);
    expect(plan.errors.join(' ')).toContain('does not name a mains conductor');
    expect(importSetIsReady(plan)).toBe(false);
  });

  test('files of different EUTs are not filed as one set', () => {
    const plan = planImportSet([
      setFile('01, CE, N, No Load.TIL'),
      setFile('02, CE, N, Half load.TIL', { equipment: 'Something else' }),
    ], standardOptions);
    expect(plan.errors.join(' ')).toContain('different EUTs');
  });

  test('a radiated file is refused by a set import', () => {
    const plan = planImportSet([setFile('20 - Radiated.TIL', { category: 'radiated' })], standardOptions);
    expect(plan.errors.join(' ')).toContain('conducted mains-port tests only');
  });

  test('a limit line that does not match the standard table blocks the file', () => {
    const drifted = [{ x: 0.15, y: 70 }, { x: 0.5, y: 56 }, { x: 5, y: 56 }, { x: 5.000001, y: 60 }, { x: 30, y: 60 }];
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL', { limitQpPoints: drifted })], standardOptions);
    expect(plan.errors.join(' ')).toContain('does not match the CISPR 11 Class B table');
    expect(importSetIsReady(plan)).toBe(false);
  });

  test('a file with no detector sweep has nothing to import', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL', { sweeps: [] })], standardOptions);
    expect(plan.errors.join(' ')).toContain('holds no Peak, Average or QP detector sweep');
  });

  test('a missing test date is a warning, not a block', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL', { date: null })], standardOptions);
    expect(plan.errors).toEqual([]);
    expect(plan.tests[0].runs[0].date).toBeNull();
    expect(plan.warnings.join(' ')).toContain('stores no test date');
  });
});

describe('filing a set under an EUT the project already holds', () => {
  const existing = {
    id: 'eut_calypso_japan',
    name: 'Calypso Japan',
    model: 'Calypso C-JP',
    serial: 'C-JP-01',
    customer: 'Northwind Japan',
  };
  const options: ImportSetOptions = { ...standardOptions, eut: existing };

  test('the plan names that record as the destination instead of a new EUT', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL')], options);
    expect(plan.errors).toEqual([]);
    expect(plan.eut.id).toBe('eut_calypso_japan');
    expect(plan.eut.name).toBe('Calypso Japan');
    expect(plan.eut.model).toBe('Calypso C-JP');
    expect(plan.eut.serial).toBe('C-JP-01');
    expect(plan.eut.customer).toBe('Northwind Japan');
    expect(importSetIsReady(plan)).toBe(true);
  });

  test('the modes and tests are still the files\' own, filed under it', () => {
    const plan = planImportSet([
      setFile('01, CE, N, No Load.TIL'),
      setFile('04, CE, L1, Full load.TIL', { mode: 'Full Load', coupling: 'L1' }),
    ], options);
    expect(plan.modes).toEqual(['No Load', 'Full Load']);
    expect(plan.tests.map((test) => [test.mode, test.conductor])).toEqual([
      ['No Load', 'N'], ['Full Load', 'L'],
    ]);
    expect(plan.tests.map((test) => test.name)).toEqual([
      'CISPR 11/32 Class B (CE) · Neutral',
      'CISPR 11/32 Class B (CE) · Line',
    ]);
    expect(plan.runCount).toBe(2);
  });

  test('a queue that records no Equipment ID can still be filed', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL', { equipment: '' })], options);
    expect(plan.errors).toEqual([]);
    expect(plan.eut.id).toBe('eut_calypso_japan');
    expect(importSetIsReady(plan)).toBe(true);
  });

  test('a different Equipment ID is noted, and the chosen EUT still wins', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL')], options);
    expect(plan.errors).toEqual([]);
    expect(plan.warnings.join(' ')).toContain('files record Calypso as the EUT');
    expect(plan.warnings.join(' ')).toContain('Calypso Japan');
    expect(plan.eut.name).toBe('Calypso Japan');
  });

  test('files naming different EUTs are a warning to read, not a reason to refuse', () => {
    const plan = planImportSet([
      setFile('01, CE, N, No Load.TIL'),
      setFile('02, CE, N, Half load.TIL', { mode: 'Half Load', equipment: 'Something else' }),
    ], options);
    expect(plan.errors).toEqual([]);
    expect(plan.warnings.join(' ')).toContain('different EUTs');
    expect(plan.tests).toHaveLength(2);
    expect(importSetIsReady(plan)).toBe(true);
  });

  test('the record\'s own serial and client are not replaced by the files\'', () => {
    const plan = planImportSet([
      setFile('01, CE, N, No Load.TIL', { serial: 'SN-0042-7731' }),
    ], options);
    expect(plan.eut.serial).toBe('C-JP-01');
    expect(plan.eut.customer).toBe('Northwind Japan');
    expect(plan.warnings.join(' ')).not.toContain('serial numbers');
  });

  test('an unnamed target is refused', () => {
    const plan = planImportSet([setFile('01, CE, N, No Load.TIL')], {
      ...standardOptions,
      eut: { id: 'eut_1', name: '  ' },
    });
    expect(plan.errors.join(' ')).toContain('has no name');
    expect(importSetIsReady(plan)).toBe(false);
  });
});

describe('more detectors in one file', () => {
  test('a QP detail scan adds a QP lane, and the tab order stays QP, Average, Peak', () => {
    const plan = planImportSet([
      setFile('01, CE, N, No Load.TIL', { sweeps: ['pk', 'avg', 'qp'] }),
    ], standardOptions);
    expect(plan.errors).toEqual([]);
    expect(plan.tests[0].lanes).toEqual(['qp', 'avg', 'pk']);
    expect(plan.tests[0].limitKeys.qp).toBe('limit-cispr11-b-qp-ce');
    expect(plan.tests[0].runs[0].lanes.map((lane) => lane.traceName)).toEqual([
      'cal_detailscan_qp', 'cal_quickscan_av', 'cal_quickscan_pk',
    ]);
  });
});
