import { describe, test, expect, beforeEach, vi } from 'vitest';
import { uploadSnapshot, revokeShareLink, readMyShareLinks, writeMyShareLinks } from '../src/services/share';
import {
  v2Fetch,
  flattenFolderTree,
  fetchFolderTree,
  saveProjectToCloud,
  loadProjectFromCloud,
} from '../src/services/storage-cloud';

/** Minimal localStorage shim — Node has no global localStorage. */
class FakeLocalStorage {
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
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new FakeLocalStorage());
});

async function gzip(json: unknown): Promise<ArrayBuffer> {
  return new Response(new Blob([JSON.stringify(json)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
}

describe('share: uploadSnapshot / revokeShareLink', () => {
  test('uploadSnapshot posts gzipped body and returns the parsed result', async () => {
    const fetchMock = vi.fn(async (url: string, opts: RequestInit) => {
      expect(url).toBe('https://example.com/api/snapshots');
      expect(opts.method).toBe('POST');
      expect((opts.headers as Record<string, string>)['x-dev-user']).toBe('engineer@example.com');
      expect((opts.headers as Record<string, string>)['x-snapshot-encrypted']).toBeUndefined();
      return new Response(JSON.stringify({ url: 'https://x/y', token: 'tok1', expiresAt: 123, hasPassword: false }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const out = await uploadSnapshot(JSON.stringify({ version: 2 }), {
      baseUrl: 'https://example.com',
      devUser: 'engineer@example.com',
      expiryDays: 30,
    });
    expect(out).toEqual({ url: 'https://x/y', token: 'tok1', expiresAt: 123, hasPassword: false });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test('uploadSnapshot with a password sets the encrypted header and encrypts the body', async () => {
    let sentBody: ArrayBuffer | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts: RequestInit) => {
        sentBody = opts.body as ArrayBuffer;
        expect((opts.headers as Record<string, string>)['x-snapshot-encrypted']).toBe('1');
        return new Response(JSON.stringify({ url: 'u', token: 't', expiresAt: 1, hasPassword: true }));
      }),
    );
    await uploadSnapshot(JSON.stringify({ a: 1 }), { password: 'hunter2' });
    // encrypted body must not equal the plain gzip (can't easily gunzip-compare, just assert framed magic)
    const bytes = new Uint8Array(sentBody!);
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe('LVEN');
  });

  test('uploadSnapshot throws with server error detail on non-OK response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429 })));
    await expect(uploadSnapshot('{}')).rejects.toThrow('Share failed: 429');
  });

  test('revokeShareLink treats 404 as success (already gone)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    await expect(revokeShareLink('tok', {})).resolves.toBeUndefined();
  });

  test('revokeShareLink throws on other non-OK statuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));
    await expect(revokeShareLink('tok', {})).rejects.toThrow('Revoke failed: 500');
  });

  test('readMyShareLinks/writeMyShareLinks roundtrip and cap at 25', () => {
    const links = Array.from({ length: 30 }, (_, i) => ({
      token: 't' + i,
      url: 'u' + i,
      expiresAt: 1,
      hasPassword: false,
    }));
    writeMyShareLinks(links);
    expect(readMyShareLinks()).toHaveLength(25);
    expect(readMyShareLinks()[0].token).toBe('t0');
  });

  test('readMyShareLinks tolerates missing/bad JSON', () => {
    expect(readMyShareLinks()).toEqual([]);
    localStorage.setItem('labviewer:myShareLinks', '{not json');
    expect(readMyShareLinks()).toEqual([]);
  });
});

describe('storage-cloud: v2Fetch / folder tree / save+load', () => {
  test('v2Fetch adds dev-user header and credentials, throws with server error detail', async () => {
    const fetchMock = vi.fn(async (url: string, opts: RequestInit) => {
      expect(url).toBe('https://cloud/api/v2/folders');
      expect((opts.headers as Record<string, string>)['x-dev-user']).toBe('engineer@example.com');
      expect(opts.credentials).toBe('include');
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await v2Fetch('/api/v2/folders', { baseUrl: 'https://cloud', devUser: 'engineer@example.com' });
    expect(res.ok).toBe(true);
  });

  test('v2Fetch surfaces the server error message on failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'folder not found' }), { status: 404 })));
    await expect(v2Fetch('/api/v2/folders/x', {})).rejects.toThrow('folder not found');
  });

  test('flattenFolderTree walks nested children with correct parent_id', () => {
    const flat = flattenFolderTree([{ id: 'a', name: 'A', children: [{ id: 'b', name: 'B', children: [{ id: 'c', name: 'C' }] }] }]);
    expect(flat).toEqual({
      a: { id: 'a', name: 'A', parent_id: null },
      b: { id: 'b', name: 'B', parent_id: 'a' },
      c: { id: 'c', name: 'C', parent_id: 'b' },
    });
  });

  test('fetchFolderTree fetches then flattens', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ folders: [{ id: '1', name: 'Root Child' }] }))),
    );
    expect(await fetchFolderTree({})).toEqual({ '1': { id: '1', name: 'Root Child', parent_id: null } });
  });

  test('saveProjectToCloud gzips the body and sets project headers', async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string, opts: RequestInit) => {
      urls.push(url);
      if (url === '/api/v2/limits') {
        return new Response(JSON.stringify({ maxSnapshotBytes: 67108864 }), { status: 200 });
      }
      expect(url).toBe('/api/v2/projects');
      const headers = opts.headers as Record<string, string>;
      expect(headers['x-project-name']).toBe(encodeURIComponent('My Project'));
      expect(headers['x-project-id']).toBe('proj-1');
      expect(headers['x-folder-id']).toBe('folder-9');
      return new Response(JSON.stringify({ id: 'proj-1', name: 'My Project', folder_id: 'folder-9' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const out = await saveProjectToCloud(
      JSON.stringify({ graphs: {} }),
      { name: 'My Project', currentCloudProjectId: 'proj-1', folderId: 'folder-9' },
      {},
    );
    expect(out).toEqual({ id: 'proj-1', name: 'My Project', folder_id: 'folder-9' });
    // The cap is asked for before the upload, so an over-limit project never goes up.
    expect(urls).toEqual(['/api/v2/limits', '/api/v2/projects']);
  });

  test('saveProjectToCloud reports each stage, and none of them is cancellable', async () => {
    const stages: Array<[string, boolean]> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/v2/limits'
          ? new Response(JSON.stringify({ maxSnapshotBytes: 67108864 }), { status: 200 })
          : new Response(JSON.stringify({ id: 'p1', name: 'N', folder_id: null }), { status: 200 }),
      ),
    );
    await saveProjectToCloud(JSON.stringify({ a: 1 }), { name: 'N' }, {}, (text, cancellable) => {
      stages.push([text, cancellable]);
    });
    // The cancellable wait is the trace export above this function, not these stages.
    expect(stages.map(([text]) => text.split(' ')[0])).toEqual(['compressing', 'uploading']);
    expect(stages.every(([, cancellable]) => cancellable === false)).toBe(true);
  });

  test('saveProjectToCloud refuses an over-limit payload without uploading it', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ maxSnapshotBytes: 1024 }), { status: 200 });
      }),
    );
    // Random-ish text so gzip cannot squeeze it under the 1024-byte cap.
    const big = JSON.stringify({ blob: Array.from({ length: 4000 }, (_, i) => 'sample-' + i + '-' + Math.random()) });
    await expect(saveProjectToCloud(big, { name: 'Big' }, {})).rejects.toThrow(
      /project too large: [\d.]+ MiB compressed, and this server takes up to [\d.]+ MiB/,
    );
    expect(urls).toEqual(['/api/v2/limits']);
  });

  test('saveProjectToCloud uploads when the server cannot report its caps', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url === '/api/v2/limits') return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
        return new Response(JSON.stringify({ id: 'p1', name: 'Big', folder_id: null }), { status: 200 });
      }),
    );
    const out = await saveProjectToCloud(JSON.stringify({ blob: 'x'.repeat(5000) }), { name: 'Big' }, {});
    expect(out.id).toBe('p1');
    expect(urls).toEqual(['/api/v2/limits', '/api/v2/projects']);
  });

  test('a size refusal is reported with both numbers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'project too large', size: 32734341, maxBytes: 26214400 }), { status: 413 })),
    );
    await expect(v2Fetch('/api/v2/projects', {}, { method: 'POST', body: 'x' })).rejects.toThrow(
      'request failed (413): project too large (31.2 MiB compressed, limit 25.0 MiB)',
    );
  });

  test('loadProjectFromCloud fetches, gunzips, and parses JSON', async () => {
    const payload = { graphs: { g1: { name: 'Graph 1' } } };
    const gz = await gzip(payload);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(gz)));
    expect(await loadProjectFromCloud('proj-1', {})).toEqual(payload);
  });

  test('loadProjectFromCloud reports an unreadable body as a damaged file, not a network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));
    await expect(loadProjectFromCloud('proj-1', {})).rejects.toThrow(/damaged or incomplete/);

    const badJson = await new Response(
      new Blob(['{not json']).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(badJson)));
    await expect(loadProjectFromCloud('proj-1', {})).rejects.toThrow(/damaged or incomplete/);
  });

  test('loadProjectFromCloud passes the abort signal to fetch and rejects on abort', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, opts: RequestInit) => {
      seenSignal = opts.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }));
    const load = loadProjectFromCloud('proj-1', {}, undefined, controller.signal);
    controller.abort();
    await expect(load).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenSignal).toBe(controller.signal);
  });

  test('loadProjectFromCloud does not fetch when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(loadProjectFromCloud('proj-1', {}, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
