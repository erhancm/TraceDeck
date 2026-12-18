// Comparison measurement resolution: turn the user's test/view picks into the graph,
// run, traces and status the coverage matrix would show for each. Pure helpers with no
// DOM or store access; the comparison screen and printed report share them.

import type {
  EmissionCategory,
  Graph,
  Project,
  RunRecord,
  TestRecord,
  Trace,
  ViewKind,
} from '../types/project';
import type { AxisRange } from '../types/chart';
import {
  ensureOrganizer,
} from './organizer';
import { selectedRunForView, testViewGraphId } from './organizer-selection';
import { testCategory, testViewLimitKey } from './organizer-views';
import { evaluateGraphStatus, type StatusInfo } from './organizer-status';

/**
 * A measurement the user picked to compare: one test's view, at the run the coverage
 * matrix already shows for it. This is a viewing selection, never a persisted record.
 */
export interface ComparisonPick {
  testId: string;
  view: ViewKind;
}

export interface TracePeak {
  freq: number;
  amp: number;
}

export interface ComparisonMeasurement {
  key: string;
  testId: string;
  view: ViewKind;
  test: TestRecord;
  /** Radiated or conducted; only same-category measurements share a chart. */
  category: EmissionCategory;
  graphId: string | null;
  graph: Graph | null;
  run: RunRecord | null;
  eutName: string;
  modeName: string;
  standard: string;
  rangeMin: number;
  rangeMax: number;
  /**
   * The view's own frame (its configured viewport, else the project fallback). The
   * comparison opens in this range so a 30–1000 MHz judged band is not stretched to
   * the full 6 GHz sweep the instrument happened to record.
   */
  viewport: AxisRange;
  status: StatusInfo;
  /** Visible traces that actually carry sample arrays, in graph order. */
  traces: Trace[];
  peak: TracePeak | null;
}

export function comparisonPickKey(testId: string, view: ViewKind): string {
  return testId + '|' + view;
}

/** Highest visible sample across the traces, and the frequency it sits on. */
export function comparisonPeak(traces: Trace[]): TracePeak | null {
  let peak: TracePeak | null = null;
  (traces || []).forEach((trace) => {
    if (!trace || trace.hidden) return;
    const freqs = trace.freqs;
    const amps = trace.amps;
    if (!freqs || !amps) return;
    const count = Math.min(freqs.length, amps.length);
    for (let i = 0; i < count; i++) {
      const f = freqs[i];
      const a = amps[i];
      if (!Number.isFinite(f) || !Number.isFinite(a)) continue;
      if (!peak || a > peak.amp) peak = { freq: f, amp: a };
    }
  });
  return peak;
}

/**
 * Resolve picks to the graph/run/status the coverage matrix would show for each. Missing
 * tests and duplicate picks are dropped rather than throwing, so a stale selection
 * survives a rename or a delete with the rest of the comparison intact.
 */
export function comparisonMeasurements(
  project: Project,
  picks: ComparisonPick[],
): ComparisonMeasurement[] {
  const p = ensureOrganizer(project);
  const seen = new Set<string>();
  const out: ComparisonMeasurement[] = [];
  const fallbackViewport: AxisRange = project.defaultViewport
    || { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };
  (picks || []).forEach((pick) => {
    if (!pick || !pick.testId || !pick.view) return;
    const key = comparisonPickKey(pick.testId, pick.view);
    if (seen.has(key)) return;
    seen.add(key);
    const test = p.tests[pick.testId];
    if (!test) return;
    const graphId = testViewGraphId(project, test, pick.view);
    const graph = graphId ? project.graphs[graphId] || null : null;
    let run = graph && graph.runId ? p.runs[graph.runId] || null : null;
    if (!run && graph) {
      // Older imports did not stamp the run's id on the view graph. Attribute it only when
      // the selected run is the one that actually points at this graph, so a planning
      // (not-yet-run) view is never labelled with someone else's date.
      const selected = selectedRunForView(project, test, pick.view);
      if (selected && selected.views[pick.view] === graph.id) run = selected;
    }
    const traces = ((graph && graph.traces) || []).filter((trace) => trace
      && !trace.hidden
      && !!trace.freqs && trace.freqs.length > 0 && !!trace.amps);
    const eut = p.euts[test.eutId] || null;
    const mode = p.modes[test.modeId] || null;
    out.push({
      key,
      testId: test.id,
      view: pick.view,
      test,
      category: testCategory(test),
      graphId,
      graph,
      run,
      eutName: eut ? eut.name : '',
      modeName: mode ? mode.name : '',
      standard: test.standard || '',
      rangeMin: test.rangeMin,
      rangeMax: test.rangeMax,
      viewport: (graph && graph.defaultViewport) || fallbackViewport,
      status: evaluateGraphStatus(graph, testViewLimitKey(test, pick.view)),
      traces,
      peak: comparisonPeak(traces),
    });
  });
  return out;
}
