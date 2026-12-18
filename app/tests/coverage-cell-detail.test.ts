import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { testColumnKey } from '../src/state/organizer-coverage';
import {
  coverageCellDetailHtml,
  coverageCellDetailState,
  type CoverageCellDetailContext,
  type CoverageCellDetailState,
} from '../src/ui/coverage-cell-detail';
import type { Graph, Project, TestViewKind } from '../src/types/project';

function freshProject(): Project {
  const s = new ProjectState();
  return normalizeProjectShape(s.project);
}

function addGraph(project: Project, id: string, testId: string, view: NonNullable<Graph['viewKind']>, amp: number): Graph {
  const g = createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 100 });
  g.testId = testId;
  g.viewKind = view;
  g.traces = [{ id: id + '-t', label: id, borderColor: '#000', hidden: false, freqs: [100], amps: [amp] }];
  g.limits = { l: { label: 'Limit', data: [{ x: 30, y: 60 }, { x: 1000, y: 60 }] } };
  g.limitCheckedStates = { l: true };
  project.graphs[id] = g;
  return g;
}

function fixture() {
  const project = freshProject();
  const alpha = addEut(project, { name: 'Alpha <b>', serial: 'A&1' })!;
  const standby = addMode(project, alpha.id, { name: 'Standby <mode>', condition: '120 V "hot"' })!;
  const t1 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'CISPR 11 radiated', standard: 'CISPR 11',
    notes: 'R56 22k',
  })!;
  addGraph(project, 'a-h', t1.id, 'horizontal', 40);
  addGraph(project, 'a-v', t1.id, 'vertical', 75);
  addRun(project, t1.id, { views: { horizontal: 'a-h', vertical: 'a-v' }, date: '2026-10-21T09:00:00.000Z' });

  const t3 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'Conducted Line', standard: 'CISPR 11',
    category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
  })!;
  return { project, alpha, standby, t1, t3 };
}

function context(overrides: Partial<CoverageCellDetailContext> = {}): CoverageCellDetailContext {
  return { compare: [], viewOnly: false, ...overrides };
}

function target(testId: string, view: TestViewKind, colKey?: string) {
  return colKey ? { testId, view, colKey } : { testId, view };
}

describe('coverage cell detail state', () => {
  test('derives the selected cell scope, status, run meta and compare flag', () => {
    const f = fixture();
    const state = coverageCellDetailState(
      f.project, target(f.t1.id, 'horizontal'),
      context({ compare: [{ testId: f.t1.id, view: 'horizontal' }] }),
    )!;
    expect(state.testId).toBe(f.t1.id);
    expect(state.testName).toBe('CISPR 11 radiated');
    expect(state.testNotes).toBe('R56 22k');
    expect(state.category).toBe('radiated');
    expect(state.categoryLabel).toBe('Radiated');
    expect(state.standard).toBe('CISPR 11');
    expect(state.conductor).toBeNull();
    expect(state.eutName).toBe('Alpha <b>');
    expect(state.modeName).toBe('Standby <mode>');
    expect(state.rangeLabel).toBe('30–1000 MHz');
    expect(state.view).toBe('horizontal');
    expect(state.viewLabel).toBe('Horizontal');
    expect(state.status.status).toBe('pass');
    expect(state.status.marginDb).toBe(20);
    expect(state.latestDate).toBe('2026-10-21T09:00:00.000Z');
    expect(state.runCount).toBe(1);
    expect(state.traceCount).toBe(1);
    expect(state.extraTests).toEqual([]);
    expect(state.compareOn).toBe(true);
    expect(state.viewOnly).toBe(false);
  });

  test('a failing view exposes its exceedance and a not-run cell stays empty', () => {
    const f = fixture();
    const failing = coverageCellDetailState(f.project, target(f.t1.id, 'vertical'), context())!;
    expect(failing.status.status).toBe('fail');
    expect(failing.status.marginDb).toBe(15);
    const missingGraph = coverageCellDetailState(f.project, target(f.t3.id, 'qp'), context())!;
    expect(missingGraph.status.status).toBe('notRun');
    expect(missingGraph.latestDate).toBeNull();
    expect(missingGraph.runCount).toBe(0);
    expect(missingGraph.traceCount).toBe(0);
  });

  test('a deleted or unknown test returns null instead of stale markup', () => {
    const f = fixture();
    expect(coverageCellDetailState(f.project, target('test_missing', 'horizontal'), context())).toBeNull();
    const project = { ...f.project, tests: {} };
    expect(coverageCellDetailState(project, target(f.t1.id, 'horizontal'), context())).toBeNull();
  });

  test('conducted tests name the conductor and expose extra tests in the same cell', () => {
    const f = fixture();
    const extra = addTest(f.project, {
      eutId: f.alpha.id, modeId: f.standby.id, name: 'Conducted Line 2', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    expect(testColumnKey(extra)).toBe(testColumnKey(f.t3));
    const state = coverageCellDetailState(
      f.project, target(f.t3.id, 'qp'),
      context({ compare: [{ testId: extra.id, view: 'avg' }] }),
    )!;
    expect(state.conductor).toBe('L');
    expect(state.conductorTitle).toBe('Line');
    expect(state.conductorLabel).toBe('Line');
    expect(state.rangeLabel).toBe('0.15–30 MHz');
    expect(state.extraTests).toHaveLength(1);
    expect(state.extraTests[0].testId).toBe(extra.id);
    expect(state.extraTests[0].name).toBe('Conducted Line 2');
    expect(state.extraTests[0].views.map((v) => v.view)).toEqual(['qp', 'avg', 'pk']);
    expect(state.extraTests[0].views.map((v) => v.label)).toEqual(['QP', 'AVG', 'PK']);
    expect(state.extraTests[0].views.map((v) => v.on)).toEqual([false, true, false]);
    expect(state.compareOn).toBe(false);
  });
});

describe('coverage cell detail markup', () => {
  test('renders the kicker, header, scope/change/range/status rows and actions', () => {
    const f = fixture();
    const state = coverageCellDetailState(f.project, target(f.t1.id, 'horizontal'), context({ compare: [{ testId: f.t1.id, view: 'horizontal' }] }))!;
    const html = coverageCellDetailHtml(state);
    expect(html.startsWith('<div class="tg-detail-kicker"><span class="tg-cat tg-cat-radiated">Radiated</span><span>CISPR 11</span></div>')).toBe(true);
    expect(html).toContain('<div class="tg-detail-head"><h4 id="tg-cell-detail-title">CISPR 11 radiated</h4>');
    expect(html).toContain('data-tg-detail-close="1" title="Close the cell detail" aria-label="Close the cell detail">×</button>');
    expect(html).toContain('<div class="tg-detail-row"><strong>Alpha &lt;b&gt;</strong> / Standby &lt;mode&gt;</div>');
    expect(html).toContain('<div class="tg-detail-row tg-detail-change">Change: <strong>R56 22k</strong></div>');
    expect(html).toContain('<div class="tg-detail-row">30–1000 MHz</div>');
    expect(html).toContain('<div class="tg-detail-row">Horizontal</div>');
    expect(html).toContain('<span class="tg-pill tg-pass">✓ Pass · +20.0 dB</span>');
    expect(html).toMatch(/Latest run: <strong>[A-Z][a-z]{2} \d{1,2}, 2026<\/strong>/);
    expect(html).toContain('<div class="tg-detail-row">1 run · 1 trace</div>');
    expect(html).toContain('data-tg-detail-compare="1" aria-pressed="true" data-test="' + f.t1.id + '" data-view="horizontal">✓ In comparison · Horizontal</button>');
    expect(html).toContain('data-tg-detail-open="' + f.t1.id + '" data-view="horizontal">Open in Spectrum</button>');
    expect(html).toContain('data-tg-detail-runs="' + f.t1.id + '">Runs…</button>');
    expect(html).toContain('data-tg-detail-import="' + f.t1.id + '">Import traces</button>');
    expect(html).not.toContain('tg-detail-extra');
  });

  test('renders fail and not-run pills, and omits a blank change row', () => {
    const f = fixture();
    const failState = coverageCellDetailState(f.project, target(f.t1.id, 'vertical'), context())!;
    const failHtml = coverageCellDetailHtml(failState);
    expect(failHtml).toContain('<span class="tg-pill tg-fail">✕ Fail · 15.0 dB over</span>');
    expect(failHtml).toContain('Compare · Vertical');

    const none = coverageCellDetailState(f.project, target(f.t3.id, 'qp'), context())!;
    const noneHtml = coverageCellDetailHtml(none);
    expect(noneHtml).toContain('<span class="tg-pill tg-notRun">○ Not run</span>');
    expect(noneHtml).toContain('Latest run: <strong>not run</strong>');
    expect(noneHtml).toContain('<div class="tg-detail-row">0 runs · 0 traces</div>');
    expect(noneHtml).not.toContain('tg-detail-change');
  });

  test('conducted kicker includes the conductor label', () => {
    const f = fixture();
    const state = coverageCellDetailState(f.project, target(f.t3.id, 'qp'), context())!;
    const html = coverageCellDetailHtml(state);
    expect(html).toContain('<span class="tg-cat tg-cat-conducted">Conducted</span>');
    expect(html).toContain('<span class="tg-conductor" title="Line">Line</span>');
    expect(html).toContain('<div class="tg-detail-row">0.15–30 MHz</div>');
  });

  test('extra tests list compare-mini buttons with singular/plural counts', () => {
    const f = fixture();
    const extra = addTest(f.project, {
      eutId: f.alpha.id, modeId: f.standby.id, name: 'Conducted Line 2', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    const state = coverageCellDetailState(
      f.project, target(f.t3.id, 'qp'),
      context({ compare: [{ testId: extra.id, view: 'avg' }], viewOnly: true }),
    )!;
    const html = coverageCellDetailHtml(state);
    expect(html).toContain('<div class="tg-detail-row tg-detail-row-spaced"><strong>1 more test in this cell</strong></div>');
    expect(html).toContain('<div class="tg-detail-extra"><span title="Conducted Line 2">Conducted Line 2</span>');
    expect(html).toContain('class="btn btn-secondary" type="button" data-tg-compare-mini="1" aria-pressed="false" data-test="' + extra.id + '" data-view="qp" title="Add QP for Conducted Line 2 to comparison" aria-label="Add QP for Conducted Line 2 to comparison">QP</button>');
    expect(html).toContain('class="btn btn-secondary is-on" type="button" data-tg-compare-mini="1" aria-pressed="true" data-test="' + extra.id + '" data-view="avg" title="Remove Average for Conducted Line 2 from comparison" aria-label="Remove Average for Conducted Line 2 from comparison">AVG</button>');
    expect(html).toContain('data-view="pk" title="Add Peak for Conducted Line 2 to comparison" aria-label="Add Peak for Conducted Line 2 to comparison">PK</button>');
    expect(html).not.toContain('data-tg-detail-import');

    const second = addTest(f.project, {
      eutId: f.alpha.id, modeId: f.standby.id, name: 'Conducted Line 3', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    const state2 = coverageCellDetailState(f.project, target(f.t3.id, 'qp'), context())!;
    expect(state2.extraTests.map((t) => t.testId)).toEqual([extra.id, second.id]);
    expect(coverageCellDetailHtml(state2)).toContain('2 more tests in this cell');
  });

  test('hostile test, note, scope and extra-test text is escaped', () => {
    const f = fixture();
    const extra = addTest(f.project, {
      eutId: f.alpha.id, modeId: f.standby.id, name: 'Extra <script>', standard: 'CISPR 11',
      category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
    })!;
    const tests = { ...f.project.tests };
    tests[f.t3.id] = { ...tests[f.t3.id], name: 'Conducted <img src=x>', notes: 'a & "b"' };
    const project = {
      ...f.project,
      tests,
      euts: { ...(f.project.euts || {}), [f.alpha.id]: { ...f.project.euts![f.alpha.id], name: '<b>EUT</b>' } },
      modes: { ...(f.project.modes || {}), [f.standby.id]: { ...f.project.modes![f.standby.id], name: 'Mode <i>' } },
    };
    const state = coverageCellDetailState(project, target(f.t3.id, 'qp'), context())!;
    expect(state.extraTests[0].testId).toBe(extra.id);
    const html = coverageCellDetailHtml(state);
    expect(html).toContain('<h4 id="tg-cell-detail-title">Conducted &lt;img src=x&gt;</h4>');
    expect(html).toContain('Change: <strong>a &amp; &quot;b&quot;</strong>');
    expect(html).toContain('<strong>&lt;b&gt;EUT&lt;/b&gt;</strong> / Mode &lt;i&gt;');
    expect(html).toContain('<span title="Extra &lt;script&gt;">Extra &lt;script&gt;</span>');
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>EUT</b>');
  });

  test('explicit state renders without a project (pure builder)', () => {
    const state: CoverageCellDetailState = {
      testId: 'test_x', testName: 'Custom test', testNotes: '', category: 'radiated',
      categoryLabel: 'Radiated', standard: 'Custom test', conductor: null,
      conductorTitle: '', conductorLabel: '', eutName: 'EUT', modeName: 'Mode',
      rangeLabel: '30–1000 MHz', view: 'horizontal', viewLabel: 'Horizontal',
      status: { status: 'pending', marginDb: null, traceCount: 1 },
      latestDate: '2026-01-02T00:00:00.000Z', runCount: 2, traceCount: 1,
      extraTests: [], compareOn: false, viewOnly: false,
    };
    const html = coverageCellDetailHtml(state);
    expect(html).toContain('<span class="tg-pill tg-pending">◔ Measured · no checked limit</span>');
    expect(html).toContain('2 runs · 1 trace');
    expect(html).toContain('data-view="horizontal">Compare · Horizontal</button>');
  });
});
