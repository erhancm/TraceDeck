import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { orderedComparisonMeasurements, type ComparisonPick } from '../src/compare/model';
import {
  compareMeasureCellHtml,
  comparePanelsHtml,
  comparePeaksPanelHtml,
  comparePointsPanelHtml,
  compareWindowsPanelHtml,
} from '../src/ui/compare-panels';
import type { Peak } from '../src/types/chart';
import type { Graph, Project, Trace } from '../src/types/project';

function trace(id: string, freqs: number[], amps: number[]): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

function fixture(): { project: Project; picks: ComparisonPick[] } {
  const project = normalizeProjectShape(new ProjectState().project);
  const eutA = addEut(project, { name: 'EUT A <b>', serial: 'A1' })!;
  const modeA = addMode(project, eutA.id, { name: 'Small & Load' })!;
  const eutB = addEut(project, { name: 'EUT B', serial: 'B1' })!;
  const modeB = addMode(project, eutB.id, { name: 'Full Load' })!;
  const tA = addTest(project, { eutId: eutA.id, modeId: modeA.id, name: 'Test "<img>"', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 })!;
  const tB = addTest(project, { eutId: eutB.id, modeId: modeB.id, name: 'Full Load run', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 })!;

  function graph(id: string, name: string, testId: string, withLimit: boolean): Graph {
    const g = createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.testId = testId;
    g.viewKind = 'horizontal';
    g.traces = [trace(id + '-t', [30, 120, 300, 1000], [10, 47, 20, 5])];
    if (withLimit) {
      g.limits = {
        'limit-cispr11-b-3m': {
          label: 'CISPR 11 Class B', color: '#f97316', defaultChecked: true,
          data: [{ x: 30, y: 40 }, { x: 1000, y: 40 }],
        },
      };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
    }
    project.graphs[id] = g;
    return g;
  }

  const gA = graph('gA', 'HA', tA.id, true);
  const gB = graph('gB', 'HB', tB.id, false);
  gA.markers = [{ freq: 120, amp: 47, trace: 'gA-t' } as never];
  gB.markers = [{ freq: 300, amp: 20, trace: 'gB-t' } as never];
  gA.zoomWindows = [{
    name: 'Zoom <Area> Profile 1', xMin: 100, xMax: 300, yMin: 10, yMax: 50,
    visible: true, enabled: false,
  }];
  gB.zoomWindows = [{
    name: '', xMin: 30, xMax: 1000, yMin: 0, yMax: 80,
    visible: false, enabled: true,
  }];
  addRun(project, tA.id, { views: { horizontal: 'gA' }, date: '2026-10-26T10:11:08.000Z' });
  addRun(project, tB.id, { views: { horizontal: 'gB' }, date: '2026-10-29T09:00:00.000Z' });

  return {
    project,
    picks: [
      { testId: tA.id, view: 'horizontal' },
      { testId: tB.id, view: 'horizontal' },
    ],
  };
}

describe('comparison management panels', () => {
  test('measurement cell escapes hostile labels and carries the palette class', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const html = compareMeasureCellHtml(measurements[0], 3);
    expect(html).toContain('tg-compare-swatch cp-3');
    expect(html).toContain('EUT A &lt;b&gt; / Small &amp; Load');
    expect(html).toContain('Test &quot;&lt;img&gt;&quot; · H');
    expect(html).not.toContain('<b>');
  });

  test('windows table lists rows with checkboxes, fallback names and chart-gated controls', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const html = compareWindowsPanelHtml(measurements, 'dBµV/m', { chartOn: true });
    expect(html).toContain('2 windows');
    expect(html).toContain('Zoom &lt;Area&gt; Profile 1');
    expect(html).toContain('>Window 1</td>');
    expect(html).toContain('data-compare-window-visible="0:0" checked');
    expect(html).toContain('data-compare-window-print="0:0"');
    expect(html).toContain('data-compare-window-visible="1:0"');
    expect(html).toContain('data-compare-window-focus="1:0"');
    expect(html).toContain('aria-label="Focus view on Window 1 for EUT B / Full Load — Full Load run">Focus view</button>');
    expect(html).toContain('aria-label="Box for Zoom &lt;Area&gt; Profile 1 on EUT A &lt;b&gt; / Small &amp; Load — Test &quot;&lt;img&gt;&quot;"');
    expect(html).toContain('aria-label="Print Window 1 for EUT B / Full Load — Full Load run"');
    expect(html).toContain('aria-label="Report zoom windows"');
    expect(html).toContain('<th scope="col">Measurement</th>');
    expect(html).toContain('<th scope="row"><span class="tg-compare-swatch');
    expect(html).not.toContain('id="tg-compare-capture" disabled');
    expect(html).not.toContain('data-compare-window-focus="0:0" disabled');
    expect(html).toContain('Amp range (dBµV/m)');

    const off = compareWindowsPanelHtml(measurements, 'dBµV/m', { chartOn: false });
    expect(off).toContain('id="tg-compare-capture" disabled');
    expect(off).toContain('data-compare-window-focus="0:0" disabled');
  });

  test('windows table shows an empty row when no view holds a window', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    measurements.forEach((m) => {
      if (m.graph) m.graph.zoomWindows = [];
    });
    const html = compareWindowsPanelHtml(measurements, 'dBµV/m', { chartOn: true });
    expect(html).toContain('0 windows');
    expect(html).toContain('No zoom windows captured on the selected views.');
  });

  test('peaks table sorts worst overshoot first, resolves trace labels and formats dashes', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const peaks: Peak[][] = [
      [
        { trace: 'gA-t', freq: 120, amp: 47, limitVal: Number.NaN, margin: 3.5 },
        { trace: 'missing', freq: 30, amp: 10, limitVal: 40, margin: 0.25 },
      ],
      [{ trace: 'gB-t', freq: 300, amp: 20, limitVal: 40, margin: 7.126 }],
    ];
    const html = comparePeaksPanelHtml(measurements, peaks, 'dBµV/m');
    expect(html).toContain('3 peaks · worst first');
    const first = html.indexOf('+7.13 dB');
    const second = html.indexOf('+3.50 dB');
    const third = html.indexOf('+0.25 dB');
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(second);
    expect(second).toBeLessThan(third);
    expect(html).toContain('gB-t');
    expect(html).toContain('missing');
    expect(html).toContain('<td>—</td>');
    expect(html).toContain('+7.13 dB');
  });

  test('peaks table explains empty states with or without checked limits', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const withLimits = comparePeaksPanelHtml(measurements, [[], []], 'dBµV/m');
    expect(withLimits).toContain('0 peaks · worst first');
    expect(withLimits).toContain('No sample exceeds the checked limits on the selected views.');

    const clean = fixture();
    orderedComparisonMeasurements(clean.project, clean.picks).forEach((m) => {
      if (m.graph) {
        m.graph.limits = {};
        m.graph.limitCheckedStates = {};
      }
    });
    const cleanMeasurements = orderedComparisonMeasurements(clean.project, clean.picks);
    const noLimits = comparePeaksPanelHtml(cleanMeasurements, [[], []], 'dBµV/m');
    expect(noLimits).toContain('No checked limit lines on the selected views, so there is nothing to exceed.');
  });

  test('peaks table caps at 150 rows with a truncated note', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const many: Peak[] = Array.from({ length: 151 }, (_, i) => ({
      trace: 'gA-t', freq: 100 + i, amp: 50, limitVal: 40, margin: 10 - i * 0.01,
    }));
    const html = comparePeaksPanelHtml(measurements, [many, []], 'dBµV/m');
    expect(html).toContain('151 peaks · worst 150 shown');
    expect((html.match(/<tr>/g) || []).length).toBe(151);
  });

  test('points table renders target, delta classes and escaped trace text', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    measurements[0].graph!.limits = {
      'limit-cispr11-b-3m': {
        label: 'Limit "<x>"', color: '#f97316', defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 1000, y: 40 }],
      },
    };
    measurements[0].graph!.markers = [
      { freq: 120, amp: 47, trace: 'gA-t' } as never,
      { freq: 300, amp: 30, trace: 'gA<&>-t' } as never,
      { freq: 30, amp: 35, trace: '' } as never,
    ];
    const html = comparePointsPanelHtml(measurements, 'dBµV/m');
    expect(html).toContain('4 points');
    expect(html).toContain('Limit &quot;&lt;x&gt;&quot;');
    expect(html).toContain('tg-delta fail">+7.00 dB');
    expect(html).toContain('gA&lt;&amp;&gt;-t');
    expect(html).toContain('<td>—</td>');
    expect(html).toContain('data-compare-point-delete="0:2"');
    expect(html).toContain('aria-label="User selected points"');
    expect(html).toContain('aria-label="Delete point at 30.0000 MHz on EUT A &lt;b&gt; / Small &amp; Load — Test &quot;&lt;img&gt;&quot;"');
  });

  test('points table shows an empty row when no markers exist', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    measurements.forEach((m) => {
      if (m.graph) m.graph.markers = [];
    });
    const html = comparePointsPanelHtml(measurements, 'dBµV/m');
    expect(html).toContain('0 points');
    expect(html).toContain('No user selected points on the selected views.');
  });

  test('combined panels join windows, peaks and points in screen order', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const peaks: Peak[][] = [[], []];
    const combined = comparePanelsHtml(measurements, peaks, 'dBµV/m', { chartOn: true });
    expect(combined).toBe(
      compareWindowsPanelHtml(measurements, 'dBµV/m', { chartOn: true })
      + comparePeaksPanelHtml(measurements, peaks, 'dBµV/m')
      + comparePointsPanelHtml(measurements, 'dBµV/m'),
    );
    expect(combined.indexOf('Report Zoom Windows')).toBeLessThan(combined.indexOf('Automated Limit Exceedance Peaks'));
    expect(combined.indexOf('Automated Limit Exceedance Peaks')).toBeLessThan(combined.indexOf('User Selected Points'));
  });
});
