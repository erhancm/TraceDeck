import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import {
  testsPlural,
  testsOptionHtml,
  testsWhen,
  testsWhenShort,
  testsLocalInputValue,
  testsStatusText,
  testsStatusCompact,
  testsStatusShort,
  testsStatusIcon,
  testsStatusClass,
  testsOverallStatus,
  testsCardStatus,
  testsCardPath,
  testsCardSummaryHtml,
  testsCardRowHtml,
  testsCardListHtml,
  testsCardView,
} from '../src/ui/tests-card';
import type { Graph, Project, TestRecord, ViewKind } from '../src/types/project';

function freshProject(): Project {
  return normalizeProjectShape(new ProjectState().project);
}

function fixture() {
  const project = freshProject();
  const eut = addEut(project, { name: 'EUT <A>', serial: 'S1' });
  const mode = addMode(project, eut.id, { name: 'Mode "idle"' })!;
  return { project, eut, mode };
}

function withLimitGraph(project: Project, id: string, test: TestRecord, view: ViewKind, amp: number): Graph {
  const g = createGraphShape(id, id);
  g.traces = [{
    id: id + '-t', label: 'Trace', borderColor: '#000', hidden: false,
    freqs: [30, 1000], amps: [amp, amp],
  }];
  g.limits = {
    'limit-l': { label: 'Limit 60', defaultChecked: true, data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] },
  };
  project.graphs[id] = g;
  addRun(project, test.id, { views: { [view]: id }, date: '2026-10-26T10:11:08.000Z' });
  return g;
}

describe('tests-card labels and dates', () => {
  test('plural and option helpers keep the existing markup and escaping', () => {
    expect(testsPlural(1, 'run')).toBe('1 run');
    expect(testsPlural(2, 'run')).toBe('2 runs');
    expect(testsPlural(2, 'match', 'matches')).toBe('2 matches');
    expect(testsOptionHtml('a', 'Alpha', 'a')).toBe('<option value="a" selected>Alpha</option>');
    expect(testsOptionHtml('a', 'Alpha', 'b')).toBe('<option value="a">Alpha</option>');
    expect(testsOptionHtml('<x>', '<b>', '', true)).toBe(
      '<option value="&lt;x&gt;" disabled>&lt;b&gt;</option>',
    );
  });

  test('date helpers handle missing, invalid and valid stamps', () => {
    expect(testsWhen('')).toBe('no date');
    expect(testsWhen(null)).toBe('no date');
    expect(testsWhen('not a date')).toBe('not a date');
    expect(testsWhenShort('')).toBe('no date');
    expect(testsWhenShort('not a date')).toBe('not a date');
    const iso = '2026-10-26T10:11:08.000Z';
    expect(testsWhen(iso)).toBe(new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
    expect(testsWhenShort(iso)).toBe(new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    expect(testsLocalInputValue(iso)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(testsLocalInputValue()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  });
});

describe('tests-card status formatters', () => {
  const info = (status: 'pass' | 'fail' | 'pending' | 'notRun' | 'notPlanned', marginDb: number | null = null) => ({
    status, marginDb, traceCount: 1,
  });

  test('wording for each status, including the no-margin fallbacks', () => {
    expect(testsStatusText(null)).toBe('—');
    expect(testsStatusText(info('pass', 12.34))).toBe('Pass · +12.3 dB');
    expect(testsStatusText(info('pass'))).toBe('Pass');
    expect(testsStatusText(info('fail', 5.06))).toBe('Fail · 5.1 dB over');
    expect(testsStatusText(info('fail'))).toBe('Fail · ');
    expect(testsStatusText(info('pending'))).toBe('Measured · no checked limit');
    expect(testsStatusText(info('notRun'))).toBe('Not run');
    expect(testsStatusText(info('notPlanned'))).toBe('Not planned');

    expect(testsStatusCompact(null)).toBe('—');
    expect(testsStatusCompact(info('pass', 12.34))).toBe('Pass +12.3 dB');
    expect(testsStatusCompact(info('pass'))).toBe('Pass');
    expect(testsStatusCompact(info('fail', 5.06))).toBe('Fail · 5.1 dB over');
    expect(testsStatusCompact(info('pending'))).toBe('No limit');
    expect(testsStatusCompact(info('notRun'))).toBe('Not run');
    expect(testsStatusCompact(info('notPlanned'))).toBe('Not planned');

    expect(testsStatusShort(null)).toBe('—');
    expect(testsStatusShort(info('pass', 12.34))).toBe('+ 12.3');
    expect(testsStatusShort(info('pass'))).toBe('+ pass');
    expect(testsStatusShort(info('fail', 5.06))).toBe('5.1 over');
    expect(testsStatusShort(info('fail'))).toBe('fail');
    expect(testsStatusShort(info('pending'))).toBe('no limit');
    expect(testsStatusShort(info('notRun'))).toBe('not run');
    expect(testsStatusShort(info('notPlanned'))).toBe('—');
  });

  test('icons and classes map statuses the same way as the card', () => {
    expect(testsStatusIcon('pass')).toBe('✓');
    expect(testsStatusIcon('fail')).toBe('✕');
    expect(testsStatusIcon('pending')).toBe('◔');
    expect(testsStatusIcon('notRun')).toBe('○');
    expect(testsStatusIcon('unknown')).toBe('—');
    expect(testsStatusClass('pass')).toBe('tg-pass');
    expect(testsStatusClass('fail')).toBe('tg-fail');
    expect(testsStatusClass('pending')).toBe('tg-pending');
    expect(testsStatusClass('notRun')).toBe('tg-notRun');
    expect(testsStatusClass('notPlanned')).toBe('tg-notRun');
  });

  test('overall status precedence: fail, pending, notRun, all-notPlanned, pass', () => {
    expect(testsOverallStatus([info('pass'), info('fail')])).toBe('fail');
    expect(testsOverallStatus([info('pass'), info('pending'), info('notRun')])).toBe('pending');
    expect(testsOverallStatus([info('pass'), info('notRun')])).toBe('notRun');
    expect(testsOverallStatus([info('notPlanned'), info('notPlanned')])).toBe('notPlanned');
    expect(testsOverallStatus([info('pass')])).toBe('pass');
    expect(testsOverallStatus([])).toBe('notPlanned');
    expect(testsOverallStatus(null)).toBe('notPlanned');
  });
});

describe('tests-card status model', () => {
  test('reports planned pass, unplanned lane and missing graph lanes', () => {
    const { project, eut, mode } = fixture();
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H'],
    })!;
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);

    const status = testsCardStatus(project, test);
    expect(status.views.map((slot) => slot.view)).toEqual(['horizontal', 'vertical']);
    expect(status.views[0].status).toEqual({ status: 'pass', marginDb: 20, traceCount: 1 });
    expect(status.views[1].status).toEqual({ status: 'notPlanned', marginDb: null, traceCount: 0 });
    expect(status.overall).toBe('pass');
  });

  test('a planned lane with no run is notRun, and a failing lane wins overall', () => {
    const { project, eut, mode } = fixture();
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Both lanes', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H', 'V'],
    })!;
    expect(testsCardStatus(project, test).overall).toBe('notRun');
    withLimitGraph(project, 'g-h', test, 'horizontal', 65);
    const status = testsCardStatus(project, test);
    expect(status.views[0].status.status).toBe('fail');
    expect(status.views[1].status.status).toBe('notRun');
    expect(status.overall).toBe('fail');
  });

  test('test path joins EUT, mode and test name', () => {
    const { project, eut, mode } = fixture();
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated',
    })!;
    expect(testsCardPath(project, test)).toBe('EUT <A> / Mode "idle" / Radiated <img>');
    expect(testsCardPath(project, null)).toBe('No test');
  });
});

describe('tests-card markup', () => {
  test('summary line uses singular/plural labels', () => {
    const one = testsCardSummaryHtml({ euts: 1, tests: 1, measured: 0, planned: 2, failing: 0, open: 1 });
    expect(one).toContain('<strong>1</strong> EUT ·');
    expect(one).toContain('<strong>1</strong> test ·');
    expect(one).toContain('<strong>0/2</strong> measured');
    const many = testsCardSummaryHtml({ euts: 2, tests: 3, measured: 4, planned: 5, failing: 1, open: 2 });
    expect(many).toContain('<strong>2</strong> EUTs ·');
    expect(many).toContain('<strong>3</strong> tests ·');
    expect(many).toContain('<strong>1</strong> failing');
  });

  test('row and list markup escape names and mark active/unplanned roles', () => {
    const { project, eut, mode } = fixture();
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated', expectedPols: ['H'],
    })!;
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);

    const row = testsCardRowHtml(project, test, test);
    expect(row).toContain('class="tg-test-row tg-active"');
    expect(row).toContain('aria-selected="true"');
    expect(row).toContain('Radiated &lt;img&gt;');
    expect(row).not.toContain('<img>');
    expect(row).toContain('CISPR 11 · 30–1000 MHz · 1 run');
    expect(row).toContain('class="tg-cat tg-cat-radiated">Radiated</span>');
    expect(row).toContain('class="tg-hv-btn tg-pass"');
    expect(row).toContain('class="tg-hv-btn tg-notplanned"');
    expect(row).toContain('disabled title="Vertical: Not planned"');
    expect(row).toContain('aria-label="Radiated &lt;img&gt; — Radiated, CISPR 11');
    expect(row).toMatch(/aria-label="Horizontal: [^"]+Radiated &lt;img&gt;"/);
    expect(row).toContain('>H</button>');
    expect(row).toContain('>V</button>');

    const idle = testsCardRowHtml(project, test, null);
    expect(idle).toContain('class="tg-test-row"');
    expect(idle).toContain('aria-selected="false"');
    expect(testsCardListHtml(project, [test], test)).toBe(row);
  });
});

describe('tests-card view model', () => {
  test('renders selects, rows, summary and import target for a selected test', () => {
    const { project, eut, mode } = fixture();
    const test = addTest(project, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated <img>', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000, category: 'radiated',
    })!;
    withLimitGraph(project, 'g-h', test, 'horizontal', 40);
    const view = testsCardView(project, [eut], [mode], {
      selectedEutId: eut.id, selectedModeId: mode.id, activeTest: test,
    });

    expect(view.summaryHtml).toContain('<strong>1</strong> EUT ·');
    expect(view.summaryHtml).toContain('<strong>1</strong> test ·');
    expect(view.summaryHtml).toContain('<strong>0</strong> failing');
    expect(view.bannerHidden).toBe(true);
    expect(view.unassignedHidden).toBe(true);
    expect(view.noTestsHidden).toBe(true);
    expect(view.eutSelectHtml).toBe(
      '<option value="' + eut.id + '" selected>EUT &lt;A&gt; · S1</option>',
    );
    expect(view.eutSelectDisabled).toBe(false);
    expect(view.modeSelectHtml).toBe('<option value="' + mode.id + '" selected>Mode &quot;idle&quot;</option>');
    expect(view.modeSelectDisabled).toBe(false);
    expect(view.emptyHidden).toBe(true);
    expect(view.listHtml).toContain('tg-test-row tg-active');
    expect(view.importTargetHtml).toContain(
      'Import Traces targets <strong>EUT &lt;A&gt; / Mode &quot;idle&quot; / Radiated &lt;img&gt;</strong>',
    );
  });

  test('empty project explains how to create the first test and EUT', () => {
    const project = freshProject();
    const view = testsCardView(project, [], [], {});
    expect(view.bannerHidden).toBe(true);
    expect(view.unassignedHidden).toBe(true);
    expect(view.noTestsHidden).toBe(false);
    expect(view.noTestsText).toBe('No tests yet. Add a test to create the first EUT, operating mode and planned view set.');
    expect(view.eutSelectHtml).toBe('<option value="">No EUTs</option>');
    expect(view.eutSelectDisabled).toBe(true);
    expect(view.modeSelectHtml).toBe('<option value="">—</option>');
    expect(view.modeSelectDisabled).toBe(true);
    expect(view.emptyHidden).toBe(false);
    expect(view.emptyText).toBe('No EUTs yet — Add test creates one.');
    expect(view.importTargetHtml).toBe('Import Traces lands as unassigned views until you choose a test.');
  });

  test('no-tests guidance and empty-state wording depend on EUT/mode selection', () => {
    const { project, eut, mode } = fixture();
    const noEutTests = testsCardView(project, [eut], [], { selectedEutId: eut.id });
    expect(noEutTests.noTestsHidden).toBe(false);
    expect(noEutTests.noTestsText).toBe('No tests yet. Add a test for this EUT, or organize the existing views.');
    expect(noEutTests.modeSelectHtml).toBe('<option value="">No modes</option>');
    expect(noEutTests.modeSelectDisabled).toBe(true);
    expect(noEutTests.emptyText).toBe('Choose an operating mode.');

    const emptyMode = testsCardView(project, [eut], [mode], { selectedEutId: eut.id, selectedModeId: mode.id });
    expect(emptyMode.emptyHidden).toBe(false);
    expect(emptyMode.emptyText).toBe('No tests in this mode. Use + Add test.');
  });

  test('legacy/unassigned banners and the view-only flag', () => {
    const { project, eut, mode } = fixture();
    const loose = createGraphShape('loose', 'Loose');
    loose.traces = [{
      id: 't', label: 'T', borderColor: '#000', hidden: false, freqs: [30], amps: [10],
    }];
    project.graphs.loose = loose;

    const view = testsCardView(project, [eut], [mode], {});
    expect(view.bannerHidden).toBe(false);
    expect(view.unassignedHidden).toBe(false);
    expect(view.unassignedText).toBe('Unassigned traces (1 view)');

    project.graphs.loose2 = { ...createGraphShape('loose2', 'Loose 2'), traces: loose.traces };
    expect(testsCardView(project, [eut], [mode], {}).unassignedText).toBe('Unassigned traces (2 views)');

    const viewOnly = testsCardView(project, [eut], [mode], { viewOnly: true });
    expect(viewOnly.bannerHidden).toBe(true);
    expect(viewOnly.unassignedHidden).toBe(true);
  });
});
