import { describe, test, expect, beforeEach } from 'vitest';
import { encryptSnapshotBytes, decryptSnapshotBytes } from '../src/services/crypto';
import {
  gzipCompressToBase64,
  gzipDecompressFromBase64,
  gunzipJson,
  gunzipToString,
  SnapshotDecodeError,
  MAX_DECOMPRESSED_BYTES,
} from '../src/services/compression';
import {
  writeChunksAtomic,
  chunkedWrite,
  chunkedWriteRaw,
  chunkedRead,
  readChunkedState,
  chunkedDelete,
  readLocalProjectManifest,
  writeLocalProjectManifest,
  readRecentProjects,
  pushRecentProject,
  readLastOpenedProject,
  writeLastOpenedProject,
  clearLastOpenedProject,
  readProjectViewState,
  writeProjectViewState,
  clearProjectViewState,
  readLocalFolders,
  writeLocalFolders,
  localFoldersMap,
  type KeyValueStore,
  type LocalFolderEntry,
} from '../src/services/storage-local';

/** In-memory KeyValueStore; setItem can be told to throw to simulate quota errors. */
class FakeStore implements KeyValueStore {
  map = new Map<string, string>();
  failOnKeyMatching: RegExp | null = null;
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    if (this.failOnKeyMatching && this.failOnKeyMatching.test(k)) {
      throw new Error('QuotaExceededError');
    }
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  keys() {
    return [...this.map.keys()];
  }
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

describe('crypto: encrypt/decrypt roundtrip', () => {
  test('decrypts back to the original plaintext with the right password', async () => {
    const plain = enc('secret lab snapshot 🔬');
    const blob = await encryptSnapshotBytes(plain, 'hunter2');
    const out = await decryptSnapshotBytes(blob, 'hunter2');
    expect(dec(out)).toBe('secret lab snapshot 🔬');
  });

  test('wrong password throws (AES-GCM auth tag fails)', async () => {
    const blob = await encryptSnapshotBytes(enc('x'), 'right');
    await expect(decryptSnapshotBytes(blob, 'wrong')).rejects.toThrow();
  });

  test('rejects a buffer without the LVEN magic header', async () => {
    const notEncrypted = enc('plain bytes, no header at all here').buffer;
    await expect(decryptSnapshotBytes(notEncrypted, 'pw')).rejects.toThrow('Not an encrypted snapshot');
  });

  test('tampered ciphertext fails to decrypt', async () => {
    const blob = await encryptSnapshotBytes(enc('hello world'), 'pw');
    const bytes = new Uint8Array(blob);
    bytes[bytes.length - 1] ^= 0xff; // flip a ciphertext byte
    await expect(decryptSnapshotBytes(bytes.buffer, 'pw')).rejects.toThrow();
  });
});

describe('compression: gzip roundtrip', () => {
  test('base64 gzip roundtrips', async () => {
    const original = JSON.stringify({ a: [1.23456789, 2.3456789], b: 'x'.repeat(1000) });
    const b64 = await gzipCompressToBase64(original);
    expect(await gzipDecompressFromBase64(b64)).toBe(original);
  });

  test('gunzipJson parses a raw gzip buffer', async () => {
    const obj = { version: 2, project: { graphs: {} } };
    const gz = await new Response(new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    expect(await gunzipJson(gz)).toEqual(obj);
  });

  test('gunzipJson rejects with AbortError when its signal is already aborted', async () => {
    const gz = await new Response(new Blob([JSON.stringify({ big: 'x'.repeat(5000) })]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const controller = new AbortController();
    controller.abort();
    await expect(gunzipJson(gz, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  async function gzipRaw(text: string): Promise<ArrayBuffer> {
    return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  }

  test('gunzip rejects a gzip bomb over the decode cap with a clear too-large error', async () => {
    // ~2 MiB of zeros/text compresses to a few KiB: well under any upload cap, but
    // expands far past the explicit maxBytes below.
    const bomb = await gzipRaw('a'.repeat(2 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(64 * 1024);
    const err = (await gunzipToString(bomb, undefined, 4096).catch((e) => e)) as SnapshotDecodeError;
    expect(err).toBeInstanceOf(SnapshotDecodeError);
    expect(err.code).toBe('too-large');
    expect(err.message).toBe('Snapshot is too large to open: it expands to more than 4 KiB.');
    await expect(gunzipJson(bomb, undefined, 4096)).rejects.toMatchObject({ code: 'too-large' });
    expect(MAX_DECOMPRESSED_BYTES).toBe(256 * 1024 * 1024);
  });

  test('gzipDecompressFromBase64 enforces the same expansion cap', async () => {
    const b64 = btoa(String.fromCharCode(...new Uint8Array(
      await gzipRaw('b'.repeat(1024 * 1024)),
    )));
    await expect(gzipDecompressFromBase64(b64, 1024)).rejects.toMatchObject({ code: 'too-large' });
  });

  test('malformed gzip input is rejected with a clear error', async () => {
    const err = (await gunzipJson(new Uint8Array([1, 2, 3, 4]).buffer).catch((e) => e)) as SnapshotDecodeError;
    expect(err).toBeInstanceOf(SnapshotDecodeError);
    expect(err.code).toBe('malformed');
    expect(err.message).toMatch(/not a valid gzip file/i);

    const good = new Uint8Array(await gzipRaw('{"a":1}'));
    const truncated = (await gunzipJson(good.slice(0, good.length - 4).buffer).catch((e) => e)) as SnapshotDecodeError;
    expect(truncated).toBeInstanceOf(SnapshotDecodeError);
    expect(truncated.code).toBe('malformed');
  });

  test('valid gzip with invalid JSON is rejected without quoting the payload', async () => {
    const bad = await gzipRaw('{not json, <img src=x>');
    const err = (await gunzipJson(bad).catch((e) => e)) as SnapshotDecodeError;
    expect(err).toBeInstanceOf(SnapshotDecodeError);
    expect(err.code).toBe('malformed');
    expect(err.message).toBe('Snapshot does not contain valid JSON.');
    expect(err.message).not.toContain('img');
  });

  test('gzipDecompressFromBase64 rejects invalid base64 with a clear error', async () => {
    await expect(gzipDecompressFromBase64('!!!not base64!!!')).rejects.toMatchObject({
      code: 'malformed',
      message: 'Snapshot is not valid base64 data.',
    });
  });
});

describe('storage-local: chunked atomic writes', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('write then read roundtrips (compressed)', async () => {
    const data = JSON.stringify({ big: 'y'.repeat(5000) });
    await chunkedWrite('proj:1', data, store, 100); // small chunk size -> many chunks
    expect(await chunkedRead('proj:1', store)).toBe(data);
  });

  test('raw (uncompressed) write then read roundtrips', async () => {
    chunkedWriteRaw('proj:2', 'hello world', store, 4);
    expect(await chunkedRead('proj:2', store)).toBe('hello world');
  });

  test('meta records chunk count and version increments on rewrite', async () => {
    writeChunksAtomic('p', 'abcdefghij', { compressed: false }, store, 4);
    expect(JSON.parse(store.getItem('p:meta')!)).toMatchObject({ count: 3, version: 1, size: 10 });
    writeChunksAtomic('p', 'xy', { compressed: false }, store, 4);
    expect(JSON.parse(store.getItem('p:meta')!)).toMatchObject({ count: 1, version: 2, size: 2 });
    expect(await chunkedRead('p', store)).toBe('xy');
  });

  test('shrinking a project removes orphaned trailing chunks from the old version', async () => {
    writeChunksAtomic('p', 'abcdefghij', { compressed: false }, store, 4); // v1: 3 chunks
    writeChunksAtomic('p', 'xy', { compressed: false }, store, 4); // v2: 1 chunk
    const leftover = store.keys().filter((k) => k.startsWith('p:v1:'));
    expect(leftover).toEqual([]);
  });

  test('quota failure mid-write rolls back and leaves the old version live', async () => {
    writeChunksAtomic('p', 'aaaabbbb', { compressed: false }, store, 4); // v1 good
    store.failOnKeyMatching = /p:v2:1$/; // fail on the 2nd chunk of the next write
    expect(() => writeChunksAtomic('p', 'ccccdddd', { compressed: false }, store, 4)).toThrow();
    // old version still readable, no partial v2 chunks left, meta still points at v1
    expect(await chunkedRead('p', store)).toBe('aaaabbbb');
    expect(store.keys().filter((k) => k.startsWith('p:v2:'))).toEqual([]);
    expect(JSON.parse(store.getItem('p:meta')!).version).toBe(1);
  });

  test('read returns null on a missing chunk (corruption)', async () => {
    writeChunksAtomic('p', 'abcdefgh', { compressed: false }, store, 4);
    store.removeItem('p:v1:1');
    expect(await chunkedRead('p', store)).toBeNull();
  });

  test('read returns null when reconstructed size disagrees with meta', async () => {
    writeChunksAtomic('p', 'abcdefgh', { compressed: false }, store, 4);
    store.setItem('p:v1:0', 'XX'); // corrupt a chunk's content/length
    expect(await chunkedRead('p', store)).toBeNull();
  });

  test('readChunkedState distinguishes a missing value from corrupt chunked data', async () => {
    expect(await readChunkedState('nope', store)).toEqual({ status: 'missing' });

    writeChunksAtomic('p', 'abcdefgh', { compressed: false }, store, 4);
    store.removeItem('p:v1:1');
    expect(await readChunkedState('p', store)).toEqual({ status: 'corrupt' });

    writeChunksAtomic('q', 'abcdefgh', { compressed: false }, store, 4);
    store.setItem('q:v1:0', 'XX');
    expect(await readChunkedState('q', store)).toEqual({ status: 'corrupt' });

    store.setItem('r:meta', '{not json');
    expect(await readChunkedState('r', store)).toEqual({ status: 'corrupt' });
  });

  test('readChunkedState reports failed gzip decompression as corrupt instead of throwing', async () => {
    store.setItem('z:meta', JSON.stringify({ count: 1, size: 4, version: 1, compressed: true }));
    store.setItem('z:v1:0', 'AAAA'); // valid base64, not valid gzip
    expect(await readChunkedState('z', store)).toEqual({ status: 'corrupt' });
    expect(await chunkedRead('z', store)).toBeNull();
  });

  test('delete removes all chunks and meta', async () => {
    writeChunksAtomic('p', 'abcdefgh', { compressed: false }, store, 4);
    chunkedDelete('p', store);
    expect(store.keys()).toEqual([]);
    expect(await chunkedRead('p', store)).toBeNull();
  });

  test('manifest read/write caps at 50 entries and survives bad JSON', () => {
    writeLocalProjectManifest(
      Array.from({ length: 60 }, (_, i) => ({ id: String(i), name: `p${i}` })),
      store,
    );
    expect(readLocalProjectManifest(store)).toHaveLength(50);
    store.setItem('labviewer:myProjects', '{not json');
    expect(readLocalProjectManifest(store)).toEqual([]);
  });
});

describe('storage-local: recent projects (MRU)', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('returns an empty array when nothing is stored', () => {
    expect(readRecentProjects(store)).toEqual([]);
  });

  test('survives corrupted JSON', () => {
    store.setItem('labviewer:recentProjects', '{not json');
    expect(readRecentProjects(store)).toEqual([]);
  });

  test('pushRecentProject dedupes by id and moves the entry to the front', () => {
    pushRecentProject({ id: '1', name: 'a' }, store);
    pushRecentProject({ id: '2', name: 'b' }, store);
    pushRecentProject({ id: '3', name: 'c' }, store);
    pushRecentProject({ id: '1', name: 'a-renewed' }, store);
    const list = readRecentProjects(store);
    expect(list.map((p) => p.id)).toEqual(['1', '3', '2']);
    expect(list[0].name).toBe('a-renewed');
  });

  test('caps at 15 entries, most recent first', () => {
    for (let i = 1; i <= 20; i++) {
      pushRecentProject({ id: String(i), name: `p${i}` }, store);
    }
    const list = readRecentProjects(store);
    expect(list).toHaveLength(15);
    expect(list[0].id).toBe('20');
    expect(list[14].id).toBe('6');
  });
});

describe('storage-local: last opened project', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('returns null when nothing is stored or the record is corrupt', () => {
    expect(readLastOpenedProject(store)).toBeNull();
    store.setItem('labviewer:lastOpenedProject', '{not json');
    expect(readLastOpenedProject(store)).toBeNull();
    store.setItem('labviewer:lastOpenedProject', JSON.stringify({ store: 'elsewhere', id: 'p1' }));
    expect(readLastOpenedProject(store)).toBeNull();
    store.setItem('labviewer:lastOpenedProject', JSON.stringify({ store: 'cloud', id: '' }));
    expect(readLastOpenedProject(store)).toBeNull();
  });

  test('round-trips a local entry and a cloud entry with its folder', () => {
    writeLastOpenedProject({ store: 'local', id: 'proj_1', name: 'Alpha' }, store);
    expect(readLastOpenedProject(store)).toEqual({ store: 'local', id: 'proj_1', name: 'Alpha', folderId: null });

    writeLastOpenedProject({ store: 'cloud', id: 'c1', name: 'Beta', folderId: 'fold_2' }, store);
    expect(readLastOpenedProject(store)).toEqual({ store: 'cloud', id: 'c1', name: 'Beta', folderId: 'fold_2' });
  });

  test('the newest write replaces the remembered project, and clear forgets it', () => {
    writeLastOpenedProject({ store: 'local', id: 'proj_1', name: 'Alpha' }, store);
    writeLastOpenedProject({ store: 'cloud', id: 'c1', name: 'Beta', folderId: null }, store);
    expect(readLastOpenedProject(store)).toMatchObject({ store: 'cloud', id: 'c1' });
    clearLastOpenedProject(store);
    expect(readLastOpenedProject(store)).toBeNull();
  });
});

describe('storage-local: per-project view state', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  const sample = {
    version: 1 as const,
    mode: 'compare' as const,
    currentGraphId: 'g2',
    comparePicks: [{ testId: 't1', view: 'horizontal' }, { testId: 't2', view: 'horizontal' }],
    compareMode: true,
    compareView: { key: 't1|horizontal|t2|horizontal', xMin: 100, xMax: 400, yMin: 10, yMax: 60 },
    compareLayers: { windows: false, points: true },
    autoPeakMarkers: true,
    coverageFilter: { scope: 'radiated', eut: 'eut_1', standard: 'col', status: 'fail', q: 'variac' },
    collapsedEuts: { eut_1: true },
    collapsedModes: { mode_1: true },
    selectedCell: { testId: 't1', view: 'horizontal', colKey: 'c1' },
    selectedEutId: 'eut_1',
    selectedModeId: 'mode_1',
    graphAxis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
  };

  test('round-trips the full viewing state per store and project', () => {
    writeProjectViewState('local', 'proj_1', sample, store);
    writeProjectViewState('cloud', 'c1', { ...sample, mode: 'coverage', comparePicks: [] }, store);
    expect(readProjectViewState('local', 'proj_1', store)).toEqual(sample);
    expect(readProjectViewState('cloud', 'c1', store)).toMatchObject({ mode: 'coverage', comparePicks: [] });
    expect(readProjectViewState('local', 'c1', store)).toBeNull();
  });

  test('returns null for missing or corrupt records and ignores bad entries', () => {
    expect(readProjectViewState('local', 'missing', store)).toBeNull();
    store.setItem('labviewer:viewState:local:bad', '{not json');
    expect(readProjectViewState('local', 'bad', store)).toBeNull();
    store.setItem('labviewer:viewState:local:odd', JSON.stringify({
      mode: 'elsewhere',
      comparePicks: [null, { testId: 't1' }, { testId: 't2', view: 'vertical' }],
      compareView: { key: 'k', xMin: 10, xMax: 5, yMin: 0, yMax: 10 },
      coverageFilter: 'nope',
      selectedCell: { testId: 't1' },
    }));
    const state = readProjectViewState('local', 'odd', store);
    expect(state).toMatchObject({
      mode: 'graph',
      comparePicks: [{ testId: 't2', view: 'vertical' }],
      compareView: null,
      selectedCell: null,
      compareLayers: { windows: true, points: true },
      autoPeakMarkers: false,
    });
  });

  test('clear forgets one project only', () => {
    writeProjectViewState('local', 'proj_1', sample, store);
    writeProjectViewState('local', 'proj_2', sample, store);
    clearProjectViewState('local', 'proj_1', store);
    expect(readProjectViewState('local', 'proj_1', store)).toBeNull();
    expect(readProjectViewState('local', 'proj_2', store)).not.toBeNull();
  });
});

describe('storage-local: local folders', () => {
  let store: FakeStore;
  beforeEach(() => {
    store = new FakeStore();
  });

  test('readLocalFolders / localFoldersMap return empty when store is empty', () => {
    expect(readLocalFolders(store)).toEqual([]);
    expect(localFoldersMap(store)).toEqual({});
  });

  test('writeLocalFolders / readLocalFolders round-trip', () => {
    const folders: LocalFolderEntry[] = [
      { id: '1', name: 'Folder A', parentId: null },
      { id: '2', name: 'Folder B', parentId: '1' },
    ];
    writeLocalFolders(folders, store);
    expect(readLocalFolders(store)).toEqual(folders);
  });

  test('localFoldersMap keys entries by id', () => {
    const folders: LocalFolderEntry[] = [
      { id: 'a', name: 'Alpha', parentId: null },
      { id: 'b', name: 'Beta', parentId: 'a' },
    ];
    writeLocalFolders(folders, store);
    expect(localFoldersMap(store)).toEqual({ a: folders[0], b: folders[1] });
  });

  test('survives corrupted JSON', () => {
    store.setItem('labviewer:localFolders', '{not json');
    expect(readLocalFolders(store)).toEqual([]);
    expect(localFoldersMap(store)).toEqual({});
  });
});
