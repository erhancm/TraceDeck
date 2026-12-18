// Legacy project migration: reads graphs that predate the EUT -> mode -> test -> run
// organizer and plans (then applies) the smallest set of tests, runs and view
// assignments that files them without losing data.
//
// Extracted from organizer.ts (item 013) to keep that module under the megafile limit.
// This module depends on organizer.ts for the mutation helpers; organizer.ts does not
// import it back, so there is no cycle.

import type {
  Project,
  Graph,
  ViewKind,
  TestPolarity,
  EmissionCategory,
  Conductor,
} from '../types/project';
import { CONDUCTOR_LABELS, categoryViews } from '../core/emission';
import {
  LEGACY_CONDUCTOR_VIEW,
  VIEW_KINDS,
  ensureOrganizer,
  polarityForView,
} from './organizer';
import {
  addEut,
  addMode,
  addTest,
} from './organizer-create';
import { addRun, assignGraphToView, latestRunForView } from './organizer-selection';
import { syncGraphScopeFields } from './organizer-print';
import { coerceViewForCategory, graphCategory, laneForGraph } from './organizer-views';

export interface MigrationRunPlan {
  views: Partial<Record<ViewKind, string>>;
  date: string;
  operator: string;
}

export interface MigrationGroup {
  eutName: string;
  modeName: string;
  category: EmissionCategory;
  standard: string;
  testName: string;
  rangeMin: number;
  rangeMax: number;
  /** Conducted only: the one mains conductor the grouped views measured. */
  conductor?: Conductor;
  runs: MigrationRunPlan[];
  graphIds: string[];
}

export interface MigrationPlan {
  groups: MigrationGroup[];
  unassignedGraphIds: string[];
}

function effectiveDoc(project: Project, graph: Graph, key: string): string {
  const shared = project.sharedFieldKeys || [];
  if (shared.indexOf(key) !== -1 && project.sharedDoc && project.sharedDoc[key] != null) {
    return String(project.sharedDoc[key] || '');
  }
  const value = graph.doc ? graph.doc[key] : '';
  return typeof value === 'string' ? value : '';
}

function inferStandard(graph: Graph): string {
  const labels = Object.values(graph.limits || {})
    .map((l) => String((l as { label?: string }).label || ''))
    .join(' ');
  const text = `${graph.name || ''} ${labels}`;
  const do160 = /DO[-\s]?160[-\s]*([A-Z])?/i.exec(text);
  if (do160) return do160[1] ? `DO-160${do160[1].toUpperCase()}` : 'DO-160';
  const cispr = /CISPR\s*(\d+)/i.exec(text);
  if (cispr) return `CISPR ${cispr[1]}`;
  const en = /EN\s*(\d{5})/i.exec(text);
  if (en) return `EN ${en[1]}`;
  const iec = /IEC\s*(\d{4,5})/i.exec(text);
  if (iec) return `IEC ${iec[1]}`;
  const mil = /MIL[-\s]?STD[-\s]*(\d+)/i.exec(text);
  if (mil) return `MIL-STD-${mil[1]}`;
  return 'Custom';
}

function inferView(project: Project, graph: Graph): ViewKind | null {
  const polarity = effectiveDoc(project, graph, 'polarity').toUpperCase();
  // "N line" is Neutral, not the word "line": test it before the line patterns.
  if (/NEUTRAL|\bN\b[\s_-]*LINE/.test(polarity)) return 'neutral';
  if (/\bLINE\b|\bLIVE\b|\bL[123]\b/.test(polarity)) return 'line';
  if (/\bH\b|HORIZONTAL/.test(polarity)) return 'horizontal';
  if (/\bV\b|VERTICAL/.test(polarity)) return 'vertical';
  if (/AMBIENT/.test(polarity)) return 'ambient';
  const name = graph.name || '';
  if (/AMBIENT/i.test(name)) return 'ambient';
  if (/(^|[\s_\-\[\(])(N|NEUTRAL)([\s_\-\]\)]|$)/i.test(name)) return 'neutral';
  if (/(^|[\s_\-\[\(])(L|LINE|LIVE)([\s_\-\]\)]|$)/i.test(name)) return 'line';
  if (/(^|[\s_\-\[\(])(H|HORIZONTAL)([\s_\-\]\)]|$)/i.test(name)) return 'horizontal';
  if (/(^|[\s_\-\[\(])(V|VERTICAL)([\s_\-\]\)]|$)/i.test(name)) return 'vertical';
  return null;
}

function baseViewName(graph: Graph): string {
  return (graph.name || 'View')
    .replace(/\[\s*(H|V|L|N)\s*\]/gi, ' ')
    .replace(/\(\s*(H|V|L|N)\s*\)/gi, ' ')
    .replace(/(^|[\s_\-])(HORIZONTAL|VERTICAL|AMBIENT|LINE|NEUTRAL)([\s_\-]|$)/gi, ' ')
    .replace(/(^|[\s_\-])(H|V)([\s_\-]|$)/gi, ' ')
    .replace(/[_\-\s]+/g, ' ')
    .trim() || 'View';
}

export function planLegacyMigration(project: Project): MigrationPlan {
  ensureOrganizer(project);
  const groups = new Map<string, MigrationGroup>();
  const unassignedGraphIds: string[] = [];
  const assigned = new Set<string>();

  Object.keys(project.graphs).forEach((id) => {
    const graph = project.graphs[id];
    if (!graph || graph.testId || assigned.has(id)) return;
    const view = inferView(project, graph);
    if (!view) {
      unassignedGraphIds.push(id);
      return;
    }
    const eutName = effectiveDoc(project, graph, 'eut').trim() || 'Unnamed EUT';
    const modeName = effectiveDoc(project, graph, 'operatingMode').trim()
      || effectiveDoc(project, graph, 'operationCondition').trim()
      || 'Default mode';
    const standard = inferStandard(graph);
    const category = graphCategory(project, graph);
    // A conducted view's own polarity is the conductor it measured. Grouping includes it,
    // so Line and Neutral become two tests rather than two lanes of one.
    const conductor: Conductor | undefined = category === 'conducted'
      ? (LEGACY_CONDUCTOR_VIEW[view] || 'L')
      : undefined;
    const vp = graph.defaultViewport || project.defaultViewport || { xMin: 30, xMax: 1000 };
    const rangeMin = vp.xMin;
    const rangeMax = vp.xMax;
    const key = `${eutName}\u0000${modeName}\u0000${category}\u0000${standard}\u0000${rangeMin}\u0000${rangeMax}\u0000${conductor || ''}`;
    let group = groups.get(key);
    if (!group) {
      const testName = standard === 'Custom' ? baseViewName(graph) : standard;
      group = {
        eutName,
        modeName,
        category,
        standard,
        testName: conductor ? testName + ' · ' + CONDUCTOR_LABELS[conductor] : testName,
        rangeMin,
        rangeMax,
        conductor,
        runs: [],
        graphIds: [],
      };
      groups.set(key, group);
    }
    group.graphIds.push(id);
    assigned.add(id);
  });

  // Pair the category's two roles that share a base name and range into one run; leave
  // the rest as single-view runs. Ambient graphs join the first run lacking an ambient view.
  groups.forEach((group) => {
    if (group.category === 'conducted') {
      // A conducted view is one detector measurement on one conductor, so each is its own
      // run: the lane is the detector its traces carry, and the conductor lives on the test.
      group.graphIds.forEach((id) => {
        const graph = project.graphs[id];
        if (inferView(project, graph) === 'ambient') {
          const run = group.runs.find((r) => !r.views.ambient);
          if (run) run.views.ambient = id;
          else {
            group.runs.push({
              views: { ambient: id },
              date: new Date().toISOString(),
              operator: effectiveDoc(project, graph, 'operator'),
            });
          }
          return;
        }
        const lane = laneForGraph(graph);
        group.runs.push({
          views: { [lane]: id } as Partial<Record<ViewKind, string>>,
          date: new Date().toISOString(),
          operator: effectiveDoc(project, graph, 'operator'),
        });
      });
      return;
    }
    const roles = categoryViews(group.category);
    const buckets = new Map<string, { h: string[]; v: string[]; ambient: string[] }>();
    group.graphIds.forEach((id) => {
      const graph = project.graphs[id];
      const view = coerceViewForCategory(inferView(project, graph) || 'ambient', group.category);
      const bucketKey = `${baseViewName(graph)}|${graph.defaultViewport ? graph.defaultViewport.xMin : group.rangeMin}|${graph.defaultViewport ? graph.defaultViewport.xMax : group.rangeMax}`;
      let bucket = buckets.get(bucketKey);
      if (!bucket) {
        bucket = { h: [], v: [], ambient: [] };
        buckets.set(bucketKey, bucket);
      }
      if (view === roles[0]) bucket.h.push(id);
      else if (view === roles[1]) bucket.v.push(id);
      else bucket.ambient.push(id);
    });
    buckets.forEach((bucket) => {
      const count = Math.max(bucket.h.length, bucket.v.length);
      for (let i = 0; i < count; i++) {
        const views: Partial<Record<ViewKind, string>> = {};
        if (bucket.h[i]) views[roles[0]] = bucket.h[i];
        if (bucket.v[i]) views[roles[1]] = bucket.v[i];
        const first = project.graphs[bucket.h[i] || bucket.v[i]];
        group.runs.push({
          views,
          date: new Date().toISOString(),
          operator: first ? effectiveDoc(project, first, 'operator') : '',
        });
      }
      bucket.ambient.forEach((id) => {
        const run = group.runs.find((r) => !r.views.ambient);
        if (run) run.views.ambient = id;
        else {
          const graph = project.graphs[id];
          group.runs.push({
            views: { ambient: id },
            date: new Date().toISOString(),
            operator: graph ? effectiveDoc(project, graph, 'operator') : '',
          });
        }
      });
    });
  });

  return {
    groups: Array.from(groups.values()),
    unassignedGraphIds,
  };
}

export interface ApplyMigrationResult {
  testIds: string[];
  assignedGraphIds: string[];
  skippedGraphIds: string[];
}

export function applyLegacyMigration(project: Project, plan: MigrationPlan): ApplyMigrationResult {
  const p = ensureOrganizer(project);
  const testIds: string[] = [];
  const assignedGraphIds: string[] = [];
  const skippedGraphIds: string[] = [];

  plan.groups.forEach((group) => {
    let eut = Object.values(p.euts).find((e) => e.name.toLowerCase() === group.eutName.toLowerCase()) || null;
    if (!eut) {
      eut = addEut(project, { name: group.eutName });
    }
    let mode = Object.values(p.modes).find(
      (m) => m.eutId === eut!.id && m.name.toLowerCase() === group.modeName.toLowerCase(),
    ) || null;
    if (!mode) {
      mode = addMode(project, eut.id, { name: group.modeName });
    }
    if (!mode) return;
    const expectedPols: TestPolarity[] = [];
    categoryViews(group.category).forEach((view) => {
      if (!group.runs.some((r) => r.views[view])) return;
      const polarity = polarityForView(view);
      if (polarity) expectedPols.push(polarity);
    });
    const test = addTest(project, {
      eutId: eut.id,
      modeId: mode.id,
      name: group.testName,
      category: group.category,
      standard: group.standard,
      rangeMin: group.rangeMin,
      rangeMax: group.rangeMax,
      conductor: group.conductor,
      expectedPols: expectedPols.length ? expectedPols : undefined,
    });
    if (!test) return;
    testIds.push(test.id);
    group.runs.forEach((runPlan) => {
      const run = addRun(project, test.id, {
        date: runPlan.date || new Date().toISOString(),
        operator: runPlan.operator,
      });
      if (!run) return;
      Object.keys(runPlan.views).forEach((view) => {
        const gid = runPlan.views[view as ViewKind];
        if (!gid || !project.graphs[gid]) {
          if (gid) skippedGraphIds.push(gid);
          return;
        }
        if (assignGraphToView(project, gid, test.id, run.id, view as ViewKind)) {
          assignedGraphIds.push(gid);
          syncGraphScopeFields(project, gid);
        } else {
          skippedGraphIds.push(gid);
        }
      });
    });
    // The newest run that has each view is that view's current run.
    VIEW_KINDS.forEach((view) => {
      const run = latestRunForView(project, test.id, view);
      if (run) test.selectedRunByView[view] = run.id;
    });
  });

  if (!p.currentTestId && testIds.length) p.currentTestId = testIds[0];
  return { testIds, assignedGraphIds, skippedGraphIds };
}
