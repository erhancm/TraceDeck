// Which test each file of one lab run belongs to.
//
// A conducted set is normally a folder, not a file: one EUT measured at several operating
// modes, on each mains conductor. The file already records everything that decides where it
// goes — its Equipment ID, operating mode, coupling, profile date and limit tables — but the
// Import Workspace asks for one destination per commit, so the same EUT, modes and tests are
// re-created once per file and the runs cannot be compared without retyping their conditions.
//
// This module is the pure half of the set import: it reads that identity and returns the
// structure the files describe (EUT → modes → one test per mode and conductor → one run per
// file), plus the detector sweeps each run has to land. It never touches the project, the
// DOM or a file reader, so the grouping can be tested without a browser.
//
// A set import is deliberately narrower than Manual import: conducted .TILs whose limit
// tables are the standard's own, and the sweeps the parser labels for a detector. A file
// outside that shape is reported, not guessed at.

import type { Conductor } from '../types/project';
import { CONDUCTOR_LABELS } from './emission';

export type DetectorLane = 'qp' | 'avg' | 'pk';

export interface ImportSetPoint {
  x: number;
  y: number;
}

/** One parsed object of a queued file, as much of it as the set decision needs. */
export interface ImportSetObject {
  name: string;
  type: string;
  label?: string | null;
  spec?: string | null;
  /** Number of samples; defaults to `points.length` when omitted. */
  pointCount?: number;
  points?: ImportSetPoint[] | null;
}

/** One field TILE recorded in the document's conditions block. */
export interface ImportSetMeta {
  label?: string | null;
  value?: string | null;
  targetKey?: string | null;
}

/** One queued .TIL, in the shape the workspace already holds it. */
export interface ImportSetFile {
  id?: string;
  name: string;
  category: string;
  error?: string | null;
  profileDate?: string | null;
  documentTitle?: string | null;
  metaCandidates?: ImportSetMeta[] | null;
  objects?: ImportSetObject[] | null;
}

/** The standard a lane's limit line names, for resolving its table and graph key. */
export interface ImportSetLimitSpec {
  standard: string;
  klass: string;
  detector: 'QP' | 'AVG';
}

/**
 * An EUT the project already holds, as the set import needs it.
 *
 * A lab does not always import its set into an empty project: the EUT is usually entered
 * first — by hand or from an earlier file — and yesterday's set is filed under it. This is
 * that record, verbatim.
 */
export interface ImportSetTargetEut {
  id: string;
  name: string;
  model?: string;
  serial?: string;
  customer?: string;
  contact?: string;
}

export interface ImportSetOptions {
  /** Stable graph key for a standard table, e.g. `limit-cispr11-b-qp-ce`. */
  limitKey?: (spec: ImportSetLimitSpec) => string;
  /**
   * File the set under this EUT the project already holds instead of creating one from the
   * files. The files' Equipment ID is then a cross-check, not the destination: a set may be
   * filed under the project's own name for a unit whose files record another one, and a
   * queue that records no Equipment ID at all can still be filed under a chosen EUT.
   */
  eut?: ImportSetTargetEut | null;
  /**
   * The standard's own table, when the caller has one. Supplying it turns limit handling
   * from "trust the file" into "prove the file draws the standard": a lane whose points
   * disagree is reported instead of filed against a line it does not match.
   */
  limitPoints?: (spec: ImportSetLimitSpec) => ImportSetPoint[] | null;
  /** dB a file's limit may differ from the standard table, default 0.01. */
  toleranceDb?: number;
}

export interface ImportSetEutPlan {
  /**
   * The project's record to file under when the set targets an EUT it already holds;
   * null when the import creates the EUT the files describe.
   */
  id: string | null;
  name: string;
  model: string;
  serial: string;
  customer: string;
  contact: string;
}

export interface ImportSetLanePlan {
  view: DetectorLane;
  /** Object name of the measured sweep inside its source file. */
  traceName: string;
  /** The parser's display name for that sweep ("Peak detector"). */
  traceLabel: string;
  /** Which standard staircase judges this lane. A Peak pre-scan is judged by the QP line. */
  limitRole: 'qp' | 'avg';
  limitKey: string;
  limitLabel: string;
  limitObject: string;
  limitStandard: string;
  limitClass: string;
  limitPoints: ImportSetPoint[];
  /** True when the file's table matches the standard's; false blocks the set. */
  limitMatched: boolean;
}

export interface ImportSetRunPlan {
  file: string;
  fileId: string;
  /** Profile stamp from the file, or null when it stores none. */
  date: string | null;
  lanes: ImportSetLanePlan[];
}

export interface ImportSetTestPlan {
  mode: string;
  conductor: Conductor;
  name: string;
  standard: string;
  /** The lanes this test's files measured, in tab order. */
  lanes: DetectorLane[];
  limitKeys: Partial<Record<DetectorLane, string>>;
  runs: ImportSetRunPlan[];
  /** Broadest band any of the runs covers, for the planned view. */
  rangeMin: number;
  rangeMax: number;
  detector: string;
}

export interface ImportSetPlan {
  eut: ImportSetEutPlan;
  /** Operating modes in the order the files name them. */
  modes: string[];
  tests: ImportSetTestPlan[];
  fileCount: number;
  runCount: number;
  viewCount: number;
  warnings: string[];
  errors: string[];
}

/** Which lane a detector label/name belongs to, in the order tabs should open. */
const LANE_LABEL: Array<{ view: DetectorLane; label: RegExp }> = [
  { view: 'pk', label: /peak/i },
  { view: 'avg', label: /average|\bavg\b/i },
  { view: 'qp', label: /quasi|\bqp\b/i },
];

// Files whose sweeps carry no detector label (a hand-made .TIL, say) are still recognisable
// by the naming every TILE profile uses for its detector scans.
const LANE_NAME: Record<DetectorLane, RegExp> = {
  pk: /^(?:cal|raw)_(?:quickscan|detailscan)_(?:pk|peak)$/i,
  avg: /^(?:cal|raw)_(?:quickscan|detailscan)_(?:av|avg)$/i,
  qp: /^(?:cal|raw)_(?:quickscan|detailscan)_qp$/i,
};

const LANE_ORDER: DetectorLane[] = ['qp', 'avg', 'pk'];
const LANE_LABELS: Record<DetectorLane, string> = { qp: 'QP', avg: 'Average', pk: 'Peak' };

function objectCount(o: ImportSetObject): number {
  if (typeof o.pointCount === 'number' && Number.isFinite(o.pointCount)) return o.pointCount;
  return Array.isArray(o.points) ? o.points.length : 0;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function unique(list: string[]): string[] {
  const out: string[] = [];
  list.forEach((item) => {
    if (item && out.indexOf(item) === -1) out.push(item);
  });
  return out;
}

function mostCommon(list: string[]): string {
  const counts = new Map<string, number>();
  list.forEach((item) => {
    if (!item) return;
    counts.set(item, (counts.get(item) || 0) + 1);
  });
  let best = '';
  let bestCount = 0;
  counts.forEach((count, item) => {
    if (count > bestCount) {
      best = item;
      bestCount = count;
    }
  });
  return best;
}

function metaValue(file: ImportSetFile, byKey: string, byLabel: RegExp): string {
  const candidates = file.metaCandidates || [];
  const exact = candidates.find((c) => byKey && c.targetKey === byKey && clean(c.value));
  if (exact) return clean(exact.value);
  const named = candidates.find((c) => byLabel.test(clean(c.label)) && clean(c.value));
  return named ? clean(named.value) : '';
}

/** `L1`/`L2`/`L3`/`Line`/`Live` mean the one Line conductor a test measures. */
export function conductorFromValue(value: string): Conductor | null {
  const text = clean(value).toUpperCase();
  if (!text) return null;
  if (/^PE$/.test(text) || /PROTECTIVE\s*EARTH/.test(text)) return 'PE';
  if (/^N(EUTRAL)?$/.test(text) || /\bNEUTRAL\b/.test(text)) return 'N';
  if (/^L(INE|IVE)?[123]?$/.test(text) || /\bLINE\b|\bLIVE\b/.test(text)) return 'L';
  return null;
}

function fileNameTokens(name: string): string[] {
  return String(name || '')
    .replace(/\.[^.]{1,6}$/, '')
    .split(/[^A-Za-z0-9]+/)
    .filter((token) => token.length > 0);
}

/**
 * The conductor a file name states, for documents that leave the coupling field empty.
 *
 * A file name is a weaker source than the document, and a token match is deliberate: a
 * substring test would read the "N" out of "No Load". On the owner's set the Neutral files
 * carry no coupling field at all, so the name is the answer there.
 */
export function conductorFromFileName(name: string): Conductor | null {
  for (const token of fileNameTokens(name)) {
    const conductor = conductorFromValue(token);
    if (conductor) return conductor;
  }
  return null;
}

/** The operating mode the document records, falling back to the file name's last segment. */
export function modeFromFile(file: ImportSetFile): string {
  const recorded = metaValue(file, 'operatingMode', /operating mode|operation condition|^mode$/i);
  if (recorded) return recorded;
  const parts = String(file.name || '')
    .replace(/\.[^.]+$/, '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

interface LimitReading {
  object: ImportSetObject;
  spec: ImportSetLimitSpec | null;
  points: ImportSetPoint[];
}

function readLimit(object: ImportSetObject): LimitReading | null {
  const points = Array.isArray(object.points)
    ? object.points.filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
    : [];
  if (points.length < 2) return null;
  const text = [object.label, object.spec, object.name].filter(Boolean).join(' ');
  if (/margin/i.test(String(object.name || ''))) return null;
  const standard = /CISPR\s*(\d+)/i.exec(text);
  const klass = /Class\s*([AB])\b/i.exec(text);
  const detector: 'QP' | 'AVG' | null = /AVG|average/i.test(text) ? 'AVG' : /QP|quasi/i.test(text) ? 'QP' : null;
  const spec = standard && detector
    ? { standard: 'CISPR ' + standard[1], klass: (klass ? klass[1] : 'B').toUpperCase(), detector }
    : null;
  return { object, spec, points: points.slice().sort((a, b) => a.x - b.x) };
}

function pickLimit(limits: LimitReading[], role: 'qp' | 'avg'): LimitReading | null {
  const pattern = role === 'qp' ? /QP|quasi/i : /AVG|average/i;
  return limits.find((limit) => pattern.test([limit.object.label, limit.object.spec].filter(Boolean).join(' '))) || null;
}

function pickSweep(file: ImportSetFile, view: DetectorLane): ImportSetObject | null {
  const traces = (file.objects || []).filter((o) => o.type === 'trace' && objectCount(o) > 1);
  if (traces.length === 0) return null;
  const labels = LANE_LABEL.find((lane) => lane.view === view)!.label;
  const hits = traces.filter((o) => {
    const label = clean(o.label);
    if (label) return labels.test(label);
    return LANE_NAME[view].test(String(o.name || ''));
  });
  if (hits.length === 0) return null;
  // Calibrated before raw, and the fuller sweep before a short one: a detail scan that was
  // never run leaves a calibrated name with no data, which the point count already rules out.
  const score = (o: ImportSetObject) =>
    (/^cal_/i.test(o.name) ? 4 : 0)
    + (/quickscan/i.test(o.name) ? 1 : 0)
    + (objectCount(o) >= 1000 ? 1 : 0);
  hits.sort((a, b) => score(b) - score(a) || objectCount(b) - objectCount(a));
  return hits[0];
}

function pointsMatch(a: ImportSetPoint[], b: ImportSetPoint[], toleranceDb: number, toleranceMhz = 0.001): boolean {
  if (!a.length || !b.length || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i].x - b[i].x) > toleranceMhz) return false;
    if (Math.abs(a[i].y - b[i].y) > toleranceDb) return false;
  }
  return true;
}

interface FileReading {
  file: ImportSetFile;
  mode: string;
  conductor: Conductor | null;
  date: string | null;
  lanes: ImportSetLanePlan[];
  rangeMin: number;
  rangeMax: number;
}

/**
 * Read one file into the lane plans its objects describe.
 *
 * Each lane is a detector sweep plus the standard line that judges it. A Peak pre-scan has
 * no limit of its own, so it is judged by the QP staircase exactly as the single-file import
 * judges it; an Average sweep by the Average staircase.
 */
function readFile(file: ImportSetFile, options: ImportSetOptions, warnings: string[], errors: string[]): FileReading | null {
  if (file.error) {
    errors.push(file.name + ' could not be read: ' + file.error);
    return null;
  }
  if (file.category !== 'conducted') {
    errors.push(file.name + ' is a ' + (file.category || 'radiated') + ' test — a set import files conducted mains-port tests only.');
    return null;
  }
  const mode = modeFromFile(file);
  if (!mode) {
    errors.push(file.name + ' does not name an operating mode.');
    return null;
  }
  const coupling = metaValue(file, '', /coupling|conductor|polarity/i);
  const fromDocument = conductorFromValue(coupling);
  const fromName = conductorFromFileName(file.name);
  const conductor = fromDocument || fromName;
  if (!conductor) {
    errors.push(file.name + ' does not name a mains conductor (Line, Neutral or PE) — name it in the file, or in the file name as L1/N/PE.');
    return null;
  }
  if (fromDocument && fromName && fromDocument !== fromName) {
    warnings.push(file.name + ' names ' + CONDUCTOR_LABELS[fromDocument] + ' in its coupling field and '
      + CONDUCTOR_LABELS[fromName] + ' in its file name — using ' + CONDUCTOR_LABELS[fromDocument] + '.');
  }

  const limits = (file.objects || [])
    .filter((o) => o.type === 'limit')
    .map(readLimit)
    .filter((limit): limit is LimitReading => !!limit);
  const toleranceDb = Number.isFinite(options.toleranceDb) ? Number(options.toleranceDb) : 0.01;

  const lanes: ImportSetLanePlan[] = [];
  let rangeMin = Infinity;
  let rangeMax = -Infinity;
  (['pk', 'avg', 'qp'] as DetectorLane[]).forEach((view) => {
    const sweep = pickSweep(file, view);
    if (!sweep) return;
    const role: 'qp' | 'avg' = view === 'avg' ? 'avg' : 'qp';
    const limit = pickLimit(limits, role);
    if (!limit) {
      errors.push(file.name + ' has a ' + LANE_LABELS[view] + ' sweep but no ' + (role === 'qp' ? 'QP' : 'Average')
        + ' limit line to judge it against.');
      return;
    }
    if (!limit.spec) {
      errors.push(file.name + ' has a limit line (' + (limit.object.label || limit.object.name)
        + ') that does not name a CISPR standard and class.');
      return;
    }
    let limitKey = '';
    if (options.limitKey) {
      limitKey = options.limitKey(limit.spec) || '';
      if (!limitKey) {
        errors.push(file.name + ' names ' + limit.spec.standard + ' Class ' + limit.spec.klass + ' '
          + limit.spec.detector + ', which has no standard limit table.');
        return;
      }
    }
    let limitMatched = true;
    if (options.limitPoints) {
      const table = options.limitPoints(limit.spec);
      if (!table) {
        errors.push(file.name + ' names ' + limit.spec.standard + ' Class ' + limit.spec.klass + ' '
          + limit.spec.detector + ', which has no standard limit table to file it against.');
        return;
      }
      limitMatched = pointsMatch(limit.points, table, toleranceDb);
      if (!limitMatched) {
        errors.push(file.name + ' draws a ' + (limit.object.label || limit.spec.standard + ' ' + limit.spec.detector)
          + ' line that does not match the ' + limit.spec.standard + ' Class ' + limit.spec.klass + ' table.');
        return;
      }
    }
    const points = Array.isArray(sweep.points) ? sweep.points : [];
    points.forEach((point) => {
      if (!point || !Number.isFinite(point.x) || point.x <= 0) return;
      if (point.x < rangeMin) rangeMin = point.x;
      if (point.x > rangeMax) rangeMax = point.x;
    });
    lanes.push({
      view,
      traceName: sweep.name,
      traceLabel: clean(sweep.label) || sweep.name,
      limitRole: role,
      limitKey,
      limitLabel: clean(limit.object.label) || limit.object.name,
      limitObject: limit.object.name,
      limitStandard: limit.spec.standard,
      limitClass: limit.spec.klass,
      limitPoints: limit.points,
      limitMatched,
    });
  });

  if (lanes.length === 0) {
    errors.push(file.name + ' holds no Peak, Average or QP detector sweep to import.');
    return null;
  }

  const rawDate = clean(file.profileDate);
  let date: string | null = rawDate || null;
  if (rawDate) {
    const time = Date.parse(rawDate);
    if (!Number.isFinite(time)) {
      warnings.push(file.name + ' stores a test date that cannot be read (' + rawDate + ') — its run is dated at import time.');
      date = null;
    }
  } else {
    warnings.push(file.name + ' stores no test date — its run is dated at import time.');
  }

  return {
    file,
    mode,
    conductor,
    date,
    lanes,
    rangeMin: Number.isFinite(rangeMin) ? rangeMin : 0.15,
    rangeMax: Number.isFinite(rangeMax) ? rangeMax : 30,
  };
}

/** The standard label a test carries, from the standards its limit lines name. */
function standardLabel(lanes: ImportSetLanePlan[]): string {
  const qp = mostCommon(lanes.filter((lane) => lane.limitRole === 'qp').map((lane) => lane.limitStandard));
  const avg = mostCommon(lanes.filter((lane) => lane.limitRole === 'avg').map((lane) => lane.limitStandard));
  const klass = mostCommon(lanes.map((lane) => lane.limitClass)) || 'B';
  if (qp && avg && qp !== avg) {
    return qp + '/' + avg.replace(/^CISPR\s*/, '') + ' Class ' + klass + ' (CE)';
  }
  const one = qp || avg;
  return one ? one + ' Class ' + klass + ' (CE)' : 'Conducted emissions';
}

function laneOrder(lanes: DetectorLane[]): DetectorLane[] {
  const order = lanes.indexOf('qp') !== -1 ? LANE_ORDER : ['pk', 'avg', 'qp'] as DetectorLane[];
  return order.filter((view) => lanes.indexOf(view) !== -1);
}

/**
 * Read a queue of files as one EUT's conducted test set.
 *
 * The result is a proposal: nothing is created here. `errors` block the import (the caller
 * shows them), `warnings` are conditions the files themselves record — a missing date, a
 * coupling field that disagrees with the file name — that the import can carry on through.
 *
 * With `options.eut` the proposal is filed under an EUT the project already holds; without
 * it, under one built from the files' own identity.
 */
export function planImportSet(files: ImportSetFile[], options: ImportSetOptions = {}): ImportSetPlan {
  const warnings: string[] = [];
  const errors: string[] = [];
  const plan: ImportSetPlan = {
    eut: { id: null, name: '', model: '', serial: '', customer: '', contact: '' },
    modes: [],
    tests: [],
    fileCount: files.length,
    runCount: 0,
    viewCount: 0,
    warnings,
    errors,
  };
  if (files.length === 0) {
    errors.push('No files are queued.');
    return plan;
  }

  // The EUT is the one thing the files share. Everything else can differ file to file (mode,
  // conductor, date); a second Equipment ID means these are not one set, and filing them
  // under one name would invent a relationship the documents do not record.
  //
  // A target EUT changes what that identity is for. The destination is the project's own
  // record, so the files' Equipment ID only cross-checks it: two names are a warning to read,
  // not a reason to refuse a set the user has already decided where to put, and a queue with
  // no Equipment ID at all can still be filed under the EUT it belongs to.
  const target = options.eut || null;
  if (target) {
    plan.eut.id = target.id;
    plan.eut.name = (target.name || '').trim();
    plan.eut.model = (target.model || '').trim();
    plan.eut.serial = (target.serial || '').trim();
    plan.eut.customer = (target.customer || '').trim();
    plan.eut.contact = (target.contact || '').trim();
    if (!plan.eut.name) errors.push('The chosen EUT has no name — name it in the Tests card first.');
  }
  const names = unique(files.map((file) => metaValue(file, 'equipmentId', /equipment\s*id|^eut$|equipment/i)));
  if (plan.eut.id) {
    if (names.length > 1) {
      warnings.push('The files name different EUTs (' + names.join(', ') + ') — filing them under '
        + plan.eut.name + '.');
    } else if (names.length === 1 && names[0].toLowerCase() !== plan.eut.name.toLowerCase()) {
      warnings.push('The files record ' + names[0] + ' as the EUT — filing them under '
        + plan.eut.name + ' as chosen.');
    }
  } else if (names.length === 0) {
    errors.push('The files do not record an Equipment ID / EUT — name the EUT before importing the set, '
      + 'or file it under an EUT the project already holds.');
  } else if (names.length > 1) {
    errors.push('The files name different EUTs (' + names.join(', ') + ') — a set import is one EUT at several modes.');
  } else {
    plan.eut.name = names[0];
    plan.eut.model = names[0];
  }
  // An existing EUT keeps the identity the project holds: the files do not get to rewrite its
  // serial or customer just by being filed under it.
  if (!plan.eut.id) {
    const serials = unique(files.map((file) => metaValue(file, 'serialNumber', /serial/i)));
    const customers = unique(files.map((file) => metaValue(file, 'client', /client|customer/i)));
    const contacts = unique(files.map((file) => metaValue(file, '', /contact/i)));
    plan.eut.serial = serials[0] || '';
    plan.eut.customer = customers[0] || '';
    plan.eut.contact = contacts[0] || '';
    if (serials.length > 1) warnings.push('The files record different serial numbers (' + serials.join(', ') + ') — using ' + serials[0] + '.');
    if (customers.length > 1) warnings.push('The files name different clients (' + customers.join(', ') + ') — using ' + customers[0] + '.');
  }

  const readings: FileReading[] = [];
  files.forEach((file) => {
    const reading = readFile(file, options, warnings, errors);
    if (reading) readings.push(reading);
  });

  // A test is one operating mode on one conductor: the project records the mode on the test,
  // so the three load conditions of one conductor are three tests, not three runs.
  interface Group {
    mode: string;
    conductor: Conductor;
    runs: FileReading[];
  }
  const groups = new Map<string, Group>();
  readings.forEach((reading) => {
    const key = reading.mode.toLowerCase() + '\u0000' + reading.conductor;
    const group = groups.get(key);
    if (group) group.runs.push(reading);
    else groups.set(key, { mode: reading.mode, conductor: reading.conductor as Conductor, runs: [reading] });
  });

  const modes: string[] = [];
  groups.forEach((group) => {
    if (!modes.some((mode) => mode.toLowerCase() === group.mode.toLowerCase())) modes.push(group.mode);
  });
  plan.modes = modes;

  groups.forEach((group) => {
    const laneSet: DetectorLane[] = [];
    group.runs.forEach((run) => run.lanes.forEach((lane) => {
      if (laneSet.indexOf(lane.view) === -1) laneSet.push(lane.view);
    }));
    const lanes = laneOrder(laneSet);
    const standard = standardLabel(group.runs.flatMap((run) => run.lanes));
    const limitKeys: Partial<Record<DetectorLane, string>> = {};
    lanes.forEach((view) => {
      const lane = group.runs.flatMap((run) => run.lanes).find((item) => item.view === view);
      if (lane && lane.limitKey) limitKeys[view] = lane.limitKey;
    });
    const rangeMin = Math.min(...group.runs.map((run) => run.rangeMin));
    const rangeMax = Math.max(...group.runs.map((run) => run.rangeMax));
    const runs = group.runs
      .slice()
      .sort((a, b) => {
        const ta = a.date ? Date.parse(a.date) : Infinity;
        const tb = b.date ? Date.parse(b.date) : Infinity;
        if (ta !== tb) return ta - tb;
        return a.file.name.localeCompare(b.file.name, undefined, { numeric: true, sensitivity: 'base' });
      })
      .map((run) => ({
        file: run.file.name,
        fileId: run.file.id || '',
        date: run.date,
        lanes: lanes
          .map((view) => run.lanes.find((lane) => lane.view === view))
          .filter((lane): lane is ImportSetLanePlan => !!lane),
      }));
    if (runs.length > 1) {
      const same = new Set<string>();
      runs.forEach((run) => {
        if (!run.date) return;
        if (same.has(run.date)) {
          warnings.push('Two files for ' + group.mode + ' · ' + CONDUCTOR_LABELS[group.conductor]
            + ' share the same test date — they become two runs of that test.');
        }
        same.add(run.date);
      });
    }
    plan.tests.push({
      mode: group.mode,
      conductor: group.conductor,
      name: standard + ' · ' + CONDUCTOR_LABELS[group.conductor],
      standard,
      lanes,
      limitKeys,
      runs,
      rangeMin,
      rangeMax,
      detector: lanes.map((view) => LANE_LABELS[view]).join(' + '),
    });
  });

  plan.runCount = plan.tests.reduce((sum, test) => sum + test.runs.length, 0);
  plan.viewCount = plan.tests.reduce(
    (sum, test) => sum + test.runs.reduce((inner, run) => inner + run.lanes.length, 0),
    0,
  );
  return plan;
}

/** Whether a plan can be committed. */
export function importSetIsReady(plan: ImportSetPlan | null): plan is ImportSetPlan {
  return !!plan && plan.errors.length === 0 && plan.tests.length > 0 && plan.runCount > 0;
}

/** TestPolarity values a plan's lanes need, in lane order. */
export function importSetPolarities(test: ImportSetTestPlan): string[] {
  return test.lanes.map((view) => view.toUpperCase());
}
