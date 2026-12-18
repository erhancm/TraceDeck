import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import { addRun } from '../src/state/organizer-selection';
import { comparisonSummary, orderedComparisonMeasurements, type ComparisonPick } from '../src/compare/model';
import { compareFreqLabel, compareSummaryHtml, compareTableHtml } from '../src/ui/compare-overview';
import type { Graph, Project, Trace } from '../src/types/project';

function trace(id: string, freqs: number[], amps: number[]): Trace {
  return { id, label: id, borderColor: '#000', hidden: false, freqs, amps };
}

function fixture(): { project: Project; picks: ComparisonPick[] } {
  const project = normalizeProjectShape(new ProjectState().project);
  const eutA = addEut(project, { name: 'EUT <A>', serial: 'A1' })!;
  const modeA = addMode(project, eutA.id, { name: 'Mode "1" & idle' })!;
  const eutB = addEut(project, { name: 'EUT B', serial: 'B1' })!;
  const modeB = addMode(project, eutB.id, { name: 'Full Load' })!;
  const tA = addTest(project, { eutId: eutA.id, modeId: modeA.id, name: 'Radiated <img>', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, category: 'radiated' })!;
  const tB = addTest(project, { eutId: eutB.id, modeId: modeB.id, name: 'Second run', standard: '', rangeMin: 150, rangeMax: 30000, category: 'radiated' })!;

  function graph(id: string, testId: string): Graph {
    const g = createGraphShape(id, id, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.testId = testId;
    g.viewKind = 'horizontal';
    g.traces = [trace(id + '-t', [30, 120, 300, 1000], [10, 47, 20, 5])];
    project.graphs[id] = g;
    return g;
  }

  graph('gA', tA.id);
  graph('gB', tB.id);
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

describe('comparison screen overview', () => {
  test('summary line reports counts, range, unit and colour legend', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const summary = comparisonSummary(measurements);
    const html = compareSummaryHtml(summary, 'dBµV/m');
    expect(html).toContain('<strong>Radiated</strong> · ');
    expect(html).toContain('<strong>2</strong> measurements');
    expect(html).toContain('<strong>2</strong> traces');
    expect(html).toContain(' pass · ');
    expect(html).toContain('MHz · dBµV/m · one colour per measurement; limit lines keep their own style');
  });

  test('summary uses singular trace and shows pending only when present', () => {
    const base = comparisonSummary([]);
    const html = compareSummaryHtml({ ...base, measurements: 1, traces: 1, pending: 3, category: null }, 'dBµA/m');
    expect(html).toContain('<strong>1</strong> trace');
    expect(html).not.toContain('traces');
    expect(html).toContain('· 3 pending');
    expect(html).not.toContain('<strong>·');
    expect(html).toContain('30–1000 MHz · dBµA/m');
    const noPending = compareSummaryHtml({ ...base, measurements: 2, traces: 2, pending: 0 }, 'dBµV/m');
    expect(noPending).not.toContain('pending');
  });

  test('table escapes hostile names and falls back to Custom standard', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const html = compareTableHtml(measurements, 'dBµV/m');
    expect(html).toContain('EUT &lt;A&gt; / Mode &quot;1&quot; &amp; idle');
    expect(html).toContain('Radiated &lt;img&gt;');
    expect(html).not.toContain('<img>');
    expect(html).toContain('>Custom<');
    expect(html).toContain('tg-compare-swatch cp-0');
    expect(html).toContain('tg-compare-swatch cp-1');
  });

  test('table rows carry view, range, run date and status', () => {
    const { project, picks } = fixture();
    const measurements = orderedComparisonMeasurements(project, picks);
    const html = compareTableHtml(measurements, 'dBµV/m');
    expect(html).toContain('<td>H</td>');
    expect(html).toContain('30–1000 MHz');
    expect(html).toContain('150–30000 MHz');
    expect(html).toContain('tg-cell-status tg-');
    expect(html).toContain('aria-label="Measurement comparison"');
    expect(html).toContain('<thead><tr><th scope="col" aria-label="Colour"></th><th scope="col">Measurement</th>');
    expect(html).toContain('<th scope="row"><div class="tg-compare-name">');
    const noRun = compareTableHtml([{ ...measurements[0], run: null }], 'dBµV/m');
    expect(noRun).toContain('<td>not run</td>');
  });

  test('table renders pass, fail, pending and not-planned statuses', () => {
    const { project, picks } = fixture();
    const base = orderedComparisonMeasurements(project, picks)[0];
    const withStatus = (status: string, marginDb: number | null) => ({
      ...base,
      status: { ...base.status, status: status as never, marginDb },
    });
    const html = compareTableHtml([
      withStatus('pass', null),
      withStatus('fail', 4.25),
    ], 'dBµV/m');
    expect(html).toContain('tg-pass">✓ Pass</span>');
    expect(html).toContain('tg-fail">✕ Fail</span>');
    expect(html).toContain('<td>4.3 dB over</td>');
    expect(html).toContain('<td>—</td>');
    const other = compareTableHtml([withStatus('pending', 1.2), withStatus('notPlanned', null)], 'dBµV/m');
    expect(other).toContain('tg-pending">◔ Pending</span>');
    expect(other).toContain('tg-notRun">— —</span>');
    expect(other).toContain('+1.2 dB');
  });

  test('table shows singular peak with GHz above 1000 MHz', () => {
    const { project, picks } = fixture();
    const base = orderedComparisonMeasurements(project, picks)[0];
    const html = compareTableHtml([
      { ...base, peak: { amp: 47.46, freq: 24000 } },
      { ...base, peak: { amp: 20, freq: 433.92 } },
      { ...base, peak: { amp: 12.3, freq: Number.NaN } },
      { ...base, peak: null },
    ], 'dBµV/m');
    expect(html).toContain('47.5 dBµV/m @ 24.00 GHz');
    expect(html).toContain('20.0 dBµV/m @ 433.9 MHz');
    expect(html).toContain('12.3 dBµV/m @ —');
    expect(html).toContain('<td>—</td>');
  });

  test('frequency labels cover MHz, GHz and non-finite values', () => {
    expect(compareFreqLabel(30)).toBe('30.0 MHz');
    expect(compareFreqLabel(999.94)).toBe('999.9 MHz');
    expect(compareFreqLabel(1000)).toBe('1.00 GHz');
    expect(compareFreqLabel(2400)).toBe('2.40 GHz');
    expect(compareFreqLabel(Number.POSITIVE_INFINITY)).toBe('—');
    expect(compareFreqLabel(Number.NaN)).toBe('—');
  });
});
