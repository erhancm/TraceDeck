// Rename and delete mutators for the EUT -> mode -> test -> run organizer. Each
// function keeps the graphs in step with the renamed scope fields and reports the
// graph/run ids a delete frees so the caller can drop or detach their tabs.
//
// Extracted from organizer.ts (item 017) to keep that module under the megafile limit.
// This module depends on organizer.ts for ensureOrganizer and organizer-create.ts
// for the unique-name helpers;
// organizer.ts does not import it back, so there is no cycle.

import type { Project, ViewKind } from '../types/project';
import { ensureOrganizer } from './organizer';
import {
  uniqueEutName,
  uniqueModeName,
  uniqueTestName,
} from './organizer-create';

// --- Rename / delete ----------------------------------------------------------

export function renameEut(project: Project, eutId: string, name: string): string | null {
  const p = ensureOrganizer(project);
  const eut = p.euts[eutId];
  if (!eut) return null;
  const old = eut.name;
  const next = uniqueEutName(project, name, eutId);
  if (next === old) return old;
  eut.name = next;
  Object.keys(project.graphs).forEach((id) => {
    const graph = project.graphs[id];
    const test = graph.testId ? p.tests[graph.testId] : null;
    if (!test || test.eutId !== eutId) return;
    if (graph.doc && graph.doc.eut === old) graph.doc.eut = next;
  });
  return next;
}

export function renameMode(project: Project, modeId: string, name: string): string | null {
  const p = ensureOrganizer(project);
  const mode = p.modes[modeId];
  if (!mode) return null;
  const old = mode.name;
  const next = uniqueModeName(project, mode.eutId, name, modeId);
  if (next === old) return old;
  mode.name = next;
  Object.keys(project.graphs).forEach((id) => {
    const graph = project.graphs[id];
    const test = graph.testId ? p.tests[graph.testId] : null;
    if (!test || test.modeId !== modeId) return;
    if (graph.doc && graph.doc.operatingMode === old) graph.doc.operatingMode = next;
  });
  return next;
}

export function renameTest(project: Project, testId: string, name: string): string | null {
  const p = ensureOrganizer(project);
  const test = p.tests[testId];
  if (!test) return null;
  const next = uniqueTestName(project, test.modeId, name, testId);
  test.name = next;
  return next;
}

export function deleteRun(project: Project, runId: string): { graphIds: string[] } {
  const p = ensureOrganizer(project);
  const run = p.runs[runId];
  if (!run) return { graphIds: [] };
  const graphIds = Object.values(run.views).filter((gid): gid is string => !!gid);
  const test = p.tests[run.testId];
  if (test) {
    test.runIds = test.runIds.filter((id) => id !== runId);
    Object.keys(test.selectedRunByView).forEach((view) => {
      if (test.selectedRunByView[view as ViewKind] === runId) delete test.selectedRunByView[view as ViewKind];
    });
  }
  delete p.runs[runId];
  return { graphIds };
}

export function deleteTest(project: Project, testId: string): { graphIds: string[]; runIds: string[] } {
  const p = ensureOrganizer(project);
  const test = p.tests[testId];
  if (!test) return { graphIds: [], runIds: [] };
  const runIds = Object.keys(p.runs).filter((id) => p.runs[id].testId === testId);
  const graphIds = new Set<string>();
  runIds.forEach((id) => {
    Object.values(p.runs[id].views).forEach((gid) => {
      if (gid) graphIds.add(gid);
    });
    delete p.runs[id];
  });
  Object.keys(project.graphs).forEach((gid) => {
    if (project.graphs[gid].testId === testId) graphIds.add(gid);
  });
  delete p.tests[testId];
  if (p.currentTestId === testId) p.currentTestId = Object.keys(p.tests)[0] || null;
  return { graphIds: Array.from(graphIds), runIds };
}

export function deleteMode(project: Project, modeId: string): { graphIds: string[]; runIds: string[]; testIds: string[] } {
  const p = ensureOrganizer(project);
  const mode = p.modes[modeId];
  if (!mode) return { graphIds: [], runIds: [], testIds: [] };
  const testIds = Object.keys(p.tests).filter((id) => p.tests[id].modeId === modeId);
  const graphIds: string[] = [];
  const runIds: string[] = [];
  testIds.forEach((id) => {
    const removed = deleteTest(project, id);
    graphIds.push(...removed.graphIds);
    runIds.push(...removed.runIds);
  });
  delete p.modes[modeId];
  const eut = p.euts[mode.eutId];
  if (eut) eut.modeIds = eut.modeIds.filter((id) => id !== modeId);
  return { graphIds, runIds, testIds };
}

export function deleteEut(project: Project, eutId: string): {
  graphIds: string[];
  runIds: string[];
  testIds: string[];
  modeIds: string[];
} {
  const p = ensureOrganizer(project);
  const eut = p.euts[eutId];
  if (!eut) return { graphIds: [], runIds: [], testIds: [], modeIds: [] };
  const modeIds = Object.keys(p.modes).filter((id) => p.modes[id].eutId === eutId);
  const graphIds: string[] = [];
  const runIds: string[] = [];
  const testIds: string[] = [];
  modeIds.forEach((id) => {
    const removed = deleteMode(project, id);
    graphIds.push(...removed.graphIds);
    runIds.push(...removed.runIds);
    testIds.push(...removed.testIds);
  });
  delete p.euts[eutId];
  return { graphIds, runIds, testIds, modeIds };
}
