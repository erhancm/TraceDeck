'use strict';

// v1 delete/overwrite coordination with in-flight v2 saves (item 164).
//
// v1 delete had no tombstone or pending drain: it could drop the D1 row while a v2 save
// was mid-write, leaving that save's committed per-claim blob orphaned, and a v1
// overwrite answered 404 (or resurrected a deleting row) while v2 held the pending slot.
// These tests back PROJECT_DB with real SQLite and pause R2 operations so the two APIs
// overlap deterministically.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'V'.repeat(43);
const BODY_A = new Uint8Array(11).fill(1);
const BODY_B = new Uint8Array(17).fill(2);
const BODY_C = new Uint8Array(23).fill(3);

class SqliteD1 {
    constructor() {
        this.db = new DatabaseSync(':memory:');
        this.db.exec(`
            CREATE TABLE folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                parent_id TEXT,
                owner TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                folder_id TEXT,
                size INTEGER NOT NULL DEFAULT 0,
                owner TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                pending INTEGER NOT NULL DEFAULT 0,
                pending_name TEXT,
                pending_folder_id TEXT,
                pending_size INTEGER,
                committed INTEGER NOT NULL DEFAULT 1,
                pending_at INTEGER,
                blob_key TEXT,
                pending_blob_key TEXT
            );
            CREATE TABLE project_tombstones (
                id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
        `);
        this.queries = [];
    }

    prepare(sql) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        return {
            bind(...bound) { args = bound; return this; },
            async all() { db.queries.push(norm); return { results: db.db.prepare(sql).all(...args) }; },
            async first() { db.queries.push(norm); return db.db.prepare(sql).get(...args) ?? null; },
            async run() {
                db.queries.push(norm);
                const res = db.db.prepare(sql).run(...args);
                return { meta: { changes: Number(res.changes) } };
            },
        };
    }
}

function gate() {
    let release;
    const promise = new Promise((r) => { release = r; });
    let markStarted;
    const started = new Promise((r) => { markStarted = r; });
    return { promise, release, started, markStarted };
}

function makeEnv(hooks = {}) {
    const db = new SqliteD1();
    const kv = new Map();
    const r2 = new Map();
    const uploadedAt = new Map();
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '4096',
        MAX_OWNER_STORAGE_BYTES: '100000',
        PROJECT_DB: db,
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key) : null),
            put: async (key, value) => { kv.set(key, value); },
            delete: async (key) => { kv.delete(key); },
        },
        SNAP_R2: {
            get: async (key) => (r2.has(key) ? { body: r2.get(key) } : null),
            put: async (key, value) => {
                if (hooks.onPut) await hooks.onPut(key);
                r2.set(key, new Uint8Array(value));
                uploadedAt.set(key, new Date());
            },
            delete: async (key) => {
                if (hooks.onDelete) await hooks.onDelete(key);
                r2.delete(key);
                uploadedAt.delete(key);
            },
            list: async ({ prefix = '', cursor, limit = 100 } = {}) => {
                const keys = [...r2.keys()].filter((k) => k.startsWith(prefix)).sort()
                    .filter((k) => !cursor || k > cursor);
                const page = keys.slice(0, Math.min(limit, 1000));
                const last = page.length ? page[page.length - 1] : null;
                const truncated = page.length < keys.length;
                return {
                    objects: page.map((key) => ({ key, uploaded: uploadedAt.get(key) })),
                    truncated,
                    cursor: truncated ? last : undefined,
                };
            },
        },
    };
    return { env, db, kv, r2 };
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    h.set('x-dev-user', ALICE);
    return new Request(ORIGIN + path, { method, headers: h, body });
}

const v1Save = (body, name = 'v1', id = ID) => req('/api/projects', {
    method: 'POST',
    headers: { 'x-project-id': id, 'x-project-name': encodeURIComponent(name) },
    body,
});
const v1Fetch = (id = ID) => req('/api/projects/' + id);
const v1Delete = (id = ID) => req('/api/projects/' + id, { method: 'DELETE' });
const v2Save = (body, name = 'v2', id = ID) => req('/api/v2/projects', {
    method: 'POST',
    headers: { 'x-project-id': id, 'x-project-name': encodeURIComponent(name) },
    body,
});
const v2Fetch = (id = ID) => req('/api/v2/projects/' + id);
const v2Delete = (id = ID) => req('/api/v2/projects/' + id, { method: 'DELETE' });

const row = (db) => db.db.prepare(
    'SELECT name, size, pending, pending_name, committed, blob_key, pending_blob_key FROM projects WHERE id = ?'
).get(ID) ?? null;
const tombstoneCount = (db) => db.db.prepare('SELECT COUNT(*) AS n FROM project_tombstones').get().n;

async function bodyOf(res) {
    return Array.from(new Uint8Array(await res.arrayBuffer()));
}

async function waitFor(fn, label, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error('timed out waiting for ' + label);
}

describe('v1 delete/overwrite vs in-flight v2 saves', () => {
    test('v1 delete waits for a v2 overwrite to finish and removes its committed blob', async () => {
        const putGate = gate();
        let armed = false;
        let gated = false;
        const { env, db, kv, r2 } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(v1Save(BODY_A, 'seed'), env)).status).toBe(200);
        armed = true;

        const saveP = handleV1(v2Save(BODY_B, 'v2-overwrite'), env);
        await putGate.started;
        expect(row(db).pending).toBe(1);

        const before = db.queries.length;
        const delP = handleV1(v1Delete(), env);
        await waitFor(
            () => db.queries.slice(before).some(q => q.startsWith('SELECT pending FROM projects')),
            'v1 delete pending drain poll'
        );
        expect(row(db)).not.toBeNull();
        putGate.release();

        const [saveRes, delRes] = await Promise.all([saveP, delP]);
        expect(saveRes.status).toBe(200);
        expect(delRes.status).toBe(200);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('v1 overwrite waits for an in-flight v2 save, then commits and replaces its bytes', async () => {
        const putGate = gate();
        let armed = false;
        let gated = false;
        const { env, db, r2 } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(v1Save(BODY_A, 'seed'), env)).status).toBe(200);
        armed = true;

        const v2P = handleV1(v2Save(BODY_B, 'from-v2'), env);
        await putGate.started;
        expect(row(db).pending).toBe(1);

        const before = db.queries.length;
        const v1P = handleV1(v1Save(BODY_C, 'from-v1'), env);
        await waitFor(
            () => db.queries.slice(before).some(q => q === 'SELECT owner, pending, pending_at FROM projects WHERE id = ?'),
            'v1 overwrite pending wait poll'
        );
        putGate.release();

        const [v2Res, v1Res] = await Promise.all([v2P, v1P]);
        expect(v2Res.status).toBe(200);
        expect(v1Res.status).toBe(200);

        const r = row(db);
        expect(r.name).toBe('from-v1');
        expect(r.size).toBe(BODY_C.byteLength);
        expect(r.pending).toBe(0);
        expect(r.committed).toBe(1);
        expect(r.blob_key).toMatch(new RegExp('^projects/' + ID + '/'));
        expect(r.pending_blob_key).toBeNull();
        expect(r2.has(r.blob_key)).toBe(true);
        // No old v2 per-claim staging key survives alongside the v1 committed key.
        const tokenKeys = [...r2.keys()].filter(k => k.startsWith('projects/' + ID + '/'));
        expect(tokenKeys).toEqual([r.blob_key]);

        const v2Read = await handleV1(v2Fetch(), env);
        expect(v2Read.status).toBe(200);
        expect(await bodyOf(v2Read)).toEqual(Array.from(BODY_C));
        const v1Read = await handleV1(v1Fetch(), env);
        expect(v1Read.status).toBe(200);
        expect(await bodyOf(v1Read)).toEqual(Array.from(BODY_C));
    });

    test('v1 overwrite answers 409 (not 404) when a v2 save holds pending past the wait budget', async () => {
        const putGate = gate();
        let armed = false;
        let gated = false;
        const { env, db } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(v1Save(BODY_A, 'seed'), env)).status).toBe(200);
        armed = true;

        const v2P = handleV1(v2Save(BODY_B, 'from-v2'), env);
        await putGate.started;

        const v1Res = await handleV1(v1Save(BODY_C, 'blocked-v1'), env);
        expect(v1Res.status).toBe(409);
        await expect(v1Res.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        // The blocked v1 overwrite must not have disturbed the in-flight v2 row.
        expect(row(db).pending).toBe(1);
        expect(row(db).pending_name).toBe('from-v2');

        putGate.release();
        expect((await v2P).status).toBe(200);
        expect(row(db).name).toBe('from-v2');
        const read = await handleV1(v2Fetch(), env);
        expect(await bodyOf(read)).toEqual(Array.from(BODY_B));
    });

    test('v1 overwrite is refused while v2 delete cleanup holds the tombstone', async () => {
        const delGate = gate();
        let armed = false;
        let gated = false;
        const { env, db, kv, r2 } = makeEnv({
            onDelete: async () => {
                if (!armed || gated) return;
                gated = true;
                delGate.markStarted();
                await delGate.promise;
            },
        });
        expect((await handleV1(v2Save(BODY_A, 'Alpha'), env)).status).toBe(200);
        armed = true;

        const delP = handleV1(v2Delete(), env);
        await delGate.started;
        expect(row(db)).toBeNull();
        expect(tombstoneCount(db)).toBe(1);

        const res = await handleV1(v1Save(BODY_B, 'resurrect'), env);
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(1);
        expect(kv.size).toBe(1);

        delGate.release();
        expect((await delP).status).toBe(200);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('v2 save arriving during v1 delete cleanup is refused; project stays gone', async () => {
        const delGate = gate();
        let armed = false;
        let gated = false;
        const { env, db, kv, r2 } = makeEnv({
            onDelete: async () => {
                if (!armed || gated) return;
                gated = true;
                delGate.markStarted();
                await delGate.promise;
            },
        });
        expect((await handleV1(v1Save(BODY_A, 'seed'), env)).status).toBe(200);
        armed = true;
        expect(r2.size).toBe(3);

        const delP = handleV1(v1Delete(), env);
        await delGate.started;
        expect(row(db)).toBeNull();
        expect(tombstoneCount(db)).toBe(1);

        const saveRes = await handleV1(v2Save(BODY_B, 'late-v2'), env);
        expect(saveRes.status).toBe(409);
        await expect(saveRes.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(3);

        delGate.release();
        expect((await delP).status).toBe(200);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('v1 delete does not wait on a stale pending lease and removes its pending blob', async () => {
        const { env, db, kv, r2 } = makeEnv();
        expect((await handleV1(v2Save(BODY_A, 'Alpha'), env)).status).toBe(200);
        const committed = row(db).blob_key;
        const zombieKey = 'projects/' + ID + '/zombie-stale';
        r2.set(zombieKey, new Uint8Array([9, 9]));
        db.db.prepare(
            'UPDATE projects SET pending = 1, pending_at = ?, pending_blob_key = ? WHERE id = ?'
        ).run(Date.now() - 130000, zombieKey, ID);

        const t0 = Date.now();
        const res = await handleV1(v1Delete(), env);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1500);
        expect(row(db)).toBeNull();
        expect(r2.has(committed)).toBe(false);
        expect(r2.has(zombieKey)).toBe(false);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });
});
