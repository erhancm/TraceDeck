// IndexedDB-backed storage for project blobs (full serialized project snapshots) —
// the actual quota-risk data path. localStorage's per-origin quota (~5-10MB, shared
// across every key) is easy to blow with full-resolution trace data, and the old
// chunked-write scheme in storage-local.ts briefly holds both the old and new
// version of a project at once, which can trip the quota even when the final size
// would fit. IndexedDB's origin quota is orders of magnitude larger (hundreds of MB
// to GB), and a single put() is atomic by construction, so none of the old
// chunk/version/flip/rollback machinery is needed here.
//
// storage-local.ts's chunked localStorage functions are kept as-is and used here as
// a read/write legacy path: a project saved before this migration is read once from
// localStorage, returned immediately, and opportunistically migrated into IndexedDB
// in the background (including reclaiming its old localStorage chunks) — no
// big-bang migration step required.

import { gzipCompressToBytes, gunzipToString } from './compression';
import { readChunkedState, chunkedDelete, type KeyValueStore } from './storage-local';

export interface BlobStore {
  get(key: string): Promise<ArrayBuffer | null>;
  put(key: string, value: ArrayBuffer): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys?(): Promise<string[]>;
}

const DB_NAME = 'labviewer-blobstore';
const STORE_NAME = 'blobs';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => {
      const db = req.result;
      // A version bump from another tab shouldn't leave this connection stuck blocking it.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

// Lazy + not cached-on-failure: `indexedDB` doesn't exist under the Vitest/Node test
// environment, so this must only run when a real BlobStore method is actually
// invoked (never at module import time), and a rejected open shouldn't wedge every
// future call — let the next one retry.
function getDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = openDb().catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

function runTx<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const result = run(tx.objectStore(STORE_NAME));
    // Resolve on the transaction's completion, not the request's success — a
    // request can succeed but its transaction can still fail to commit.
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Real IndexedDB-backed BlobStore. */
export class IdbBlobStore implements BlobStore {
  async get(key: string): Promise<ArrayBuffer | null> {
    const db = await getDb();
    let value: ArrayBuffer | null = null;
    await runTx(db, 'readonly', (store) => {
      const req = store.get(key);
      req.onsuccess = () => {
        value = (req.result as ArrayBuffer | undefined) ?? null;
      };
    });
    return value;
  }

  put(key: string, value: ArrayBuffer): Promise<void> {
    return getDb().then((db) => runTx(db, 'readwrite', (store) => void store.put(value, key)));
  }

  delete(key: string): Promise<void> {
    return getDb().then((db) => runTx(db, 'readwrite', (store) => void store.delete(key)));
  }

  async listKeys(): Promise<string[]> {
    const db = await getDb();
    let keys: string[] = [];
    await runTx(db, 'readonly', (store) => {
      const req = store.getAllKeys();
      req.onsuccess = () => {
        keys = req.result.map(String);
      };
    });
    return keys;
  }
}

let defaultStore: BlobStore | null = null;
function defaultBlobStore(): BlobStore {
  if (!defaultStore) defaultStore = new IdbBlobStore();
  return defaultStore;
}

// Serializes writes/deletes per prefix so an in-flight opportunistic migration
// write (readProjectBlob's legacy fallback, which can take a while to compress a
// large snapshot) can't be raced and silently clobbered by a concurrent explicit
// save or delete for the same project.
const queues = new Map<string, Promise<unknown>>();
function enqueue<T>(prefix: string, fn: () => Promise<T>): Promise<T> {
  const settle = (queues.get(prefix) ?? Promise.resolve()).then(fn, fn);
  queues.set(
    prefix,
    settle.catch(() => {}),
  );
  return settle;
}

/**
 * Serialize async work by key, in call order: each task starts only after the previous
 * task for the same key settles (success or failure). Different keys stay independent.
 * Used for local project saves so a slow older snapshot cannot commit after a newer one.
 */
export function createKeyedSerialQueue<K = string>() {
  const tails = new Map<K, Promise<unknown>>();
  return function enqueueKeyed<T>(key: K, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    tails.set(
      key,
      run.catch(() => {}),
    );
    return run;
  };
}

/**
 * gzip-compress and write a project blob to IndexedDB, then reclaim any leftover
 * localStorage chunks for the same prefix (best-effort). This is what lets the very
 * next Save after a localStorage quota error actually free the quota that caused
 * it, not just stop hitting it again.
 */
export function writeProjectBlob(
  prefix: string,
  dataStr: string,
  store: BlobStore = defaultBlobStore(),
  legacyStore?: KeyValueStore,
  queueKey: string = prefix,
): Promise<void> {
  return enqueue(queueKey, async () => {
    const bytes = await gzipCompressToBytes(dataStr);
    await store.put(prefix, bytes);
    try {
      chunkedDelete(prefix, legacyStore);
    } catch {
      /* best-effort cleanup only */
    }
  });
}

export const PROJECT_BLOB_PREFIX = 'labviewer:proj:';

// A committed local save writes a new, uniquely named blob and only then updates the
// manifest entry that points at it. The old blob stays readable until that commit lands;
// a failed manifest write only has to delete this one staged key. Including the write time
// in the key lets a boot-time sweep reclaim crashed saves without racing a live save.
const STAGED_PROJECT_BLOB_RE = /^labviewer:proj:[^:]+:blob:(\d+):[^:]+$/;

export function legacyProjectBlobKey(slotId: string): string {
  return PROJECT_BLOB_PREFIX + slotId;
}

export function stagedProjectBlobKey(slotId: string, rev: string, now: number = Date.now()): string {
  return PROJECT_BLOB_PREFIX + slotId + ':blob:' + now + ':' + rev;
}

/** The blob key an entry points at; legacy manifest entries have no blobKey. */
export function projectEntryBlobKey(entry: { id: string; blobKey?: unknown }): string {
  const key = entry && entry.blobKey;
  if (typeof key === 'string' && key.startsWith(PROJECT_BLOB_PREFIX + entry.id + ':blob:')) {
    return key;
  }
  return legacyProjectBlobKey(entry.id);
}

export interface PruneStagedOptions {
  now?: number;
  minAgeMs?: number;
}

/**
 * Delete staged project blobs that no manifest entry references and that are older than
 * minAgeMs (default 5 minutes), so a crashed save cannot leak IndexedDB space while an
 * in-flight save in another tab is left alone. Legacy unversioned keys are not touched.
 */
export async function pruneStagedProjectBlobs(
  referencedKeys: Iterable<string>,
  store: BlobStore = defaultBlobStore(),
  options: PruneStagedOptions = {},
): Promise<string[]> {
  if (typeof store.listKeys !== 'function') return [];
  const keep = new Set(referencedKeys);
  const now = options.now === undefined ? Date.now() : options.now;
  const minAgeMs = options.minAgeMs === undefined ? 5 * 60 * 1000 : options.minAgeMs;
  const keys = await store.listKeys();
  const deleted: string[] = [];
  for (const key of keys) {
    if (keep.has(key)) continue;
    const match = STAGED_PROJECT_BLOB_RE.exec(key);
    if (!match) continue;
    const writtenAt = Number(match[1]);
    if (!Number.isFinite(writtenAt) || now - writtenAt < minAgeMs) continue;
    await store.delete(key);
    deleted.push(key);
  }
  return deleted;
}

export type ProjectBlobReadResult =
  | { status: 'ok'; value: string }
  | { status: 'missing' }
  | { status: 'corrupt' };

/**
 * Read a project blob, preferring IndexedDB, and say why a read failed: absent
 * from both stores is `missing`; an undecodable IndexedDB entry with no readable
 * legacy copy (or one whose legacy copy is also corrupt) is `corrupt`. On a legacy
 * hit the data is opportunistically migrated into IndexedDB in the background.
 */
export async function readProjectBlobState(
  prefix: string,
  store: BlobStore = defaultBlobStore(),
  legacyStore?: KeyValueStore,
): Promise<ProjectBlobReadResult> {
  let idbCorrupt = false;
  const bytes = await store.get(prefix);
  if (bytes) {
    try {
      return { status: 'ok', value: await gunzipToString(bytes) };
    } catch {
      // corrupt IndexedDB entry — fall through to the legacy localStorage copy, if any
      idbCorrupt = true;
    }
  }
  const legacy = await readChunkedState(prefix, legacyStore);
  if (legacy.status === 'ok') {
    writeProjectBlob(prefix, legacy.value, store, legacyStore).catch(() => {});
    return legacy;
  }
  if (legacy.status === 'corrupt' || idbCorrupt) return { status: 'corrupt' };
  return { status: 'missing' };
}

/**
 * Read a project blob, preferring IndexedDB. Falls back to the legacy chunked
 * localStorage format for projects saved before this migration; on a legacy hit,
 * opportunistically migrates it into IndexedDB in the background. Returns null on
 * a corrupt/undecodable IndexedDB entry (falls through to legacy) or when absent
 * from both, mirroring chunkedRead's existing null-on-corruption contract.
 */
export async function readProjectBlob(
  prefix: string,
  store: BlobStore = defaultBlobStore(),
  legacyStore?: KeyValueStore,
): Promise<string | null> {
  const res = await readProjectBlobState(prefix, store, legacyStore);
  return res.status === 'ok' ? res.value : null;
}

/** Delete a project blob from both IndexedDB and any leftover legacy localStorage chunks. */
export function deleteProjectBlob(
  prefix: string,
  store: BlobStore = defaultBlobStore(),
  legacyStore?: KeyValueStore,
): Promise<void> {
  return enqueue(prefix, async () => {
    await store.delete(prefix);
    try {
      chunkedDelete(prefix, legacyStore);
    } catch {
      /* best-effort cleanup only */
    }
  });
}
