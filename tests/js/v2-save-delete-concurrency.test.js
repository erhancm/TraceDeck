'use strict';

// v2 deleteProject racing a same-id save (item 158).
//
// The old delete removed the D1 row, then cleaned R2/KV. A save that had already claimed
// the row could write its blobs after that cleanup (orphan R2 objects), and a claim
// arriving after the row delete could recreate the project while the delete's blob
// cleanup then removed its blob (resurrected row with no blob). These tests back
// PROJECT_DB with real SQLite and pause either the save's R2 put or the delete's R2
// cleanup so both sides overlap deterministically.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const BLOB = new Uint8Array(12).fill(1);
const ID = 'S'.repeat(43);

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
        },
    };
    return { env, db, kv, r2 };
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    h.set('x-dev-user', ALICE);
    return new Request(ORIGIN + path, { method, headers: h, body });
}

function postProject(id = ID) {
    return req('/api/v2/projects', {
        method: 'POST',
        headers: {
            'x-project-id': id,
            'x-project-name': encodeURIComponent('Plan'),
        },
        body: BLOB,
    });
}

const projectRow = (db, id) =>
    db.db.prepare('SELECT owner, pending FROM projects WHERE id = ?').get(id) ?? null;
const tombstoneCount = (db) => db.db.prepare('SELECT COUNT(*) AS n FROM project_tombstones').get().n;

async function waitFor(fn, label, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error('timed out waiting for ' + label);
}

describe('v2 deleteProject vs concurrent same-id save', () => {
    test('save that claimed before delete completes its blob writes before cleanup; nothing orphaned', async () => {
        const putGate = gate();
        let gated = false;
        const { env, db, r2, kv } = makeEnv({
            onPut: async () => {
                if (gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });

        const saveP = handleV1(postProject(), env);
        await putGate.started;

        const delP = handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env);
        // Delete must notice the in-flight save (pending=1) and wait instead of deleting.
        await waitFor(() => db.queries.some(q => q.startsWith('SELECT pending FROM projects')), 'delete drain poll');
        putGate.release();

        const [saveRes, delRes] = await Promise.all([saveP, delP]);
        expect(saveRes.status).toBe(200);
        expect(delRes.status).toBe(200);

        expect(projectRow(db, ID)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('save arriving while delete is cleaning up is refused; no resurrected row or missing blob', async () => {
        const delGate = gate();
        let gated = false;
        let armed = false;
        const { env, db, r2, kv } = makeEnv({
            onDelete: async () => {
                if (!armed || gated) return;
                gated = true;
                delGate.markStarted();
                await delGate.promise;
            },
        });

        expect((await handleV1(postProject(), env)).status).toBe(200);
        expect(r2.size).toBe(1);
        armed = true;

        // Delete has removed the row and is paused in R2 cleanup (tombstone still set).
        const delP = handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env);
        await delGate.started;

        const saveRes = await handleV1(postProject(), env);
        expect(saveRes.status).toBe(409);
        await expect(saveRes.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        // The refused save wrote no row/blob and did not recreate the project.
        expect(projectRow(db, ID)).toBeNull();
        expect(r2.size).toBe(1); // only the original blob, still awaiting delete cleanup

        delGate.release();
        expect((await delP).status).toBe(200);
        expect(projectRow(db, ID)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
    });

    test('R2 put failure releases the in-flight marker and removes the failed new row; delete does not wait', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let failPut = true;
        const { env, db, r2 } = makeEnv({
            onPut: async () => { if (failPut) { failPut = false; throw new Error('injected R2 put failure'); } },
        });

        const saveRes = await handleV1(postProject(), env);
        expect(saveRes.status).toBe(500);
        // A failed first save no longer leaves a hidden/phantom row behind.
        expect(projectRow(db, ID)).toBeNull();
        expect(r2.size).toBe(0);

        const t0 = Date.now();
        const delRes = await handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env);
        expect(delRes.status).toBe(404);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(projectRow(db, ID)).toBeNull();
        expect(r2.size).toBe(0);
        expect(tombstoneCount(db)).toBe(0);
        spy.mockRestore();
    });

    test('a fresh save with the same id succeeds after the delete fully completes', async () => {
        const { env, db, r2 } = makeEnv();
        expect((await handleV1(postProject(), env)).status).toBe(200);
        expect((await handleV1(req('/api/v2/projects/' + ID, { method: 'DELETE' }), env)).status).toBe(200);
        expect(tombstoneCount(db)).toBe(0);

        const again = await handleV1(postProject(), env);
        expect(again.status).toBe(200);
        expect(projectRow(db, ID)).toBeTruthy();
        expect(r2.size).toBe(1);
    });
});
