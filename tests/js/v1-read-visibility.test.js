'use strict';

// v1 read visibility during pending saves (item 165).
//
// v1 fetch/list read D1 without checking pending/committed. During a first save they
// could serve bytes written to the legacy R2 key before the row was committed, and
// during a legacy-row overwrite they paired newly written legacy-key bytes with the old
// row metadata. These tests back PROJECT_DB with real SQLite and pause R2 writes.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'V'.repeat(43);
const HASH = crypto.createHash('sha256').update(ID).digest('hex');
const BODY_OLD = new Uint8Array(7).fill(1);
const BODY_A = new Uint8Array(11).fill(2);
const BODY_B = new Uint8Array(17).fill(3);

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
            },
            delete: async (key) => {
                if (hooks.onDelete) await hooks.onDelete(key);
                r2.delete(key);
            },
            list: async () => ({ objects: [], truncated: false }),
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
const v1List = (id = ID) => req('/api/projects', { headers: { 'x-project-ids': id } });

const row = (db) => db.db.prepare(
    'SELECT name, size, pending, pending_name, committed, blob_key, pending_blob_key FROM projects WHERE id = ?'
).get(ID) ?? null;

async function bodyOf(res) {
    return Array.from(new Uint8Array(await res.arrayBuffer()));
}

function isSettled(promise) {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    return () => settled;
}

function armTokenPut(hooks, db) {
    const putGate = gate();
    let armed = true;
    hooks.onPut = async (key) => {
        if (!armed || !key.startsWith('projects/' + ID + '/')) return;
        armed = false;
        putGate.markStarted();
        await putGate.promise;
    };
    return putGate;
}

describe('v1 reads wait for pending saves and hide uncommitted rows', () => {
    test('fetch waits for a pending first save instead of serving uncommitted legacy-key bytes', async () => {
        const hooks = {};
        const { env, db, kv } = makeEnv(hooks);
        const putGate = armTokenPut(hooks, db);

        const saveP = handleV1(v1Save(BODY_A, 'first'), env);
        await putGate.started;
        expect(row(db).pending).toBe(1);
        expect(row(db).committed).toBe(0);

        const fetchP = handleV1(v1Fetch(), env);
        const listP = handleV1(v1List(), env);
        const fetchDone = isSettled(fetchP);
        const listDone = isSettled(listP);
        await new Promise((r) => setTimeout(r, 30));
        expect(fetchDone()).toBe(false);
        expect(listDone()).toBe(false);

        putGate.release();
        const [saveRes, fetchRes, listRes] = await Promise.all([saveP, fetchP, listP]);
        expect(saveRes.status).toBe(200);
        expect(fetchRes.status).toBe(200);
        expect(await bodyOf(fetchRes)).toEqual(Array.from(BODY_A));
        expect(fetchRes.headers.get('x-project-name')).toBe('first');
        const listed = await listRes.json();
        expect(listed.map((p) => ({ id: p.id, name: p.name, size: p.size })))
            .toEqual([{ id: ID, name: 'first', size: BODY_A.byteLength }]);
        expect(kv.size).toBe(1);
    });

    test('a committed=0 row left by a crashed save stays hidden despite orphan keys', async () => {
        // A process that died between claim and cleanup can leave committed=0, pending=0
        // metadata plus legacy blobs (newer code rolls these back; see
        // v1-failed-save-cleanup.test.js). Readers must never expose that state.
        const { env, db, kv, r2 } = makeEnv();
        db.db.prepare(
            `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, committed)
             VALUES (?, ?, ?, ?, '2026-12-17 18:00:00', '2026-12-17 18:00:00', 0, 0)`
        ).run(ID, 'failed', BODY_A.byteLength, ALICE);
        r2.set('projects/' + ID, BODY_A);
        r2.set(HASH, BODY_A);
        kv.set('proj:' + HASH, JSON.stringify({
            name: 'failed', size: BODY_A.byteLength, owner: ALICE, updatedAt: Date.now(),
        }));

        const fetchRes = await handleV1(v1Fetch(), env);
        expect(fetchRes.status).toBe(404);
        expect(await fetchRes.json()).toEqual({ error: 'not found' });
        const listRes = await handleV1(v1List(), env);
        expect(await listRes.json()).toEqual([]);
    });

    test('legacy-row overwrite: fetch/list wait and return new bytes with new metadata', async () => {
        const hooks = {};
        const { env, db, kv, r2 } = makeEnv(hooks);
        db.db.prepare(
            `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, committed, blob_key)
             VALUES (?, ?, ?, ?, '2026-12-17 18:00:00', '2026-12-17 18:00:00', 0, 1, NULL)`
        ).run(ID, 'legacy-old', BODY_OLD.byteLength, ALICE);
        r2.set('projects/' + ID, BODY_OLD);
        r2.set(HASH, BODY_OLD);
        kv.set('proj:' + HASH, JSON.stringify({
            name: 'legacy-old', size: BODY_OLD.byteLength, owner: ALICE, updatedAt: 1,
        }));
        const putGate = armTokenPut(hooks, db);

        const saveP = handleV1(v1Save(BODY_B, 'legacy-new'), env);
        await putGate.started;
        // New bytes stay only in the per-claim staging key until commit; the shared
        // legacy key keeps the committed old bytes while the row is pending.
        expect(r2.get('projects/' + ID)).toEqual(BODY_OLD);
        expect(r2.get(HASH)).toEqual(BODY_OLD);
        expect(row(db).pending).toBe(1);

        const fetchP = handleV1(v1Fetch(), env);
        const listP = handleV1(v1List(), env);
        const fetchDone = isSettled(fetchP);
        await new Promise((r) => setTimeout(r, 30));
        expect(fetchDone()).toBe(false);

        putGate.release();
        const [saveRes, fetchRes, listRes] = await Promise.all([saveP, fetchP, listP]);
        expect(saveRes.status).toBe(200);
        expect(fetchRes.status).toBe(200);
        expect(await bodyOf(fetchRes)).toEqual(Array.from(BODY_B));
        expect(fetchRes.headers.get('x-project-name')).toBe('legacy-new');
        const listed = await listRes.json();
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ id: ID, name: 'legacy-new', size: BODY_B.byteLength });
    });

    test('reads time out with 409/skip while a live pending claim exceeds the wait budget', async () => {
        const { env, db, r2 } = makeEnv();
        db.db.prepare(
            `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, pending_name, pending_size, committed, pending_at)
             VALUES (?, ?, ?, ?, '2026-12-17 18:00:00', '2026-12-17 18:00:00', 1, ?, ?, 1, ?)`
        ).run(ID, 'old', BODY_OLD.byteLength, ALICE, 'new', BODY_A.byteLength, Date.now());
        r2.set('projects/' + ID, BODY_A);

        const [fetchRes, listRes] = await Promise.all([
            handleV1(v1Fetch(), env),
            handleV1(v1List(), env),
        ]);
        expect(fetchRes.status).toBe(409);
        expect(await fetchRes.json()).toEqual({ error: 'save in progress, please retry' });
        expect(await listRes.json()).toEqual([]);
    }, 8000);
});
