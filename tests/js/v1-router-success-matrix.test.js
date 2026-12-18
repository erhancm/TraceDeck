'use strict';

// v1 handler-boundary success matrix through handleV1() (item 149).
//
// The rejection sets prove what the router refuses; this file drives complete successful
// lifecycles through the real router with an in-memory KV/R2/D1 store and the shim auth
// path: project create → download (GET/HEAD) → list → overwrite → delete, and snapshot
// create → capability read (GET/HEAD) → owner revoke, plus /api/me. It also audits URL
// parsing at the router boundary (duplicate slashes, query strings, encoded-slash
// traversal attempts) and verifies hostile stored names cannot break response headers.
//
// Auth is the real DEV_AUTH_MODE=shim path (x-dev-user header), no module mocks.

let handleV1, vendorHash;
const crypto = require('node:crypto');

const VIEWER = '<!doctype html>\n<script>\nwindow.T=1;\n</script>\n<style>\nbody{}\n</style>\n';
const HAMMER = 'window.Hammer = { v: 1 };';
let HAMMER_HASH;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
    ({ vendorHash } = await import('../../server/src/lib/vendor-assets.js'));
    HAMMER_HASH = vendorHash(HAMMER);
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const PROJECT_ID = 'A'.repeat(43);
const BLOB = new Uint8Array([7, 8, 9, 10]);
const SECOND_BLOB = new Uint8Array([1, 2, 3]);
const ORIGIN = 'https://share.example.com';

const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

function makeAssets() {
    return {
        viewerHtml: VIEWER,
        vendorFiles: { 'hammer.min.js': HAMMER },
        vendorHashes: { 'hammer.min.js': HAMMER_HASH },
    };
}

// In-memory stand-in for the Worker bindings. Every operation records a write so tests
// can assert that refused or routed-away requests never mutate storage.
function makeStore({ shareBaseUrl } = {}) {
    const kv = new Map();
    const r2 = new Map();
    const d1 = new Map();
    const tombstones = new Set();
    const writes = [];

    const d1Row = (id) => d1.get(id) || null;

    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '4096',
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key).value : null),
            put: async (key, value, opts) => {
                kv.set(key, { value, ttl: opts && opts.expirationTtl });
                writes.push('kv.put');
            },
            delete: async (key) => { kv.delete(key); writes.push('kv.delete'); },
        },
        SNAP_R2: {
            get: async (key) => (r2.has(key) ? { body: r2.get(key) } : null),
            put: async (key, body) => { r2.set(key, new Uint8Array(body)); writes.push('r2.put'); },
            delete: async (key) => { r2.delete(key); writes.push('r2.delete'); },
        },
        PROJECT_DB: {
            prepare(sql) {
                return {
                    bind(...args) {
                        return {
                            first: async () => {
                                const id = args[0];
                                const row = d1Row(id);
                                if (sql.includes('SELECT owner, blob_key, pending_blob_key')) {
                                    return row ? {
                                        owner: row.owner, blob_key: row.blob_key ?? null,
                                        pending_blob_key: row.pending_blob_key ?? null,
                                    } : null;
                                }
                                if (sql.includes('SELECT owner, pending, pending_at')) {
                                    return row ? {
                                        owner: row.owner, pending: row.pending || 0,
                                        pending_at: row.pending_at ?? null,
                                    } : null;
                                }
                                if (sql.startsWith('SELECT pending FROM projects')) {
                                    return row ? { pending: row.pending || 0 } : null;
                                }
                                if (sql.startsWith('SELECT pending_at FROM projects')) {
                                    return row ? { pending_at: row.pending_at ?? null } : null;
                                }
                                if (sql.includes('SELECT owner')) {
                                    return row ? {
                                        owner: row.owner, name: row.name, size: row.size,
                                        created_at: row.created_at, updated_at: row.updated_at,
                                        blob_key: row.blob_key ?? null,
                                        pending: row.pending || 0,
                                        committed: row.committed ?? 1,
                                    } : null;
                                }
                                if (sql.includes('SELECT id')) return row ? { id: row.id } : null;
                                if (sql.includes('SELECT name, updated_at')) {
                                    return row ? { name: row.name, updated_at: row.updated_at } : null;
                                }
                                throw new Error('unexpected SQL: ' + sql);
                            },
                            run: async () => {
                                if (sql.includes('pending_name = excluded.pending_name')) {
                                    const [id, name, size, owner, pendingName, pendingSize, pendingAt, pendingBlobKey, tombId, tombOwner] = args;
                                    if (tombstones.has(tombId + '\0' + tombOwner)) {
                                        return { meta: { changes: 0 } };
                                    }
                                    const row = d1Row(id);
                                    if (!row) {
                                        d1.set(id, {
                                            id, name, size, owner,
                                            pending: 1, pending_name: pendingName, pending_size: pendingSize,
                                            pending_at: pendingAt, pending_blob_key: pendingBlobKey,
                                            committed: 0, blob_key: null,
                                            created_at: '2026-12-17 18:00:00',
                                            updated_at: '2026-12-17 18:00:00',
                                        });
                                    } else {
                                        if ((row.owner !== owner && row.owner !== null) || (row.pending || 0) > 0) {
                                            return { meta: { changes: 0 } };
                                        }
                                        Object.assign(row, {
                                            pending: 1, pending_name: pendingName, pending_size: pendingSize,
                                            pending_at: pendingAt, pending_blob_key: pendingBlobKey,
                                        });
                                    }
                                } else if (sql.includes('INSERT INTO projects')) {
                                    const [id, name, size, owner] = args;
                                    d1.set(id, {
                                        id, name, size, owner,
                                        created_at: '2026-12-17 18:00:00',
                                        updated_at: '2026-12-17 18:00:00',
                                    });
                                } else if (sql.startsWith('UPDATE projects SET name = pending_name, size = pending_size')) {
                                    const [id, owner, pendingAt] = args;
                                    const row = d1Row(id);
                                    if (!row || row.owner !== owner || (row.pending || 0) <= 0 || row.pending_at !== pendingAt) {
                                        return { meta: { changes: 0 } };
                                    }
                                    const created = row.committed === 0;
                                    Object.assign(row, {
                                        name: row.pending_name, size: row.pending_size,
                                        blob_key: row.pending_blob_key, pending_blob_key: null,
                                        committed: 1, pending: 0,
                                        pending_name: null, pending_size: null, pending_at: null,
                                        updated_at: created ? '2026-12-17 18:00:00' : '2026-12-17 18:05:00',
                                    });
                                } else if (sql.startsWith('UPDATE projects SET pending = 0')) {
                                    const [id, owner, pendingAt] = args;
                                    const row = d1Row(id);
                                    if (row && row.owner === owner && row.pending_at === pendingAt) {
                                        Object.assign(row, {
                                            pending: 0, pending_name: null, pending_size: null,
                                            pending_at: null, pending_blob_key: null,
                                        });
                                    }
                                } else if (sql.startsWith('INSERT OR IGNORE INTO project_tombstones')) {
                                    const [id, owner] = args;
                                    const key = id + '\0' + owner;
                                    if (tombstones.has(key)) return { meta: { changes: 0 } };
                                    tombstones.add(key);
                                } else if (sql.startsWith('DELETE FROM project_tombstones')) {
                                    const [id, owner] = args;
                                    tombstones.delete(id + '\0' + owner);
                                } else if (sql.startsWith('UPDATE projects')) {
                                    const [name, size, id] = args;
                                    const row = d1Row(id);
                                    if (row) Object.assign(row, { name, size, updated_at: '2026-12-17 18:05:00' });
                                } else if (sql.startsWith('DELETE FROM projects')) {
                                    d1.delete(args[0]);
                                } else {
                                    throw new Error('unexpected SQL: ' + sql);
                                }
                                writes.push('d1.run');
                                return { meta: { changes: 1 } };
                            },
                        };
                    },
                };
            },
        },
    };
    if (shareBaseUrl) env.SHARE_BASE_URL = shareBaseUrl;
    return { env, kv, r2, d1, writes };
}

function req(path, { as = OWNER, method = 'GET', headers = {}, body } = {}) {
    const h = { ...headers };
    if (as) h['x-dev-user'] = as;
    return new Request(ORIGIN + path, { method, headers: h, body });
}

function expectSharedHeaders(res) {
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
}

function headerMap(res) {
    return Object.fromEntries([...res.headers.entries()].sort());
}

describe('project lifecycle through handleV1()', () => {
    test('POST → download GET/HEAD → list → overwrite → DELETE', async () => {
        const store = makeStore();
        const assets = makeAssets();

        // Create (200 with metadata, both R2 keys, KV metadata, D1 row).
        const created = await handleV1(req('/api/projects', {
            method: 'POST',
            headers: {
                'x-project-id': PROJECT_ID,
                'x-project-name': encodeURIComponent('Lab A'),
            },
            body: BLOB,
        }), store.env, assets);
        expect(created.status).toBe(200);
        const createdBody = await created.json();
        expect(createdBody).toMatchObject({ id: PROJECT_ID, name: 'Lab A', size: 4, owner: OWNER });
        expect(store.r2.has('projects/' + PROJECT_ID)).toBe(true);
        expect(store.r2.has(hashOf(PROJECT_ID))).toBe(true);
        expect(store.kv.get('proj:' + hashOf(PROJECT_ID)).value).toContain('"owner":"owner@example.com"');
        expect(store.d1.get(PROJECT_ID)).toMatchObject({ name: 'Lab A', size: 4, owner: OWNER });

        // Download GET: exact bytes and download headers.
        const got = await handleV1(req('/api/projects/' + PROJECT_ID), store.env, assets);
        expect(got.status).toBe(200);
        expectSharedHeaders(got);
        expect(got.headers.get('content-type')).toBe('application/octet-stream');
        expect(got.headers.get('content-encoding')).toBe('identity');
        expect(got.headers.get('cache-control')).toBe('private, no-store');
        expect(got.headers.get('x-project-name')).toBe('Lab%20A');
        expect(got.headers.get('x-project-updated')).toBe('2026-12-17 18:00:00');
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(BLOB);

        // HEAD download: same status + headers, empty body.
        const head = await handleV1(req('/api/projects/' + PROJECT_ID, { method: 'HEAD' }), store.env, assets);
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        expect(headerMap(head)).toEqual(headerMap(got));

        // List: metadata returned; unknown id skipped.
        const list = await handleV1(req('/api/projects', {
            headers: { 'x-project-ids': [PROJECT_ID, 'B'.repeat(43)].join(',') },
        }), store.env, assets);
        expect(list.status).toBe(200);
        const listed = await list.json();
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ id: PROJECT_ID, name: 'Lab A', size: 4, owner: OWNER });

        // Overwrite (PUT semantics): new bytes and name on the same id.
        const updated = await handleV1(req('/api/projects', {
            method: 'POST',
            headers: {
                'x-project-id': PROJECT_ID,
                'x-project-name': encodeURIComponent('Lab B'),
            },
            body: SECOND_BLOB,
        }), store.env, assets);
        expect(updated.status).toBe(200);
        expect(await updated.json()).toMatchObject({ id: PROJECT_ID, name: 'Lab B', size: 3 });

        const got2 = await handleV1(req('/api/projects/' + PROJECT_ID), store.env, assets);
        expect(got2.headers.get('x-project-name')).toBe('Lab%20B');
        expect(new Uint8Array(await got2.arrayBuffer())).toEqual(SECOND_BLOB);

        // DELETE: answers {ok:true}, clears D1, R2 (both keys) and KV; GET is 404 after.
        const del = await handleV1(req('/api/projects/' + PROJECT_ID, { method: 'DELETE' }), store.env, assets);
        expect(del.status).toBe(200);
        expect(await del.json()).toEqual({ ok: true });
        expect(store.d1.has(PROJECT_ID)).toBe(false);
        expect(store.r2.has('projects/' + PROJECT_ID)).toBe(false);
        expect(store.r2.has(hashOf(PROJECT_ID))).toBe(false);
        expect(store.kv.has('proj:' + hashOf(PROJECT_ID))).toBe(false);
        const gone = await handleV1(req('/api/projects/' + PROJECT_ID), store.env, assets);
        expect(gone.status).toBe(404);
        expect(await gone.json()).toEqual({ error: 'not found' });
    });

    test('generated project id is a valid token and immediately downloadable', async () => {
        const store = makeStore();
        const created = await handleV1(req('/api/projects', { method: 'POST', body: BLOB }), store.env, makeAssets());
        expect(created.status).toBe(200);
        const { id, name } = await created.json();
        expect(id).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
        expect(name).toBe('Untitled Project');
        const got = await handleV1(req('/api/projects/' + id), store.env, makeAssets());
        expect(got.status).toBe(200);
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(BLOB);
    });
});

describe('snapshot lifecycle through handleV1()', () => {
    async function createShare(env, body = BLOB, headers = {}) {
        const res = await handleV1(req('/api/snapshots', {
            method: 'POST',
            headers: { 'x-expiry-days': '7', 'x-snapshot-encrypted': '1', ...headers },
            body,
        }), env, makeAssets());
        return res;
    }

    test('POST → anonymous GET/HEAD → owner revoke → 404', async () => {
        const store = makeStore({ shareBaseUrl: 'https://share.example.com/ignored/path?x=1' });

        const created = await createShare(store.env);
        expect(created.status).toBe(200);
        const share = await created.json();
        expect(share.token).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
        expect(share.url).toBe(ORIGIN + '/v/' + share.token);
        expect(share).toMatchObject({ size: 4, hasPassword: true, owner: OWNER });

        // KV metadata carries the owner, password flag and 7-day TTL.
        const metaKey = hashOf(share.token);
        const stored = store.kv.get(metaKey);
        expect(stored.ttl).toBe(7 * 24 * 60 * 60);
        expect(JSON.parse(stored.value)).toMatchObject({ owner: OWNER, hasPassword: true, size: 4 });
        expect(store.r2.get(metaKey)).toEqual(BLOB);

        // Capability read needs no Access identity.
        const got = await handleV1(req('/api/snapshots/' + share.token, { as: '' }), store.env, makeAssets());
        expect(got.status).toBe(200);
        expectSharedHeaders(got);
        expect(got.headers.get('content-type')).toBe('application/octet-stream');
        expect(got.headers.get('content-encoding')).toBe('identity');
        expect(got.headers.get('x-snapshot-encrypted')).toBe('1');
        expect(got.headers.get('cache-control')).toBe('private, no-store');
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(BLOB);

        const head = await handleV1(req('/api/snapshots/' + share.token, { as: '', method: 'HEAD' }), store.env, makeAssets());
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        expect(headerMap(head)).toEqual(headerMap(got));

        // Another signed-in user cannot revoke it; the link and blob survive.
        const foreign = await handleV1(req('/api/snapshots/' + share.token, { as: OTHER, method: 'DELETE' }), store.env, makeAssets());
        expect(foreign.status).toBe(403);
        expect(store.kv.has(metaKey)).toBe(true);
        expect(store.r2.has(metaKey)).toBe(true);

        const del = await handleV1(req('/api/snapshots/' + share.token, { method: 'DELETE' }), store.env, makeAssets());
        expect(del.status).toBe(200);
        expect(await del.json()).toEqual({ ok: true });
        expect(store.kv.has(metaKey)).toBe(false);
        expect(store.r2.has(metaKey)).toBe(false);
        const gone = await handleV1(req('/api/snapshots/' + share.token, { as: '' }), store.env, makeAssets());
        expect(gone.status).toBe(404);
    });

    test('share URL falls back to the request origin and unencrypted flag is stored', async () => {
        const store = makeStore();
        const created = await createShare(store.env, BLOB, { 'x-expiry-days': '30', 'x-snapshot-encrypted': '0' });
        const share = await created.json();
        expect(share.url).toBe(ORIGIN + '/v/' + share.token);
        expect(share.hasPassword).toBe(false);
        const got = await handleV1(req('/api/snapshots/' + share.token, { as: '' }), store.env, makeAssets());
        expect(got.headers.get('x-snapshot-encrypted')).toBe('0');
    });
});

describe('me and URL parsing at the router boundary', () => {
    test('GET/HEAD /api/me returns the identity with matching headers', async () => {
        const store = makeStore();
        const got = await handleV1(req('/api/me'), store.env, makeAssets());
        expect(got.status).toBe(200);
        expectSharedHeaders(got);
        expect(await got.json()).toEqual({ authenticated: true, email: OWNER });
        const head = await handleV1(req('/api/me', { method: 'HEAD' }), store.env, makeAssets());
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        expect(headerMap(head)).toEqual(headerMap(got));
    });

    test('query strings do not change route matching (list, download, me)', async () => {
        const store = makeStore();
        await handleV1(req('/api/projects', {
            method: 'POST',
            headers: { 'x-project-id': PROJECT_ID, 'x-project-name': 'Q' },
            body: BLOB,
        }), store.env, makeAssets());

        const list = await handleV1(req('/api/projects?limit=10&x=%2F'), store.env, makeAssets());
        expect(list.status).toBe(200);
        expect(await list.json()).toEqual([]); // no x-project-ids header

        const got = await handleV1(req('/api/projects/' + PROJECT_ID + '?download=1'), store.env, makeAssets());
        expect(got.status).toBe(200);
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(BLOB);
        const head = await handleV1(req('/api/projects/' + PROJECT_ID + '?download=1', { method: 'HEAD' }), store.env, makeAssets());
        expect(await head.text()).toBe('');
        expect(headerMap(head)).toEqual(headerMap(got));

        const me = await handleV1(req('/api/me?x=1'), store.env, makeAssets());
        expect(me.status).toBe(200);
        expect(await me.json()).toEqual({ authenticated: true, email: OWNER });
    });

    const oddPaths = [
        ['//api/projects', 404],
        ['/api//projects', 404],
        ['/api/projects//' + PROJECT_ID, 404],
        ['/api/projects/A%2FB', 404],
        ['/api/projects/A%00B', 404],
        ['/api/projects/%2e%2e%2fapi%2fme', 404],
        ['/api/projects/..%2f..%2fapi%2fme', 404],
        ['/api/snapshots/A%2FB', 404],
        ['/api/projects/' + PROJECT_ID + '/extra', 404],
        ['/api/projects/' + PROJECT_ID + '/', 404],
    ];

    test.each(oddPaths)('GET %s → %s with no storage writes', async (path, status) => {
        const store = makeStore();
        const res = await handleV1(req(path), store.env, makeAssets());
        expect(res.status).toBe(status);
        expectSharedHeaders(res);
        expect(await res.json()).toEqual({ error: 'not found' });
        expect(store.writes).toEqual([]);
    });

    test('encoded-slash share link is refused as Invalid link (plain text)', async () => {
        const store = makeStore();
        const token = 'T'.repeat(43);
        const res = await handleV1(req('/v/' + token + '%2F..', { as: '' }), store.env, makeAssets());
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(await res.text()).toBe('Invalid link.');
    });

    test('percent-encoded CR/LF in x-project-name is rejected before storage', async () => {
        const store = makeStore();
        const res = await handleV1(req('/api/projects', {
            method: 'POST',
            headers: { 'x-project-name': 'Bad%0D%0AX-Injected:1' },
            body: BLOB,
        }), store.env, makeAssets());
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid x-project-name header' });
        expect(store.writes).toEqual([]);
    });

    test('hostile legacy metadata cannot break download headers', async () => {
        const store = makeStore();
        const hash = hashOf(PROJECT_ID);
        store.r2.set(hash, BLOB); // old hash-key layout, no D1 row
        store.kv.set('proj:' + hash, {
            value: JSON.stringify({ name: 'Bad\r\nName', owner: OWNER, updatedAt: 123 }),
            ttl: undefined,
        });

        const res = await handleV1(req('/api/projects/' + PROJECT_ID), store.env, makeAssets());
        expect(res.status).toBe(200);
        expect(res.headers.get('x-project-name')).toBe(encodeURIComponent('Bad\r\nName'));
        expect(res.headers.get('x-project-updated')).toBe('123');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB);
    });
});
