'use strict';

// v2 stale pending recovery (item 161).
//
// `pending` is set to 1 when a save claims the row and cleared when its blob writes
// commit. A worker that dies mid-save left pending=1 forever: same-id saves and
// downloads waited 2 s and then answered 409, and delete sat out its 15 s drain window.
// Claims now carry a pending_at lease timestamp; claim, download and delete paths expire
// stale claims, and commit/rollback only apply while the claim's timestamp still matches
// so a late zombie save cannot clobber recovered metadata.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'S'.repeat(43);
const ID_B = 'T'.repeat(43);
const BODY_A = new Uint8Array(11).fill(1);
const BODY_B = new Uint8Array(23).fill(2);
const hashOf = (id) => crypto.createHash('sha256').update(id).digest('hex');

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
    }

    prepare(sql) {
        const db = this;
        let args = [];
        return {
            bind(...bound) { args = bound; return this; },
            async all() { return { results: db.db.prepare(sql).all(...args) }; },
            async first() { return db.db.prepare(sql).get(...args) ?? null; },
            async run() {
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
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '4096',
        MAX_OWNER_STORAGE_BYTES: String(hooks.maxOwnerBytes || 100000),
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
            },
            delete: async (key) => { r2.delete(key); },
        },
    };
    return { env, db, kv, r2 };
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    h.set('x-dev-user', ALICE);
    return new Request(ORIGIN + path, { method, headers: h, body });
}

function postProject(body, name, id = ID) {
    return req('/api/v2/projects', {
        method: 'POST',
        headers: { 'x-project-id': id, 'x-project-name': encodeURIComponent(name) },
        body,
    });
}

const row = (db, id = ID) =>
    db.db.prepare('SELECT name, size, pending, pending_name, pending_size, committed, pending_at, blob_key FROM projects WHERE id = ?').get(id) ?? null;
const listAll = async (env) => {
    const res = await handleV1(req('/api/v2/projects?folder=all'), env);
    expect(res.status).toBe(200);
    return (await res.json()).projects;
};
const tombstoneCount = (db) => db.db.prepare('SELECT COUNT(*) AS n FROM project_tombstones').get().n;

function seedStaleCommitted(db, pendingAt = 0) {
    db.db.prepare(
        `UPDATE projects SET pending = 1, pending_name = 'Beta', pending_folder_id = NULL,
         pending_size = ?, pending_at = ? WHERE id = ?`
    ).run(BODY_B.byteLength, pendingAt, ID);
}

function seedStaleUncommitted(db, r2, kv, id = ID, pendingAt = 0) {
    db.db.prepare(
        `INSERT INTO projects (id, name, folder_id, size, owner, pending, committed,
         pending_name, pending_size, pending_at)
         VALUES (?, 'Placeholder', NULL, 0, ?, 1, 0, 'Ghost', ?, ?)`
    ).run(id, ALICE, BODY_B.byteLength, pendingAt);
    r2.set('projects/' + id, new Uint8Array(BODY_B));
    r2.set(hashOf(id), new Uint8Array(BODY_B));
    kv.set('proj:' + hashOf(id), '{"name":"Ghost"}');
}

describe('v2 stale pending recovery', () => {
    test('download expires a stale overwrite claim and returns the committed version', async () => {
        const { env, db, r2 } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        seedStaleCommitted(db);

        const res = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(res.status).toBe(200);
        expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(BODY_A));
        expect(row(db)).toMatchObject({
            name: 'Alpha', size: BODY_A.byteLength, pending: 0,
            pending_name: null, pending_size: null, pending_at: null,
        });
        expect((await listAll(env))[0]).toMatchObject({ name: 'Alpha', size: BODY_A.byteLength });
        expect(r2.size).toBe(1);
    });

    test('download expires a stale uncommitted claim, returning 404 and cleaning staged blobs', async () => {
        const { env, db, r2, kv } = makeEnv();
        seedStaleUncommitted(db, r2, kv);

        const res = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(res.status).toBe(404);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
        expect(await listAll(env)).toEqual([]);
    });

    test('next save claims through a stale overwrite claim instead of waiting and answering 409', async () => {
        const { env, db } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        seedStaleCommitted(db);

        const t0 = Date.now();
        const res = await handleV1(postProject(BODY_B, 'Gamma'), env);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1000);

        const r = row(db);
        expect(r).toMatchObject({
            name: 'Gamma', size: BODY_B.byteLength, pending: 0,
            pending_name: null, pending_size: null, pending_at: null,
        });
        expect((await listAll(env))[0]).toMatchObject({ name: 'Gamma', size: BODY_B.byteLength });
    });

    test('next save claims through a stale uncommitted claim and replaces its staged blobs', async () => {
        const { env, db, r2, kv } = makeEnv();
        seedStaleUncommitted(db, r2, kv);

        const t0 = Date.now();
        const res = await handleV1(postProject(BODY_A, 'Fresh'), env);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1000);

        expect(row(db)).toMatchObject({ name: 'Fresh', size: BODY_A.byteLength, pending: 0, committed: 1 });
        expect(Array.from(r2.get(row(db).blob_key))).toEqual(Array.from(BODY_A));
        expect(tombstoneCount(db)).toBe(0);
        expect((await listAll(env))[0]).toMatchObject({ name: 'Fresh' });
    });

    test('a fresh pending claim is still respected: download waits and answers 409', async () => {
        const { env, db } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        // Lease still has ~115 s left: not stale.
        seedStaleCommitted(db, Date.now() - 5000);

        const t0 = Date.now();
        const res = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toEqual({ error: 'save in progress, please retry' });
        expect(Date.now() - t0).toBeGreaterThanOrEqual(1500);
        expect(row(db)).toMatchObject({ pending: 1, name: 'Alpha', pending_name: 'Beta' });
    }, 10000);

    test('delete skips the drain wait for a stale claim and removes row and blobs', async () => {
        const { env, db, r2, kv } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        seedStaleCommitted(db);

        const t0 = Date.now();
        const res = await handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('a late zombie save whose lease was recovered cannot overwrite the recovered row', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env, db, r2 } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        armed = true;

        const zombie = handleV1(postProject(BODY_B, 'Beta'), env);
        await putGate.started;
        expect(row(db)).toMatchObject({ pending: 1, pending_name: 'Beta' });

        // Its lease expires; a reader recovers the committed Alpha version.
        db.db.prepare('UPDATE projects SET pending_at = 0 WHERE id = ?').run(ID);
        const got = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(got.status).toBe(200);
        expect(row(db)).toMatchObject({ pending: 0, name: 'Alpha', size: BODY_A.byteLength });

        // Zombie wakes and tries to commit: fenced by the timestamp mismatch.
        putGate.release();
        const res = await zombie;
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        expect(row(db)).toMatchObject({
            pending: 0, name: 'Alpha', size: BODY_A.byteLength, pending_name: null,
        });
        // Its delayed put landed on its own claim key and was cleaned up: the recovered
        // blob is still the committed Alpha bytes, not the zombie's Beta bytes.
        expect(Array.from(r2.get(row(db).blob_key))).toEqual(Array.from(BODY_A));
        expect(r2.size).toBe(1);
        const listed = await listAll(env);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ name: 'Alpha', size: BODY_A.byteLength });
    }, 10000);

    test('a late zombie save cannot orphan its blob after delete cleanup', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env, db, r2, kv } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        armed = true;

        const zombie = handleV1(postProject(BODY_B, 'Beta'), env);
        await putGate.started;
        db.db.prepare('UPDATE projects SET pending_at = 0 WHERE id = ?').run(ID);

        // Delete removes the row and its committed blob while the zombie is paused before
        // writing its own key.
        const del = await handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env);
        expect(del.status).toBe(200);
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);

        // The zombie wakes after cleanup, writes only its private key, then its fenced
        // commit fails and it removes that key: no resurrected row and no orphan blob.
        putGate.release();
        const res = await zombie;
        expect(res.status).toBe(409);
        await expect(res.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(await listAll(env)).toEqual([]);
    }, 10000);

    test('a stale claim on one project does not affect a healthy other project', async () => {
        const { env, db } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha', ID_B), env)).status).toBe(200);
        expect((await handleV1(postProject(BODY_A, 'Other'), env)).status).toBe(200);
        seedStaleCommitted(db);

        const saveOther = await handleV1(postProject(BODY_B, 'Other2', ID_B), env);
        expect(saveOther.status).toBe(200);
        expect(row(db, ID_B)).toMatchObject({ name: 'Other2', pending: 0 });
        expect(row(db, ID)).toMatchObject({ name: 'Other', pending: 1, pending_name: 'Beta' });

        const got = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(got.status).toBe(200);
        expect(Array.from(new Uint8Array(await got.arrayBuffer()))).toEqual(Array.from(BODY_A));
    });

    test('a committed claim with a missing or corrupt pending_at lease still recovers', async () => {
        for (const badStamp of [null, 'not-a-timestamp', Date.now() + 10 * 365 * 24 * 3600 * 1000]) {
            const { env, db } = makeEnv();
            expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
            seedStaleCommitted(db, badStamp);

            const res = await handleV1(req('/api/v2/projects/' + ID), env);
            expect(res.status).toBe(200);
            expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(BODY_A));
            expect(row(db)).toMatchObject({
                name: 'Alpha', size: BODY_A.byteLength, pending: 0,
                pending_name: null, pending_size: null, pending_at: null,
            });
        }
    });

    test('an uncommitted claim with a missing pending_at lease is cleaned up instead of hidden forever', async () => {
        for (const badStamp of [null, 'not-a-timestamp']) {
            const { env, db, r2, kv } = makeEnv();
            seedStaleUncommitted(db, r2, kv);
            db.db.prepare('UPDATE projects SET pending_at = ? WHERE id = ?').run(badStamp, ID);

            const res = await handleV1(req('/api/v2/projects/' + ID), env);
            expect(res.status).toBe(404);
            expect(row(db)).toBeNull();
            expect(r2.size).toBe(0);
            expect(kv.size).toBe(0);
            expect(tombstoneCount(db)).toBe(0);
            expect(await listAll(env)).toEqual([]);
        }
    });

    test('a save claims through a corrupt pending_at lease without waiting', async () => {
        const { env, db } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        db.db.prepare('UPDATE projects SET pending = 1, pending_at = NULL WHERE id = ?').run(ID);

        const t0 = Date.now();
        const res = await handleV1(postProject(BODY_B, 'Gamma'), env);
        expect(res.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(row(db)).toMatchObject({
            name: 'Gamma', size: BODY_B.byteLength, pending: 0, pending_at: null,
        });
    });
});
