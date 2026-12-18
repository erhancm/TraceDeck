import { describe, test, expect, beforeEach } from 'vitest';
import { chunkedWrite, chunkedRead, type KeyValueStore } from '../src/services/storage-local';
import {
  writeProjectBlob,
  readProjectBlob,
  readProjectBlobState,
  deleteProjectBlob,
  pruneStagedProjectBlobs,
  stagedProjectBlobKey,
  projectEntryBlobKey,
  createKeyedSerialQueue,
  type BlobStore,
} from '../src/services/storage-local-idb';

/** In-memory KeyValueStore standing in for the legacy chunked-localStorage format. */
class FakeStore implements KeyValueStore {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  keys() {
    return [...this.map.keys()];
  }
}

/** Polls until `check()` is true or `timeoutMs` elapses — used to wait for the
 * fire-and-forget background migration write inside readProjectBlob to land. */
async function waitFor(check: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** In-memory BlobStore standing in for IndexedDB (no fake-indexeddb dependency needed —
 * the DI seam is our own 3-method interface, not raw IDB). */
class FakeBlobStore implements BlobStore {
  map = new Map<string, ArrayBuffer>();
  async get(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  async put(k: string, v: ArrayBuffer) {
    this.map.set(k, v);
  }
  async delete(k: string) {
    this.map.delete(k);
  }
  async listKeys() {
    return [...this.map.keys()];
  }
}

describe('storage-local-idb: project blob read/write/delete', () => {
  let blobs: FakeBlobStore;
  let legacy: FakeStore;
  beforeEach(() => {
    blobs = new FakeBlobStore();
    legacy = new FakeStore();
  });

  test('write then read roundtrips through IndexedDB', async () => {
    const data = JSON.stringify({ project: { graphs: {}, name: 'x'.repeat(2000) } });
    await writeProjectBlob('proj:1', data, blobs, legacy);
    expect(await readProjectBlob('proj:1', blobs, legacy)).toBe(data);
  });

  test('delete removes from both the blob store and any legacy chunks', async () => {
    await writeProjectBlob('proj:1', 'hello', blobs, legacy);
    await chunkedWrite('proj:2', 'legacy data', legacy, 4); // separate prefix, untouched by proj:1's delete
    await deleteProjectBlob('proj:1', blobs, legacy);
    expect(await readProjectBlob('proj:1', blobs, legacy)).toBeNull();
    expect(await chunkedRead('proj:2', legacy)).toBe('legacy data'); // sanity: other prefix unaffected
  });

  test('returns null when absent from both stores', async () => {
    expect(await readProjectBlob('proj:missing', blobs, legacy)).toBeNull();
  });

  test('falls back to the legacy chunked-localStorage format and migrates it into IndexedDB', async () => {
    await chunkedWrite('proj:1', 'pre-migration snapshot', legacy, 4); // small chunk size -> many chunks
    expect(blobs.map.size).toBe(0);

    const result = await readProjectBlob('proj:1', blobs, legacy);
    expect(result).toBe('pre-migration snapshot');

    // Migration is fire-and-forget from inside readProjectBlob; wait for it to land.
    await waitFor(() => blobs.map.has('proj:1'));
    expect(legacy.keys().filter((k) => k.startsWith('proj:1'))).toEqual([]);
    expect(await readProjectBlob('proj:1', blobs, legacy)).toBe('pre-migration snapshot');
  });

  test('a plain writeProjectBlob call also reclaims leftover legacy chunks for the same prefix', async () => {
    // Simulates the exact reported bug: a project already chunked in localStorage from
    // before this migration gets an explicit Save after upgrading.
    await chunkedWrite('proj:1', 'old pre-migration data', legacy, 4);
    expect(legacy.keys().filter((k) => k.startsWith('proj:1'))).not.toEqual([]);

    await writeProjectBlob('proj:1', 'freshly saved data', blobs, legacy);

    expect(await readProjectBlob('proj:1', blobs, legacy)).toBe('freshly saved data');
    expect(legacy.keys().filter((k) => k.startsWith('proj:1'))).toEqual([]);
  });

  test('a corrupt/undecodable IndexedDB entry falls back to legacy data instead of throwing', async () => {
    await chunkedWrite('proj:1', 'legacy fallback data', legacy, 4);
    await blobs.put('proj:1', new TextEncoder().encode('not valid gzip bytes').buffer);

    await expect(readProjectBlob('proj:1', blobs, legacy)).resolves.toBe('legacy fallback data');
  });

  test('a corrupt IndexedDB entry with no legacy copy resolves to null, not a rejection', async () => {
    await blobs.put('proj:1', new TextEncoder().encode('not valid gzip bytes').buffer);
    await expect(readProjectBlob('proj:1', blobs, legacy)).resolves.toBeNull();
  });

  test('readProjectBlobState distinguishes missing from a corrupt IndexedDB/legacy blob', async () => {
    expect(await readProjectBlobState('proj:missing', blobs, legacy)).toEqual({ status: 'missing' });

    await blobs.put('proj:idb-bad', new TextEncoder().encode('not valid gzip bytes').buffer);
    expect(await readProjectBlobState('proj:idb-bad', blobs, legacy)).toEqual({ status: 'corrupt' });

    // A corrupt legacy copy (meta points at a chunk that is gone) is corrupt, not missing.
    legacy.setItem('proj:legacy-bad:meta', JSON.stringify({ count: 1, size: 10, version: 1, compressed: false }));
    expect(await readProjectBlobState('proj:legacy-bad', blobs, legacy)).toEqual({ status: 'corrupt' });

    await writeProjectBlob('proj:good', '{"ok":true}', blobs, legacy);
    expect(await readProjectBlobState('proj:good', blobs, legacy)).toEqual({ status: 'ok', value: '{"ok":true}' });
  });

  test('serializes writes per prefix so a slow first write cannot clobber a later one', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let putCount = 0;
    const originalPut = blobs.put.bind(blobs);
    blobs.put = async (k: string, v: ArrayBuffer) => {
      putCount++;
      if (putCount === 1) await gate; // hold the first write's commit open
      return originalPut(k, v);
    };

    const p1 = writeProjectBlob('proj:1', 'first', blobs, legacy);
    const p2 = writeProjectBlob('proj:1', 'second', blobs, legacy);
    releaseFirst();
    await Promise.all([p1, p2]);

    expect(await readProjectBlob('proj:1', blobs, legacy)).toBe('second');
  });

  test('createKeyedSerialQueue runs same-key tasks in call order and isolates different keys', async () => {
    const enqueue = createKeyedSerialQueue<string>();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = enqueue('slot-a', async () => {
      await gate;
      order.push('a1');
      return 1;
    });
    const second = enqueue('slot-a', async () => {
      order.push('a2');
      return 2;
    });
    const other = enqueue('slot-b', async () => {
      order.push('b1');
      return 3;
    });

    // A different key is not blocked by slot-a's in-flight task.
    expect(await other).toBe(3);
    expect(order).toEqual(['b1']);
    releaseFirst();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(['b1', 'a1', 'a2']);
  });

  test('createKeyedSerialQueue continues after a rejected task and surfaces its error', async () => {
    const enqueue = createKeyedSerialQueue<string>();
    const events: string[] = [];
    const failed = enqueue('slot-a', async () => {
      events.push('bad');
      throw new Error('boom');
    });
    const next = enqueue('slot-a', async () => {
      events.push('good');
      return 'ok';
    });
    await expect(failed).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
    expect(events).toEqual(['bad', 'good']);
  });

  test('staged keys and legacy manifest entries resolve to their stored blob', async () => {
    const key = stagedProjectBlobKey('proj_abc', 'rev_1', 1000);
    await writeProjectBlob(key, 'staged data', blobs, legacy);
    expect(await readProjectBlob(projectEntryBlobKey({ id: 'proj_abc', blobKey: key }), blobs, legacy)).toBe('staged data');
    expect(await readProjectBlob(projectEntryBlobKey({ id: 'proj_legacy' }), blobs, legacy)).toBeNull();

    // A malformed/foreign blobKey falls back to the slot's legacy key rather than reading
    // outside the project's own namespace.
    expect(projectEntryBlobKey({ id: 'proj_abc', blobKey: 'labviewer:proj:other:blob:1:x' })).toBe('labviewer:proj:proj_abc');
  });

  test('pruneStagedProjectBlobs deletes only old unreferenced staged blobs', async () => {
    const now = 10_000_000;
    const referenced = stagedProjectBlobKey('p1', 'r1', now - 600_000);
    const stale = stagedProjectBlobKey('p1', 'r2', now - 600_000);
    const recent = stagedProjectBlobKey('p2', 'r3', now - 30_000);
    const legacyKey = 'labviewer:proj:p3';
    await writeProjectBlob(referenced, 'keep', blobs, legacy);
    await writeProjectBlob(stale, 'drop', blobs, legacy);
    await writeProjectBlob(recent, 'fresh', blobs, legacy);
    await writeProjectBlob(legacyKey, 'legacy', blobs, legacy);

    const deleted = await pruneStagedProjectBlobs([referenced], blobs, { now, minAgeMs: 300_000 });
    expect(deleted).toEqual([stale]);
    expect([...blobs.map.keys()].sort()).toEqual([legacyKey, recent, referenced].sort());
  });
});
