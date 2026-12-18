'use strict';

// Bounded request-body reading (server/src/lib/body.js).
//
// Every write route used `await request.arrayBuffer()` and compared its size to the cap
// afterwards, so a chunked upload (or one with no/forged Content-Length) buffered the
// entire body before being refused. These tests build real Request objects whose body is
// a ReadableStream with no Content-Length, drive the actual route handlers, and prove the
// stream is cancelled as soon as the cap is crossed instead of being drained.

let readBoundedBody, MAX_JSON_BODY_BYTES, projects, createSnapshot, handleV2;

beforeAll(async () => {
    ({ readBoundedBody } = await import('../../server/src/lib/body.js'));
    ({ MAX_JSON_BODY_BYTES } = await import('../../server/src/lib/json-body.js'));
    projects = await import('../../server/src/projects.js');
    ({ createSnapshot } = await import('../../server/src/create-snapshot.js'));
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

const OWNER = 'owner@example.com';
const ID = 'A'.repeat(43);

// A ReadableStream body of `chunkCount` chunks, each `chunkSize` bytes, with no
// Content-Length header. `state.pulls` counts chunks handed out; `state.cancelled` flips
// when the consumer cancels early.
function streamBody(chunkCount, chunkSize, fill = 120) {
    const state = { pulls: 0, cancelled: false };
    const chunk = new Uint8Array(chunkSize).fill(fill);
    const stream = new ReadableStream({
        pull(controller) {
            if (state.pulls >= chunkCount) {
                controller.close();
                return;
            }
            state.pulls++;
            controller.enqueue(chunk);
        },
        cancel() {
            state.cancelled = true;
        },
    });
    return { stream, state };
}

function bodyRequest(path, { method = 'POST', stream, headers = {}, user = OWNER } = {}) {
    return new Request('https://share.example.com' + path, {
        method,
        headers: { ...(user ? { 'x-dev-user': user } : {}), ...headers },
        body: stream,
        duplex: 'half',
    });
}

function env(extra = {}) {
    const puts = [];
    return {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1024',
        MAX_OWNER_STORAGE_BYTES: '100000',
        SNAP_KV: {
            get: async () => null,
            put: async () => {},
            delete: async () => {},
        },
        SNAP_R2: {
            get: async () => null,
            put: async (key, value) => { puts.push({ key, value }); },
            delete: async () => {},
        },
        PROJECT_DB: {
            prepare() {
                return {
                    bind() {
                        return {
                            first: async () => null,
                            run: async () => ({ meta: { changes: 1 } }),
                            all: async () => ({ results: [] }),
                        };
                    },
                };
            },
        },
        _puts: puts,
        ...extra,
    };
}

describe('readBoundedBody', () => {
    test('rejects a declared Content-Length over the cap without reading the stream', async () => {
        const { stream, state } = streamBody(10, 100);
        const req = bodyRequest('/x', { stream, headers: { 'content-length': '500' } });
        const result = await readBoundedBody(req, 400);
        expect(result).toEqual({ tooLarge: true, size: 500 });
        // The Request constructor may prefetch a chunk; the handler must not drain the rest.
        expect(state.pulls).toBeLessThanOrEqual(1);
    });

    test('cancels a chunked stream with no Content-Length as soon as it crosses the cap', async () => {
        const { stream, state } = streamBody(20, 100);
        const req = bodyRequest('/x', { stream });
        const result = await readBoundedBody(req, 250);
        expect(result.tooLarge).toBe(true);
        expect(result.size).toBeGreaterThan(250);
        expect(result.size).toBeLessThanOrEqual(400);
        expect(state.cancelled).toBe(true);
        expect(state.pulls).toBeLessThan(10);
    });

    test('accepts a body exactly at the cap and concatenates chunks in order', async () => {
        const chunks = [[1, 2, 3], [4, 5], [6]];
        let i = 0;
        const stream = new ReadableStream({
            pull(controller) {
                if (i >= chunks.length) return controller.close();
                controller.enqueue(new Uint8Array(chunks[i++]));
            },
        });
        const req = bodyRequest('/x', { stream });
        const result = await readBoundedBody(req, 6);
        expect(result.tooLarge).toBeUndefined();
        expect(Array.from(result.buf)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    test('returns an empty buffer when the request has no body', async () => {
        const req = new Request('https://share.example.com/x', { method: 'POST' });
        const result = await readBoundedBody(req, 10);
        expect(result.buf.byteLength).toBe(0);
    });

    test('reports a stream read error instead of throwing', async () => {
        const stream = new ReadableStream({
            pull(controller) {
                controller.error(new Error('socket reset'));
            },
        });
        const req = bodyRequest('/x', { stream });
        const result = await readBoundedBody(req, 100);
        expect(result).toEqual({ error: true });
    });
});

describe('v2 JSON metadata routes cap chunked bodies', () => {
    test('PATCH /api/v2/folders/:id refuses an unlimited chunked body with 413', async () => {
        const { stream, state } = streamBody(20, 1024);
        const req = bodyRequest('/api/v2/folders/' + ID, { method: 'PATCH', stream });
        expect(req.headers.get('content-length')).toBeNull();
        const res = await handleV2(req, env());
        expect(res.status).toBe(413);
        await expect(res.json()).resolves.toEqual({
            error: 'request body too large',
            maxBytes: MAX_JSON_BODY_BYTES,
        });
        expect(state.cancelled).toBe(true);
        expect(state.pulls).toBeLessThan(12);
    });
});

describe('binary upload routes cap chunked bodies', () => {
    test('v1 POST /api/projects refuses an over-cap chunked body before storing it', async () => {
        const e = env();
        const { stream, state } = streamBody(10, 512);
        const req = bodyRequest('/api/projects', { stream });
        expect(req.headers.get('content-length')).toBeNull();
        const res = await projects.createProject(req, e);
        expect(res.status).toBe(413);
        const json = await res.json();
        expect(json.error).toBe('project too large');
        expect(json.maxBytes).toBe(1024);
        expect(json.size).toBeGreaterThan(1024);
        expect(state.cancelled).toBe(true);
        expect(state.pulls).toBeLessThan(6);
        expect(e._puts.length).toBe(0);
    });

    test('v2 POST /api/v2/projects refuses an over-cap chunked body before storing it', async () => {
        const e = env();
        const { stream, state } = streamBody(10, 512);
        const req = bodyRequest('/api/v2/projects', { stream });
        expect(req.headers.get('content-length')).toBeNull();
        const res = await handleV2(req, e);
        expect(res.status).toBe(413);
        const json = await res.json();
        expect(json.error).toBe('project too large');
        expect(json.maxBytes).toBe(1024);
        expect(json.size).toBeGreaterThan(1024);
        expect(state.cancelled).toBe(true);
        expect(state.pulls).toBeLessThan(6);
        expect(e._puts.length).toBe(0);
    });

    test('POST /api/snapshots refuses an over-cap chunked body before storing it', async () => {
        const e = env();
        const { stream, state } = streamBody(10, 512);
        const req = bodyRequest('/api/snapshots', { stream });
        expect(req.headers.get('content-length')).toBeNull();
        const res = await createSnapshot(req, e);
        expect(res.status).toBe(413);
        const json = await res.json();
        expect(json.error).toBe('snapshot too large');
        expect(json.maxBytes).toBe(1024);
        expect(json.size).toBeGreaterThan(1024);
        expect(state.cancelled).toBe(true);
        expect(state.pulls).toBeLessThan(6);
        expect(e._puts.length).toBe(0);
    });

    test('v1 POST /api/projects still stores a streamed body at/under the cap intact', async () => {
        const e = env();
        const payload = new Uint8Array(1024).fill(7);
        const req = new Request('https://share.example.com/api/projects', {
            method: 'POST',
            headers: {
                'x-dev-user': OWNER,
                'content-type': 'application/octet-stream',
                'x-project-id': ID,
            },
            body: payload,
        });
        const res = await projects.createProject(req, e);
        expect(res.status).toBe(200);
        const stored = e._puts.find((p) => p.key === ID || p.key.length === 64);
        expect(stored.value.byteLength).toBe(1024);
        expect(Array.from(stored.value.slice(0, 3))).toEqual([7, 7, 7]);
    });
});
