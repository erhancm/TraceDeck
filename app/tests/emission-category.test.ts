import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ProjectState, createGraphShape, normalizeProjectShape } from '../src/state/store';
import {
  ensureOrganizer,
  graphCategory,
  graphUnit,
  testViewLimitKey,
} from '../src/state/organizer';
import {
  addEut,
  addMode,
  addTest,
} from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { categoryFromRange, categoryFromText, inferEmissionCategory } from '../src/core/emission';
import { comparisonMeasurements } from '../src/state/organizer-compare';
import { coverageMatrix, testColumnKey } from '../src/state/organizer-coverage';
import { comparisonCategory, comparisonSummary, comparisonUnit } from '../src/compare/model';
import { buildGraphSection } from '../src/report/graph-report';
import { parseTILBinary } from '../src/parsers/til';
import { conductedLimitDefinition } from '../src/parsers/conducted-limits';
import type { EmissionCategory, Graph, Project, Trace } from '../src/types/project';
import { hasFixture } from './fixtures';

const DO160D = fileURLToPath(new URL('../../data/20 - Radiated Emission TEST - DO160D.TIL', import.meta.url));

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function scope(project: Project): { eutId: string; modeId: string } {
  const eut = addEut(project, { name: 'iCombi Pro', serial: 'SN-1' })!;
  const mode = addMode(project, eut.id, { name: 'Full load' })!;
  return { eutId: eut.id, modeId: mode.id };
}

function graph(project: Project, id: string, name: string, patch: Partial<Graph>): Graph {
  const g = createGraphShape(id, name, { xMin: 0.15, xMax: 30, yMin: 0, yMax: 80 });
  Object.assign(g, patch);
  project.graphs[id] = g;
  return g;
}

function trace(id: string, freqs: number[], amps: number[]): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

/** A graph whose one trace exceeds its one checked limit, so the report prints a peak. */
function measuredGraph(project: Project, id: string, category: EmissionCategory, patch: Partial<Graph> = {}): Graph {
  return graph(project, id, id, Object.assign({
    category,
    traces: [trace('t', [0.5, 10], [65, 55])],
    limits: { l: { label: 'Limit', data: [{ x: 0.15, y: 60 }, { x: 30, y: 50 }] } },
    limitCheckedStates: { l: true },
  }, patch));
}

describe('emission category rules', () => {
  test('wording beats band, band decides when wording says neither', () => {
    expect(categoryFromText('DO160D Radiated emissions [V] Notch1')).toBe('radiated');
    expect(categoryFromText('CISPR11 CE - QP limit - AC pwr - Class B Group 1.dat')).toBe('conducted');
    expect(categoryFromText('01, CE, N, No Load')).toBe('conducted');
    expect(categoryFromText('RE Emissions DO160G')).toBe('radiated');
    expect(categoryFromRange(0.15, 30)).toBe('conducted');
    expect(categoryFromRange(30, 1000)).toBe('radiated');
    expect(categoryFromRange(10, 30)).toBeNull();
    expect(inferEmissionCategory({ rangeMin: 0.15, rangeMax: 30 })).toBe('conducted');
    expect(inferEmissionCategory({ text: 'CISPR 11 Class B (3 m)', rangeMin: 30, rangeMax: 1000 })).toBe('radiated');
  });

  test.skipIf(!hasFixture('01, CE, N, No Load.TIL', '20 - Radiated Emission TEST - DO160D.TIL'))('the CE TIL is conducted and the owner DO160D TIL is radiated', () => {
    const ce = parseTILBinary(new Uint8Array(readFileSync(
      fileURLToPath(new URL('../../data/01, CE, N, No Load.TIL', import.meta.url)),
    )));
    expect(ce.category).toBe('conducted');
    const re = parseTILBinary(new Uint8Array(readFileSync(DO160D)));
    expect(re.category).toBe('radiated');
  });
});

describe('conducted tests in the organizer', () => {
  test('a conducted test is one conductor with QP and Average lanes', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'CISPR 11 Class B (CE) · Neutral', standard: 'CISPR 11 Class B (CE)',
      category: 'conducted', conductor: 'N', rangeMin: 0.15, rangeMax: 30,
    })!;
    expect(test.category).toBe('conducted');
    expect(test.conductor).toBe('N');
    expect(test.expectedPols).toEqual(['QP', 'AVG']);

    measuredGraph(project, 'qp', 'conducted', { testId: test.id, viewKind: 'qp' });
    measuredGraph(project, 'avg', 'conducted', { testId: test.id, viewKind: 'avg' });
    addRun(project, test.id, { views: { qp: 'qp', avg: 'avg' } });

    const matrix = coverageMatrix(project);
    const cell = matrix.rows[0].cells[testColumnKey(test)];
    expect(cell.category).toBe('conducted');
    expect(cell.views.map((slot) => slot.view)).toEqual(['qp', 'avg', 'pk']);
    expect(cell.views[0].status.status).toBe('fail');
    expect(cell.views[1].status.status).toBe('fail');
    expect(cell.views[2].status.status).toBe('notPlanned');
    expect(matrix.columns[0].category).toBe('conducted');
    expect(matrix.columns[0].conductor).toBe('N');
    expect(matrix.columns[0].views).toEqual(['qp', 'avg']);
    expect(testColumnKey(test).startsWith('conducted|')).toBe(true);
    expect(testColumnKey(test).endsWith('|N')).toBe(true);
    expect(graphUnit(project, project.graphs.qp)).toBe('dBµV');
  });

  test('a peak-only conducted test opens only its Peak lane', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    addTest(project, {
      eutId, modeId, name: 'Peak pre-scan', standard: 'CISPR 11', category: 'conducted',
      conductor: 'L', rangeMin: 0.15, rangeMax: 30, expectedPols: ['PK'],
    });
    const matrix = coverageMatrix(project);
    expect(matrix.columns).toHaveLength(1);
    expect(matrix.columns[0].views).toEqual(['pk']);
    expect(matrix.rows[0].cells[matrix.columns[0].key].views.map((slot) => slot.view))
      .toEqual(['qp', 'avg', 'pk']);
  });

  test('coverage columns keep each category contiguous, radiated first', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    addTest(project, {
      eutId, modeId, name: 'Conducted N', standard: 'CISPR 11', category: 'conducted',
      conductor: 'N', rangeMin: 0.15, rangeMax: 30, expectedPols: ['QP'],
    });
    addTest(project, {
      eutId, modeId, name: 'Radiated DO-160G', standard: 'DO-160G', category: 'radiated',
      rangeMin: 30, rangeMax: 1000, expectedPols: ['H'],
    });
    addTest(project, {
      eutId, modeId, name: 'Radiated CISPR 11', standard: 'CISPR 11', category: 'radiated',
      rangeMin: 30, rangeMax: 1000, expectedPols: ['H'],
    });
    addTest(project, {
      eutId, modeId, name: 'Conducted L', standard: 'CISPR 11', category: 'conducted',
      conductor: 'L', rangeMin: 0.15, rangeMax: 30, expectedPols: ['QP'],
    });
    const matrix = coverageMatrix(project);
    // Two titled bands are only possible when each category is one contiguous run.
    expect(matrix.columns.map((col) => col.category)).toEqual(['radiated', 'radiated', 'conducted', 'conducted']);
    expect(matrix.columns.map((col) => col.label)).toEqual(['CISPR 11', 'DO-160G', 'CISPR 11', 'CISPR 11']);
    expect(matrix.columns.map((col) => col.conductor)).toEqual([null, null, 'L', 'N']);
  });

  test('a Line/Neutral test saved before per-test conductors splits in two', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'CISPR 11 Class B (CE)', standard: 'CISPR 11 Class B (CE)',
      category: 'conducted', rangeMin: 0.15, rangeMax: 30,
    })!;
    // Re-shape it as a record saved when the conductor was still the view.
    delete (test as { conductor?: unknown }).conductor;
    test.expectedPols = ['L', 'N'];
    testedGraph(project, 'line', test.id, 'line');
    testedGraph(project, 'neutral', test.id, 'neutral');
    project.runs!.run_old = {
      id: 'run_old', testId: test.id, date: '', operator: '', notes: '',
      createdAt: '', views: { line: 'line', neutral: 'neutral' },
    } as never;
    test.runIds.push('run_old');
    project.graphs.line.runId = 'run_old';
    project.graphs.neutral.runId = 'run_old';

    ensureOrganizer(project);
    const tests = Object.values(project.tests!);
    expect(tests).toHaveLength(2);
    expect(tests.map((record) => record.conductor).sort()).toEqual(['L', 'N']);
    // A saved mains sweep is a pre-scan: its lane is the detector it measured.
    expect(project.graphs.line.viewKind).toBe('pk');
    expect(project.graphs.neutral.viewKind).toBe('pk');
    expect(project.graphs.line.testId).not.toBe(project.graphs.neutral.testId);
    expect(tests.every((record) => record.expectedPols.join(',') === 'PK')).toBe(true);
    const runs = Object.values(project.runs!);
    expect(runs).toHaveLength(2);
    expect(runs[0].testId).not.toBe(runs[1].testId);
    expect(runs.map((run) => Object.keys(run.views).join(',')).sort()).toEqual(['pk', 'pk']);
  });

  test('a radiated test keeps H/V and reports dBµV/m', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'DO-160G Cat H', standard: 'DO-160G Cat H',
      category: 'radiated', rangeMin: 30, rangeMax: 6000,
    })!;
    measuredGraph(project, 'h', 'radiated', { testId: test.id, viewKind: 'horizontal' });
    expect(test.expectedPols).toEqual(['H', 'V']);
    expect(graphCategory(project, project.graphs.h)).toBe('radiated');
    expect(graphUnit(project, project.graphs.h)).toBe('dBµV/m');
  });
});

/** A bare view graph, no data, for migration tests. */
function testedGraph(project: Project, id: string, testId: string, viewKind: Graph['viewKind']): Graph {
  return graph(project, id, id, { testId, viewKind });
}

describe('category-aware report and comparison units', () => {
  test('a conducted view prints dBµV in its figure and peak table', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'CISPR 11 Class B (CE)', standard: 'CISPR 11 Class B (CE)',
      category: 'conducted', rangeMin: 0.15, rangeMax: 30,
    })!;
    const g = measuredGraph(project, 'ce', 'conducted', { testId: test.id, viewKind: 'line' });
    const section = buildGraphSection(project, g.id, {
      includePeaks: true, includeMarkers: false, showManualMarkers: true,
    })!;
    const chart = section.pages[0].charts[0];
    expect((chart.options as any).scales.y.title.text).toBe('Amplitude (dBµV)');
    const tables = section.pages.map((page) => page.bodyHtml).join(' ');
    expect(tables).toContain('Amplitude (dBµV)');
    expect(tables).not.toContain('Amplitude (dBµV/m)');
  });

  test('a radiated view prints dBµV/m, and a comparison carries one category', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'DO-160G Cat H', standard: 'DO-160G Cat H',
      category: 'radiated', rangeMin: 30, rangeMax: 6000,
    })!;
    const g = measuredGraph(project, 're', 'radiated', {
      testId: test.id, viewKind: 'horizontal',
      defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    });
    const section = buildGraphSection(project, g.id, {
      includePeaks: true, includeMarkers: false, showManualMarkers: true,
    })!;
    const chart = section.pages[0].charts[0];
    expect((chart.options as any).scales.y.title.text).toBe('Amplitude (dBµV/m)');
    expect(section.pages.map((page) => page.bodyHtml).join(' ')).toContain('Amplitude (dBµV/m)');

    addRun(project, test.id, { views: { horizontal: 're' } });
    const measurements = comparisonMeasurements(project, [{ testId: test.id, view: 'horizontal' }]);
    expect(comparisonCategory(measurements)).toBe('radiated');
    expect(comparisonUnit(measurements)).toBe('dBµV/m');
    expect(comparisonSummary(measurements)).toMatchObject({ category: 'radiated', unit: 'dBµV/m' });
  });
});

describe('the CISPR 11 conducted template', () => {
  test('brings the QP and Average staircases the import resolver uses', () => {
    const qp = conductedLimitDefinition('limit-cispr11-b-qp-ce')!;
    expect(qp.label).toBe('CISPR 11 Class B QP (CE)');
    expect(qp.defaultChecked).toBe(true);
    expect(qp.data[0]).toEqual({ x: 0.15, y: 66 });
    expect(qp.data[qp.data.length - 1]).toEqual({ x: 30, y: 60 });

    const avg = conductedLimitDefinition('limit-cispr11-b-avg-ce')!;
    expect(avg.label).toBe('CISPR 11 Class B AVG (CE)');
    expect(avg.data[0]).toEqual({ x: 0.15, y: 56 });
    expect(avg.data[avg.data.length - 1]).toEqual({ x: 30, y: 50 });

    expect(conductedLimitDefinition('limit-cispr11-a-qp-ce')!.data[0]).toEqual({ x: 0.15, y: 79 });
    expect(conductedLimitDefinition('limit-cispr11-a-avg-ce')!.data[0]).toEqual({ x: 0.15, y: 66 });
    expect(conductedLimitDefinition('limit-do160-cat-h')).toBeNull();
  });

  test('the verdict follows the drawn slope, not the segment corner', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'CISPR 11 Class B (CE) · Line', standard: 'CISPR 11 Class B (CE)',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    test.limitKeys = { qp: 'limit-cispr11-b-qp-ce' };
    const g = measuredGraph(project, 'qp', 'conducted', {
      testId: test.id,
      viewKind: 'qp',
      traces: [trace('t', [0.3], [64])],
      limits: { 'limit-cispr11-b-qp-ce': conductedLimitDefinition('limit-cispr11-b-qp-ce')! },
      limitCheckedStates: { 'limit-cispr11-b-qp-ce': true },
    });
    addRun(project, test.id, { views: { qp: g.id } });
    const slot = coverageMatrix(project).rows[0].cells[testColumnKey(test)].views[0];
    // 150 kHz–500 kHz is a log-linear slope (66 → 56 dBµV), so at 300 kHz the line is
    // ~60.24: 64 dBµV is a failure. Reading the segment's left corner (66) would pass it.
    expect(slot.status.status).toBe('fail');
    expect(slot.status.marginDb).toBeCloseTo(3.76, 1);
  });

  test('a test names one limit per lane, and a lane without one falls back', () => {
    const test = { limitKey: 'limit-wide', limitKeys: { qp: 'limit-cispr11-b-qp-ce' } };
    expect(testViewLimitKey(test, 'qp')).toBe('limit-cispr11-b-qp-ce');
    expect(testViewLimitKey(test, 'avg')).toBe('limit-wide');
    expect(testViewLimitKey({ limitKey: '', limitKeys: {} }, 'avg')).toBe('');
  });

  test('a named lane limit wins over the view\'s other checked lines', () => {
    const project = freshProject();
    const { eutId, modeId } = scope(project);
    const test = addTest(project, {
      eutId, modeId, name: 'CISPR 11 Class B (CE) · Line', standard: 'CISPR 11 Class B (CE)',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    test.limitKeys = { qp: 'limit-cispr11-b-qp-ce' };
    const g = measuredGraph(project, 'qp', 'conducted', {
      testId: test.id,
      viewKind: 'qp',
      traces: [trace('t', [10], [55])],
      limits: {
        'limit-cispr11-b-qp-ce': conductedLimitDefinition('limit-cispr11-b-qp-ce')!,
        'limit-imported-1': { label: 'Imported', data: [{ x: 0.15, y: 70 }, { x: 30, y: 70 }] },
      },
      limitCheckedStates: { 'limit-cispr11-b-qp-ce': true, 'limit-imported-1': true },
    });
    addRun(project, test.id, { views: { qp: g.id } });
    const matrix = coverageMatrix(project);
    const cell = matrix.rows[0].cells[testColumnKey(test)];
    // The QP staircase (60 dBµV at 10 MHz) is the verdict: 55 is a 5 dB pass, where the
    // imported line at 70 would have claimed 15 dB.
    expect(cell.views[0].status.status).toBe('pass');
    expect(cell.views[0].status.marginDb).toBeCloseTo(5, 5);
  });
});
