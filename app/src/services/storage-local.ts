// Chunked, atomic localStorage persistence for large projects.
//
// The browser's ~5-10MB per-origin localStorage quota is easy to blow with
// full-resolution trace data, so writes are gzip+base64 compressed and split into
// chunks. Writes are atomic from a reader's view: chunks go to a versioned key set
// and only become live when the small `:meta` pointer flips to the new version. A
// mid-write failure (e.g. QuotaExceededError) rolls back the partial new version
// and leaves the previous version — and `:meta` — untouched.
//
// The concrete localStorage global is injected as a `KeyValueStore` so this is
// unit-testable in Node (no DOM), and so tests can force quota errors.

import { gzipCompressToBase64, gzipDecompressFromBase64 } from './compression';

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface ChunkMeta {
  count: number;
  size: number;
  version: number;
  compressed: boolean;
}

/** Default chunk size (~500KB per chunk). Overridable per call for testing. */
export const LOCAL_STORAGE_CHUNK_SIZE = 500000;

function requireLocalStorage(): KeyValueStore {
  const ls = (globalThis as { localStorage?: KeyValueStore }).localStorage;
  if (!ls) throw new Error('localStorage is not available in this environment');
  return ls;
}

/**
 * Write `storeStr` under `prefix` atomically. Chunks are written to a new version's
 * keys first; only then is `:meta` flipped and the old version's chunks removed.
 * Throws (after rolling back partial chunks) if the store rejects a write.
 */
export function writeChunksAtomic(
  prefix: string,
  storeStr: string,
  flags: { compressed: boolean },
  store: KeyValueStore = requireLocalStorage(),
  chunkSize: number = LOCAL_STORAGE_CHUNK_SIZE,
): void {
  const oldMetaRaw = store.getItem(prefix + ':meta');
  const oldMeta: ChunkMeta | null = oldMetaRaw ? JSON.parse(oldMetaRaw) : null;
  const oldVersion = oldMeta && typeof oldMeta.version === 'number' ? oldMeta.version : 0;
  const newVersion = oldVersion + 1;

  const len = storeStr.length;
  const chunkCount = Math.ceil(len / chunkSize) || 1;
  const writtenKeys: string[] = [];
  try {
    for (let i = 0; i < chunkCount; i++) {
      const chunk = storeStr.substring(i * chunkSize, (i + 1) * chunkSize);
      const key = `${prefix}:v${newVersion}:${i}`;
      store.setItem(key, chunk);
      writtenKeys.push(key);
    }
  } catch (e) {
    // Roll back the partial new version; the old version (if any) stays live/readable.
    writtenKeys.forEach((k) => {
      try {
        store.removeItem(k);
      } catch {
        /* best effort */
      }
    });
    throw e;
  }

  // The only step that makes the new data live. Small key -> unlikely to hit quota;
  // if it does, the new chunks are merely orphaned and the old version stays live.
  const meta: ChunkMeta = { count: chunkCount, size: len, version: newVersion, compressed: !!flags.compressed };
  store.setItem(prefix + ':meta', JSON.stringify(meta));

  // New version is live; clean up the old one (also removes orphaned trailing chunks
  // when a project shrinks).
  if (oldMeta) {
    for (let i = 0; i < oldMeta.count; i++) {
      const oldKey = oldVersion > 0 ? `${prefix}:v${oldVersion}:${i}` : `${prefix}:${i}`;
      store.removeItem(oldKey);
    }
  }
}

/** gzip+base64 compress then chunk-write. */
export async function chunkedWrite(
  prefix: string,
  dataStr: string,
  store: KeyValueStore = requireLocalStorage(),
  chunkSize: number = LOCAL_STORAGE_CHUNK_SIZE,
): Promise<void> {
  const storeStr = await gzipCompressToBase64(dataStr);
  writeChunksAtomic(prefix, storeStr, { compressed: true }, store, chunkSize);
}

/**
 * Synchronous, uncompressed variant for the beforeunload/visibilitychange safety
 * net, which can't await the async CompressionStream round-trip. Larger footprint,
 * same atomicity.
 */
export function chunkedWriteRaw(
  prefix: string,
  dataStr: string,
  store: KeyValueStore = requireLocalStorage(),
  chunkSize: number = LOCAL_STORAGE_CHUNK_SIZE,
): void {
  writeChunksAtomic(prefix, dataStr, { compressed: false }, store, chunkSize);
}

export type ChunkedReadResult =
  | { status: 'ok'; value: string }
  | { status: 'missing' }
  | { status: 'corrupt' };

/**
 * Read and reassemble a chunked value, keeping "never saved" (no `:meta`) apart
 * from "saved but unreadable" (bad meta, missing chunk, wrong length, or failed
 * decompression). Never throws on corrupt data so callers can tell the user which
 * of the two happened.
 */
export async function readChunkedState(
  prefix: string,
  store: KeyValueStore = requireLocalStorage(),
): Promise<ChunkedReadResult> {
  const metaRaw = store.getItem(prefix + ':meta');
  if (!metaRaw) return { status: 'missing' };
  let meta: ChunkMeta;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    return { status: 'corrupt' };
  }
  if (!meta || typeof meta !== 'object' || !Number.isInteger(meta.count) || meta.count < 0) {
    return { status: 'corrupt' };
  }
  const version = typeof meta.version === 'number' ? meta.version : 0;
  let result = '';
  for (let i = 0; i < meta.count; i++) {
    const key = version > 0 ? `${prefix}:v${version}:${i}` : `${prefix}:${i}`;
    const chunk = store.getItem(key);
    if (chunk === null) return { status: 'corrupt' }; // missing chunk
    result += chunk;
  }
  if (typeof meta.size === 'number' && result.length !== meta.size) return { status: 'corrupt' }; // integrity
  if (!meta.compressed) return { status: 'ok', value: result };
  try {
    return { status: 'ok', value: await gzipDecompressFromBase64(result) };
  } catch {
    return { status: 'corrupt' };
  }
}

/**
 * Read and reassemble a chunked value, or null if absent/corrupted (missing chunk
 * or a reconstructed length that disagrees with the recorded size). Decompresses
 * when the write went through gzip; returns the raw string for legacy/raw writes.
 */
export async function chunkedRead(
  prefix: string,
  store: KeyValueStore = requireLocalStorage(),
): Promise<string | null> {
  const res = await readChunkedState(prefix, store);
  return res.status === 'ok' ? res.value : null;
}

/** Delete a chunked value and its meta pointer. */
export function chunkedDelete(prefix: string, store: KeyValueStore = requireLocalStorage()): void {
  const metaRaw = store.getItem(prefix + ':meta');
  if (!metaRaw) return;
  let meta: ChunkMeta;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    store.removeItem(prefix + ':meta');
    return;
  }
  const version = typeof meta.version === 'number' ? meta.version : 0;
  for (let i = 0; i < meta.count; i++) {
    const key = version > 0 ? `${prefix}:v${version}:${i}` : `${prefix}:${i}`;
    store.removeItem(key);
  }
  store.removeItem(prefix + ':meta');
}

const PROJECTS_STORAGE_KEY = 'labviewer:myProjects';

export interface ProjectManifestEntry {
  id: string;
  name: string;
  updatedAt?: string;
  [key: string]: unknown;
}

/** Read the list of known local project IDs + metadata (empty on parse failure). */
export function readLocalProjectManifest(store: KeyValueStore = requireLocalStorage()): ProjectManifestEntry[] {
  try {
    return JSON.parse(store.getItem(PROJECTS_STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

/** Persist the local project manifest (capped at 50 entries). */
export function writeLocalProjectManifest(
  manifest: ProjectManifestEntry[],
  store: KeyValueStore = requireLocalStorage(),
): void {
  store.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(manifest.slice(0, 50)));
}

const RECENT_PROJECTS_KEY = 'labviewer:recentProjects';
const MAX_RECENT_PROJECTS = 15;

export interface RecentProjectEntry {
  id: string;
  name: string;
  updatedAt?: string;
  folderId?: string | null;
  [key: string]: unknown;
}

/** Read the MRU list of recently-opened cloud projects (empty on parse failure). */
export function readRecentProjects(store: KeyValueStore = requireLocalStorage()): RecentProjectEntry[] {
  try {
    return JSON.parse(store.getItem(RECENT_PROJECTS_KEY) || '[]');
  } catch {
    return [];
  }
}

/** Push a project to the front of the MRU list, deduping by id, capped at MAX_RECENT_PROJECTS. */
export function pushRecentProject(entry: RecentProjectEntry, store: KeyValueStore = requireLocalStorage()): void {
  const list = readRecentProjects(store).filter((p) => p.id !== entry.id);
  list.unshift(entry);
  store.setItem(RECENT_PROJECTS_KEY, JSON.stringify(list.slice(0, MAX_RECENT_PROJECTS)));
}

const LAST_OPENED_PROJECT_KEY = 'labviewer:lastOpenedProject';

export interface LastOpenedProject {
  store: 'local' | 'cloud';
  id: string;
  name?: string;
  folderId?: string | null;
}

/** The project this browser had open last (local slot or cloud row), or null if unknown. */
export function readLastOpenedProject(kv: KeyValueStore = requireLocalStorage()): LastOpenedProject | null {
  let raw: unknown;
  try {
    raw = JSON.parse(kv.getItem(LAST_OPENED_PROJECT_KEY) || 'null');
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if ((obj.store !== 'local' && obj.store !== 'cloud') || typeof obj.id !== 'string' || !obj.id) {
    return null;
  }
  const entry: LastOpenedProject = { store: obj.store, id: obj.id };
  if (typeof obj.name === 'string') entry.name = obj.name;
  if (typeof obj.folderId === 'string' || obj.folderId === null) entry.folderId = obj.folderId;
  return entry;
}

/** Remember which project is open so a reload or a fresh session can reopen it. */
export function writeLastOpenedProject(entry: LastOpenedProject, kv: KeyValueStore = requireLocalStorage()): void {
  if (!entry || (entry.store !== 'local' && entry.store !== 'cloud') || !entry.id) return;
  kv.setItem(
    LAST_OPENED_PROJECT_KEY,
    JSON.stringify({
      store: entry.store,
      id: entry.id,
      name: entry.name || '',
      folderId: entry.folderId === undefined ? null : entry.folderId,
    }),
  );
}

/** Forget the remembered project (a new/imported unsaved project, or the project was deleted). */
export function clearLastOpenedProject(kv: KeyValueStore = requireLocalStorage()): void {
  kv.removeItem(LAST_OPENED_PROJECT_KEY);
}

const PROJECT_VIEW_STATE_PREFIX = 'labviewer:viewState';

export type ProjectStoreKind = 'local' | 'cloud';
export type ProjectViewMode = 'graph' | 'coverage' | 'compare';

export interface SavedComparisonPick {
  testId: string;
  view: string;
}

export interface SavedComparisonView {
  key: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface SavedGraphAxis {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface SavedCoverageFilter {
  scope: string;
  eut: string;
  standard: string;
  status: string;
  q: string;
}

export interface SavedSelectedCell {
  testId: string;
  view: string;
  colKey?: string;
}

/**
 * The per-project viewing state a browser remembers: which workspace is on screen (the graph,
 * Coverage or Compare), the comparison picks/frame/layers, the Coverage filters, and the
 * active graph tab. It is kept separate from the saved project blob so looking at a comparison
 * is not an edit to the project and survives a reload without pressing Save.
 */
export interface ProjectViewState {
  version: 1;
  mode: ProjectViewMode;
  currentGraphId: string | null;
  comparePicks: SavedComparisonPick[];
  compareMode: boolean;
  compareView: SavedComparisonView | null;
  compareLayers: { windows: boolean; points: boolean };
  autoPeakMarkers: boolean;
  coverageFilter: SavedCoverageFilter;
  collapsedEuts: Record<string, boolean>;
  collapsedModes: Record<string, boolean>;
  selectedCell: SavedSelectedCell | null;
  selectedEutId: string | null;
  selectedModeId: string | null;
  graphAxis: SavedGraphAxis | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function boolMap(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!isRecord(value)) return out;
  Object.keys(value).forEach((key) => {
    if (value[key] === true) out[key] = true;
  });
  return out;
}

function finiteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function rectValue(value: unknown): SavedComparisonView | SavedGraphAxis | null {
  if (!isRecord(value)) return null;
  const xMin = finiteNumber(value.xMin);
  const xMax = finiteNumber(value.xMax);
  const yMin = finiteNumber(value.yMin);
  const yMax = finiteNumber(value.yMax);
  if (xMin === null || xMax === null || yMin === null || yMax === null) return null;
  if (!(xMin > 0) || !(xMax > xMin) || !(yMax > yMin)) return null;
  if (typeof value.key === 'string') {
    return { key: value.key, xMin, xMax, yMin, yMax };
  }
  return { xMin, xMax, yMin, yMax };
}

function normalizeViewState(raw: unknown): ProjectViewState | null {
  if (!isRecord(raw)) return null;

  const mode: ProjectViewMode =
    raw.mode === 'compare' || raw.mode === 'coverage' || raw.mode === 'graph'
      ? raw.mode
      : 'graph';

  const comparePicks: SavedComparisonPick[] = [];
  if (Array.isArray(raw.comparePicks)) {
    raw.comparePicks.forEach((entry) => {
      if (!isRecord(entry)) return;
      const testId = stringValue(entry.testId);
      const view = stringValue(entry.view);
      if (testId && view) comparePicks.push({ testId, view });
    });
  }

  const rawLayers = isRecord(raw.compareLayers) ? raw.compareLayers : {};
  const rawFilter = isRecord(raw.coverageFilter) ? raw.coverageFilter : {};
  const rawCell = isRecord(raw.selectedCell) ? raw.selectedCell : null;
  const cellTestId = rawCell ? stringValue(rawCell.testId) : '';
  const cellView = rawCell ? stringValue(rawCell.view) : '';
  const cellColKey = rawCell && typeof rawCell.colKey === 'string' ? rawCell.colKey : undefined;
  const selectedCell: SavedSelectedCell | null =
    cellTestId && cellView
      ? (cellColKey ? { testId: cellTestId, view: cellView, colKey: cellColKey } : { testId: cellTestId, view: cellView })
      : null;

  const rawCompare = rectValue(raw.compareView);
  const compareView: SavedComparisonView | null =
    rawCompare && 'key' in rawCompare ? rawCompare : null;
  const rawAxis = rectValue(raw.graphAxis);
  const graphAxis: SavedGraphAxis | null =
    rawAxis && !('key' in rawAxis) ? rawAxis : null;

  return {
    version: 1,
    mode,
    currentGraphId: typeof raw.currentGraphId === 'string' && raw.currentGraphId ? raw.currentGraphId : null,
    comparePicks,
    compareMode: raw.compareMode === true,
    compareView,
    compareLayers: {
      windows: rawLayers.windows !== false,
      points: rawLayers.points !== false,
    },
    autoPeakMarkers: raw.autoPeakMarkers === true,
    coverageFilter: {
      scope: stringValue(rawFilter.scope),
      eut: stringValue(rawFilter.eut),
      standard: stringValue(rawFilter.standard),
      status: stringValue(rawFilter.status),
      q: stringValue(rawFilter.q),
    },
    collapsedEuts: boolMap(raw.collapsedEuts),
    collapsedModes: boolMap(raw.collapsedModes),
    selectedCell,
    selectedEutId: typeof raw.selectedEutId === 'string' && raw.selectedEutId ? raw.selectedEutId : null,
    selectedModeId: typeof raw.selectedModeId === 'string' && raw.selectedModeId ? raw.selectedModeId : null,
    graphAxis,
  };
}

function viewStateStorageKey(store: ProjectStoreKind, id: string): string {
  return `${PROJECT_VIEW_STATE_PREFIX}:${store}:${id}`;
}

/** Read the viewed state remembered for a local slot or cloud row, or null when none/corrupt. */
export function readProjectViewState(
  store: ProjectStoreKind,
  id: string,
  kv: KeyValueStore = requireLocalStorage(),
): ProjectViewState | null {
  if ((store !== 'local' && store !== 'cloud') || !id) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(kv.getItem(viewStateStorageKey(store, id)) || 'null');
  } catch {
    return null;
  }
  return normalizeViewState(raw);
}

/** Remember how this project is being viewed (separate from saving the project itself). */
export function writeProjectViewState(
  store: ProjectStoreKind,
  id: string,
  state: ProjectViewState,
  kv: KeyValueStore = requireLocalStorage(),
): void {
  if ((store !== 'local' && store !== 'cloud') || !id) return;
  const normalized = normalizeViewState(state);
  if (!normalized) return;
  kv.setItem(viewStateStorageKey(store, id), JSON.stringify(normalized));
}

/** Forget a project's viewed state (its slot or cloud row was deleted). */
export function clearProjectViewState(
  store: ProjectStoreKind,
  id: string,
  kv: KeyValueStore = requireLocalStorage(),
): void {
  if ((store !== 'local' && store !== 'cloud') || !id) return;
  kv.removeItem(viewStateStorageKey(store, id));
}

const LOCAL_FOLDERS_KEY = 'labviewer:localFolders';

export interface LocalFolderEntry {
  id: string;
  name: string;
  parentId: string | null;
  [key: string]: unknown;
}

/** Read the local (non-cloud) folder list (empty on parse failure). */
export function readLocalFolders(store: KeyValueStore = requireLocalStorage()): LocalFolderEntry[] {
  try {
    return JSON.parse(store.getItem(LOCAL_FOLDERS_KEY) || '[]');
  } catch {
    return [];
  }
}

export function writeLocalFolders(folders: LocalFolderEntry[], store: KeyValueStore = requireLocalStorage()): void {
  store.setItem(LOCAL_FOLDERS_KEY, JSON.stringify(folders));
}

/** Local folders keyed by id. */
export function localFoldersMap(store: KeyValueStore = requireLocalStorage()): Record<string, LocalFolderEntry> {
  const map: Record<string, LocalFolderEntry> = {};
  readLocalFolders(store).forEach((f) => {
    map[f.id] = f;
  });
  return map;
}
