'use strict';

// v1 storage failure injection, partial-write cleanup and concurrency edges through
// handleV1() (item 152).
//
// The v1 success matrix (item 149) drives healthy lifecycles. This file exercises what
// happens when R2/KV/D1 misbehave mid-write and when two requests race:
//  - project create with R2 puts failing, D1/KV failing, fallback and cleanup
//  - legacy KV-only create cleans up the R2 blob when its metadata write fails
//  - unreadable/failed ownership lookups fail closed on read, list and write
//  - concurrent same-id saves / cross-owner create race (guarded upsert)
//  - delete failure ordering (D1 failure stops before R2/KV, retry heals)
//  - snapshot create removes its R2 blob when the KV metadata write fails

let handleV1;
const crypto = require('node:crypto');

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const ORIGIN = 'https://share.example.com';
const BLOB_A = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3]);
const BLOB_B = new Uint8Array([9, 8, 7, 6, 0x55]);
const hashOf = (id) => crypto.createHash('sha256').update(id).digest('hex');

// ─── in-memory v1 D1 with UNIQUE(id), guarded upsert and failure injection ──

class FakeD1 {
    constructor() {
        this.projects = [];
        this.tombstones = [];
        this.failures = [];
        this.clock = 0;
    }

    failOnce(snippet) {
        this.failures.push(snippet);
    }

    _guard(sql) {
        const idx = this.failures.findIndex(f => sql.includes(f));
        if (idx !== -1) {
            this.failures.splice(idx, 1);
            throw new Error('injected D1 failure: ' + sql.slice(0, 40));
        }
    }

    prepare(sql) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        const stmt = {
            bind(...bound) { args = bound; return stmt; },
            async first() {
                db._guard(norm);
                if (norm === 'SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?') {
                    const row = db.projects.find(p => p.id === args[0]);
                    return row ? {
                        owner: row.owner, blob_key: row.blob_key ?? null, pending_blob_key: row.pending_blob_key ?? null,
                    } : null;
                }
                if (norm === 'SELECT name, updated_at FROM projects WHERE id = ?') {
                    const row = db.projects.find(p => p.id === args[0]);
                    return row ? { name: row.name, updated_at: row.updated_at } : null;
                }
                if (norm === 'SELECT owner, pending, pending_at FROM projects WHERE id = ?') {
                    const row = db.projects.find(p => p.id === args[0]);
                    return row ? { owner: row.owner, pending: row.pending || 0, pending_at: row.pending_at ?? null } : null;
                }
                if (norm === 'SELECT pending, pending_at, committed, pending_blob_key FROM projects WHERE id = ? AND owner = ?') {
                    const row = db.projects.find(p => p.id === args[0] && p.owner === args[1]);
                    return row ? {
                        pending: row.pending || 0, pending_at: row.pending_at ?? null,
                        committed: row.committed ?? 1, pending_blob_key: row.pending_blob_key ?? null,
                    } : null;
                }
                if (norm === 'SELECT pending FROM projects WHERE id = ? AND owner = ?') {
                    const row = db.projects.find(p => p.id === args[0] && p.owner === args[1]);
                    return row ? { pending: row.pending || 0 } : null;
                }
                if (norm === 'SELECT pending_at FROM projects WHERE id = ? AND owner = ?') {
                    const row = db.projects.find(p => p.id === args[0] && p.owner === args[1]);
                    return row ? { pending_at: row.pending_at ?? null } : null;
                }
                throw new Error('FakeD1 unhandled SELECT: ' + norm);
            },
            async run() {
                db._guard(norm);
                if (norm.startsWith('INSERT INTO projects')) {
                    const [id, name, size, owner] = args;
                    const now = '2026-12-17 19:00:' + String(++db.clock).padStart(2, '0');
                    if (norm.includes('pending_name = excluded.pending_name')) {
                        // v1 guarded claim: tombstone blocks insert/update, pending serializes saves.
                        const [, , , , pendingName, pendingSize, pendingAt, pendingBlobKey, tombId, tombOwner] = args;
                        if (db.tombstones.some(t => t.id === tombId && t.owner === tombOwner)) {
                            return { meta: { changes: 0 } };
                        }
                        const row = db.projects.find(p => p.id === id);
                        if (!row) {
                            db.projects.push({
                                id, name, size, owner,
                                created_at: now, updated_at: now,
                                pending: 1, pending_name: pendingName, pending_size: pendingSize,
                                committed: 0, pending_at: pendingAt, blob_key: null,
                                pending_blob_key: pendingBlobKey,
                            });
                            return { meta: { changes: 1 } };
                        }
                        if ((row.owner !== owner && row.owner !== null) || (row.pending || 0) > 0) {
                            return { meta: { changes: 0 } };
                        }
                        Object.assign(row, {
                            pending: 1, pending_name: pendingName, pending_size: pendingSize, pending_at: pendingAt,
                            pending_blob_key: pendingBlobKey,
                        });
                        return { meta: { changes: 1 } };
                    }
                    if (!norm.includes('ON CONFLICT(id) DO UPDATE')) {
                        if (db.projects.some(p => p.id === id)) {
                            throw new Error('D1_ERROR: UNIQUE constraint failed: projects.id');
                        }
                        db.projects.push({ id, name, size, owner, created_at: now, updated_at: now });
                        return { meta: { changes: 1 } };
                    }
                    const row = db.projects.find(p => p.id === id);
                    if (!row) {
                        db.projects.push({ id, name, size, owner, created_at: now, updated_at: now });
                        return { meta: { changes: 1 } };
                    }
                    // ON CONFLICT ... WHERE projects.owner = excluded.owner OR projects.owner IS NULL
                    if (row.owner !== owner && row.owner !== null) return { meta: { changes: 0 } };
                    Object.assign(row, { name, size, updated_at: now });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET name = pending_name, size = pending_size, committed = 1')) {
                    const [id, owner, pendingAt] = args;
                    const row = db.projects.find(p => p.id === id && p.owner === owner);
                    if (!row || (row.pending || 0) <= 0 || row.pending_at !== pendingAt) {
                        return { meta: { changes: 0 } };
                    }
                    Object.assign(row, {
                        name: row.pending_name, size: row.pending_size, committed: 1, pending: 0,
                        pending_name: null, pending_size: null, pending_at: null,
                        blob_key: row.pending_blob_key, pending_blob_key: null,
                        updated_at: '2026-12-17 19:00:' + String(++db.clock).padStart(2, '0'),
                    });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET pending = 0, pending_name = NULL, pending_size = NULL, pending_at = NULL')) {
                    const [id, owner, pendingAt] = args;
                    const row = db.projects.find(p => p.id === id && p.owner === owner);
                    if (!row || (row.pending || 0) <= 0 || row.pending_at !== pendingAt) {
                        return { meta: { changes: 0 } };
                    }
                    Object.assign(row, {
                        pending: 0, pending_name: null, pending_size: null, pending_at: null, pending_blob_key: null,
                    });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('INSERT OR IGNORE INTO project_tombstones (id, owner) VALUES')) {
                    const [id, owner] = args;
                    if (db.tombstones.some(t => t.id === id)) return { meta: { changes: 0 } };
                    db.tombstones.push({ id, owner });
                    return { meta: { changes: 1 } };
                }
                if (norm === 'DELETE FROM project_tombstones WHERE id = ? AND owner = ?') {
                    const before = db.tombstones.length;
                    db.tombstones = db.tombstones.filter(t => !(t.id === args[0] && t.owner === args[1]));
                    return { meta: { changes: before - db.tombstones.length } };
                }
                if (norm === 'DELETE FROM projects WHERE id = ?') {
                    const before = db.projects.length;
                    db.projects = db.projects.filter(p => p.id !== args[0]);
                    return { meta: { changes: before - db.projects.length } };
                }
                throw new Error('FakeD1 unhandled write: ' + norm);
            },
        };
        return stmt;
    }
}

function makeEnv({ db = true } = {}) {
    const d1 = db ? new FakeD1() : null;
    const kv = new Map();
    const r2 = new Map();
    const hooks = {
        failR2Put: null,    // (key, n) -> bool
        failR2Delete: null, // (key) -> bool
        failKvPut: null,    // (key) -> bool
        failKvGet: null,    // (key) -> bool
        r2Puts: 0,
    };
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '4096',
        PROJECT_DB: d1,
        SNAP_KV: {
            get: async (key) => {
                if (hooks.failKvGet && hooks.failKvGet(key)) throw new Error('injected KV get failure');
                return kv.has(key) ? kv.get(key) : null;
            },
            put: async (key, value) => {
                if (hooks.failKvPut && hooks.failKvPut(key)) throw new Error('injected KV put failure');
                kv.set(key, value);
            },
            delete: async (key) => { kv.delete(key); },
        },
        SNAP_R2: {
            get: async (key) => (r2.has(key) ? { body: r2.get(key) } : null),
            put: async (key, value) => {
                hooks.r2Puts += 1;
                if (hooks.failR2Put && hooks.failR2Put(key, hooks.r2Puts)) throw new Error('injected R2 put failure');
                r2.set(key, new Uint8Array(value));
            },
            delete: async (key) => {
                if (hooks.failR2Delete && hooks.failR2Delete(key)) throw new Error('injected R2 delete failure');
                r2.delete(key);
            },
        },
    };
    return { env, db: d1, kv, r2, hooks };
}

function req(path, { as = ALICE, method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    if (as) h.set('x-dev-user', as);
    return new Request(ORIGIN + path, { method, headers: h, body });
}

function postProject(id, { name = 'Plan', blob = BLOB_A, as = ALICE } = {}) {
    const headers = { 'x-project-name': encodeURIComponent(name) };
    if (id) headers['x-project-id'] = id;
    return req('/api/projects', { as, method: 'POST', headers, body: blob });
}

function postSnapshot(body = BLOB_A, headers = { 'x-expiry-days': '7' }) {
    return req('/api/snapshots', { method: 'POST', headers, body });
}

function silenceLogs() {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    return { restore: () => { error.mockRestore(); warn.mockRestore(); } };
}

// ─── project create: storage failures and partial writes ────────────────────

describe('v1 createProject — storage failures mid-write', () => {
    test('first R2 put fails: 500, no blob/KV, D1 row has no blob so GET is 404; retry heals', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'A'.repeat(43);
        hooks.failR2Put = (_key, n) => n === 1;

        let res = await handleV1(postProject(id), env);
        expect(res.status).toBe(500);
        await expect(res.json()).resolves.toEqual({ error: 'internal error' });
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(db.projects).toHaveLength(1); // D1 claim precedes the blob write

        res = await handleV1(req('/api/projects/' + id), env);
        expect(res.status).toBe(404);

        hooks.failR2Put = null;
        res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(r2.size).toBe(3);
        expect(kv.size).toBe(1);
        logs.restore();
    });

    test('legacy-key refresh fails after commit: 200, committed blob readable; retry restores legacy keys', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'B'.repeat(43);
        // Put 1 stages the per-claim blob; the commit then succeeds and put 2 is the
        // best-effort legacy projects/<id> refresh, which must not fail the save.
        hooks.failR2Put = (_key, n) => n === 2;

        let res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(db.projects[0].committed).toBe(1);
        expect(db.projects[0].blob_key).toMatch(new RegExp('^projects/' + id + '/'));
        expect(kv.size).toBe(1);
        expect(r2.has('projects/' + id)).toBe(false);
        expect(r2.size).toBe(2); // committed per-claim blob + legacy hash key

        res = await handleV1(req('/api/projects/' + id), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-project-name')).toBe('Plan');

        hooks.failR2Put = null;
        res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(r2.has('projects/' + id)).toBe(true);
        expect(r2.size).toBe(3);
        expect(kv.size).toBe(1);
        logs.restore();
    });

    test('D1 write fails but legacy KV succeeds: 200 fallback, project stays readable', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2 } = makeEnv();
        const id = 'C'.repeat(43);
        db.failOnce('INSERT INTO projects');

        const res = await handleV1(postProject(id, { name: 'Fallback' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ id, name: 'Fallback', size: BLOB_A.byteLength });
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(1);
        expect(r2.size).toBe(3); // staged blob + two legacy keys

        const got = await handleV1(req('/api/projects/' + id), env);
        expect(got.status).toBe(200);
        expect(got.headers.get('x-project-name')).toBe('Fallback');
        logs.restore();
    });

    test('D1 and KV both fail: 500 and both R2 blobs are cleaned up', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'D'.repeat(43);
        db.failOnce('INSERT INTO projects');
        hooks.failKvPut = () => true;

        const res = await handleV1(postProject(id), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);
        logs.restore();
    });

    test('legacy KV-only mode with KV failure: 500 and R2 blobs are cleaned up', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv({ db: false });
        hooks.failKvPut = () => true;
        const id = 'E'.repeat(43);

        const res = await handleV1(postProject(id), env);
        expect(res.status).toBe(500);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);
        logs.restore();
    });

    test('legacy KV-only overwrite with KV failure keeps the previous project intact', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv({ db: false });
        const id = 'J'.repeat(43);

        let res = await handleV1(postProject(id, { name: 'Old', blob: BLOB_A }), env);
        expect(res.status).toBe(200);
        const beforeKeys = [...r2.keys()].sort();

        hooks.failKvPut = () => true;
        res = await handleV1(postProject(id, { name: 'New', blob: BLOB_B }), env);
        expect(res.status).toBe(500);
        expect([...r2.keys()].sort()).toEqual(beforeKeys);
        expect(JSON.parse(kv.get('proj:' + hashOf(id))).name).toBe('Old');

        res = await handleV1(req('/api/projects/' + id), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-project-name')).toBe('Old');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB_A);

        hooks.failKvPut = null;
        res = await handleV1(postProject(id, { name: 'New', blob: BLOB_B }), env);
        expect(res.status).toBe(200);
        res = await handleV1(req('/api/projects/' + id), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-project-name')).toBe('New');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB_B);
        logs.restore();
    });

    test('KV failure after a persisted D1 row is legacy best-effort: 200 and GET works', async () => {
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'F'.repeat(43);
        hooks.failKvPut = () => true;

        const res = await handleV1(postProject(id, { name: 'D1 only' }), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(3);

        const got = await handleV1(req('/api/projects/' + id), env);
        expect(got.status).toBe(200);
        expect(got.headers.get('x-project-name')).toBe('D1%20only');
    });
});

// ─── ownership lookup failures fail closed ──────────────────────────────────

describe('v1 project ownership under unreadable metadata', () => {
    test('KV read failure during fetch is 404 for everyone, not an unowned blob', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv({ db: false });
        const id = 'G'.repeat(43);
        kv.set('proj:' + hashOf(id), JSON.stringify({ name: 'Private', owner: ALICE, size: 3 }));
        r2.set('projects/' + id, BLOB_A);

        hooks.failKvGet = () => true;
        const res = await handleV1(req('/api/projects/' + id, { as: BOB }), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'not found' });
        expect(r2.has('projects/' + id)).toBe(true);
        logs.restore();
    });

    test('corrupt KV metadata fails closed on read, list, write and delete', async () => {
        const logs = silenceLogs();
        const { env, kv, r2 } = makeEnv({ db: false });
        const id = 'H'.repeat(43);
        kv.set('proj:' + hashOf(id), '{not json');
        r2.set('projects/' + id, BLOB_A);

        let res = await handleV1(req('/api/projects/' + id, { as: BOB }), env);
        expect(res.status).toBe(404);
        res = await handleV1(req('/api/projects', { as: ALICE, headers: { 'x-project-ids': id } }), env);
        expect(await res.json()).toEqual([]);
        res = await handleV1(postProject(id, { as: BOB, name: 'Hijack' }), env);
        expect(res.status).toBe(404);
        res = await handleV1(req('/api/projects/' + id, { as: BOB, method: 'DELETE' }), env);
        expect(res.status).toBe(404);
        expect(kv.get('proj:' + hashOf(id))).toBe('{not json');
        logs.restore();
    });
});

// ─── concurrency ────────────────────────────────────────────────────────────

describe('v1 concurrency — racing project saves', () => {
    test('two concurrent same-id saves by the owner both succeed with one row', async () => {
        const { env, db, r2 } = makeEnv();
        const id = 'I'.repeat(43);
        const [a, b] = await Promise.all([
            handleV1(postProject(id, { name: 'First', blob: BLOB_A }), env),
            handleV1(postProject(id, { name: 'Second', blob: BLOB_B }), env),
        ]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(['First', 'Second']).toContain(db.projects[0].name);
        expect(r2.has('projects/' + id)).toBe(true);
        expect(r2.has(hashOf(id))).toBe(true);
    });

    test('cross-owner same-id create race: one 200, one 404, blob belongs to winner', async () => {
        const logs = silenceLogs();
        const { env, db, r2 } = makeEnv();
        const id = 'J'.repeat(43);
        const [alice, bob] = await Promise.all([
            handleV1(postProject(id, { as: ALICE, name: 'Alice', blob: BLOB_A }), env),
            handleV1(postProject(id, { as: BOB, name: 'Bob', blob: BLOB_B }), env),
        ]);
        expect([alice.status, bob.status].sort()).toEqual([200, 404]);
        expect(db.projects).toHaveLength(1);
        expect(r2.has('projects/' + id)).toBe(true);
        if (alice.status === 200) {
            expect(db.projects[0].owner).toBe(ALICE);
            expect(r2.get('projects/' + id)).toEqual(BLOB_A);
        } else {
            expect(db.projects[0].owner).toBe(BOB);
            expect(r2.get('projects/' + id)).toEqual(BLOB_B);
        }
        logs.restore();
    });

    test('concurrent saves with distinct ids all persist', async () => {
        const { env, db } = makeEnv();
        const ids = ['K', 'L', 'M'].map(c => c.repeat(43));
        const results = await Promise.all(ids.map((id, i) =>
            handleV1(postProject(id, { name: 'P' + i, blob: i === 1 ? BLOB_B : BLOB_A }), env)));
        expect(results.map(r => r.status)).toEqual([200, 200, 200]);
        expect(db.projects.map(p => p.id).sort()).toEqual([...ids].sort());
    });
});

// ─── deletes: failure ordering and retry ────────────────────────────────────

describe('v1 deleteProject — failure ordering', () => {
    test('D1 delete failure: 500 and R2/KV untouched; retry deletes everything', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2 } = makeEnv();
        const id = 'N'.repeat(43);
        expect((await handleV1(postProject(id), env)).status).toBe(200);

        db.failOnce('DELETE FROM projects');
        let res = await handleV1(req('/api/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(1);
        expect(r2.size).toBe(3);

        res = await handleV1(req('/api/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);
        logs.restore();
    });

    test('R2 delete rejection is swallowed: 200 and row/KV gone, blob unreachable', async () => {
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'O'.repeat(43);
        await handleV1(postProject(id), env);
        hooks.failR2Delete = () => true;

        const res = await handleV1(req('/api/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true });
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(3);
        expect((await handleV1(req('/api/projects/' + id), env)).status).toBe(404);
    });

    test('KV delete failure surfaces 500; retry clears the ghost entry', async () => {
        const logs = silenceLogs();
        const { env, db, kv, r2 } = makeEnv();
        const id = 'P'.repeat(43);
        await handleV1(postProject(id), env);

        const origDelete = env.SNAP_KV.delete;
        let kvDeletes = 0;
        env.SNAP_KV.delete = async (key) => {
            kvDeletes += 1;
            if (kvDeletes === 1) throw new Error('injected KV delete failure');
            return origDelete(key);
        };

        let res = await handleV1(req('/api/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(0);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(1);

        res = await handleV1(req('/api/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        expect(kv.size).toBe(0);
        logs.restore();
    });
});

// ─── snapshot create: partial-write cleanup ─────────────────────────────────

describe('v1 createSnapshot — partial-write cleanup', () => {
    test('R2 put failure: 500, nothing stored', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failR2Put = () => true;
        const res = await handleV1(postSnapshot(), env);
        expect(res.status).toBe(500);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        logs.restore();
    });

    test('KV put failure removes the orphaned R2 blob; retry returns a working link', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failKvPut = () => true;
        let res = await handleV1(postSnapshot(), env);
        expect(res.status).toBe(500);
        await expect(res.json()).resolves.toEqual({ error: 'internal error' });
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);

        hooks.failKvPut = null;
        res = await handleV1(postSnapshot(), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(r2.size).toBe(1);
        expect(kv.size).toBe(1);
        const got = await handleV1(req('/api/snapshots/' + body.token), env);
        expect(got.status).toBe(200);
        logs.restore();
    });
});
