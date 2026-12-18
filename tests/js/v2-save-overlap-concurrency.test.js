'use strict';

// v2 concurrent same-id double-save (item 159).
//
// Old save path: two overlapping saves of the same id each claimed the row (the upsert
// bumped pending but allowed the write) and then wrote both R2 keys. Interleaved puts
// could leave the row metadata from the later claim paired with blob bytes from the
// earlier save, and new/legacy keys holding different bodies. The new claim only succeeds
// when pending = 0, so a second save waits for the first to finish its blob writes.
// Tests back PROJECT_DB with real SQLite and pause the first save's R2 put.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'O'.repeat(43);
const BODY_A = new Uint8Array(11).fill(1);
const BODY_B = new Uint8Array(23).fill(2);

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
    const puts = [];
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
                puts.push({ key, first: value[0], length: value.byteLength });
                r2.set(key, new Uint8Array(value));
            },
            delete: async (key) => {
                if (hooks.onDelete) await hooks.onDelete(key);
                r2.delete(key);
            },
        },
    };
    return { env, db, kv, r2, puts };
}

function postProject(body, name) {
    const h = new Headers({
        'x-dev-user': ALICE,
        'x-project-id': ID,
        'x-project-name': encodeURIComponent(name),
    });
    return new Request(ORIGIN + '/api/v2/projects', { method: 'POST', headers: h, body });
}

const projectRow = (db) =>
    db.db.prepare('SELECT name, size, pending, blob_key FROM projects WHERE id = ?').get(ID) ?? null;

async function waitFor(fn, label, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error('timed out waiting for ' + label);
}

describe('v2 concurrent same-id double-save', () => {
    test('second save waits for the first blob writes; final row and keys agree', async () => {
        const putGate = gate();
        let gated = false;
        const { env, db, r2, puts } = makeEnv({
            onPut: async (key) => {
                if (gated) return;
                // Pause the very first R2 put of save A, before either key is written.
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });

        const saveA = handleV1(postProject(BODY_A, 'Alpha'), env);
        await putGate.started;

        // Save B arrives while A is paused mid-write. Old code claimed and wrote right
        // away, interleaving puts with A; new code waits for pending to drain.
        const saveB = handleV1(postProject(BODY_B, 'Beta'), env);
        await new Promise((r) => setTimeout(r, 60));
        expect(puts.length).toBe(0);
        expect(projectRow(db)).toMatchObject({ name: 'Alpha', pending: 1 });

        putGate.release();
        const [resA, resB] = await Promise.all([saveA, saveB]);
        expect(resA.status).toBe(200);
        expect(resB.status).toBe(200);

        // Final state is entirely save B (the later claim): row metadata, size and the
        // live R2 blob all come from B, and A's put finished before B's began.
        expect(projectRow(db)).toMatchObject({ name: 'Beta', size: BODY_B.byteLength, pending: 0 });
        expect(puts.map((p) => p.first)).toEqual([1, 2]);
        expect(Array.from(r2.get(projectRow(db).blob_key))).toEqual(Array.from(BODY_B));
        expect(r2.size).toBe(1);
    });

    test('a save stuck past the wait budget is refused with 409; the first save stays intact', async () => {
        const putGate = gate();
        let gated = false;
        const { env, db, r2, puts } = makeEnv({
            onPut: async () => {
                if (gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });

        const saveA = handleV1(postProject(BODY_A, 'Alpha'), env);
        await putGate.started;

        const resB = await handleV1(postProject(BODY_B, 'Beta'), env);
        expect(resB.status).toBe(409);
        await expect(resB.json()).resolves.toEqual({ error: 'save conflict, please retry' });
        // B wrote nothing; A still owns the row and will finish once its put is released.
        expect(puts.length).toBe(0);
        expect(projectRow(db)).toMatchObject({ name: 'Alpha', pending: 1 });

        putGate.release();
        expect((await saveA).status).toBe(200);
        expect(projectRow(db)).toMatchObject({ name: 'Alpha', size: BODY_A.byteLength, pending: 0 });
        expect(Array.from(r2.get(projectRow(db).blob_key))).toEqual(Array.from(BODY_A));
        expect(r2.size).toBe(1);
    });

    test('sequential saves after the overlap still succeed and replace the live blob', async () => {
        const { env, db, r2 } = makeEnv();
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        const res = await handleV1(postProject(BODY_B, 'Beta'), env);
        expect(res.status).toBe(200);
        expect(projectRow(db)).toMatchObject({ name: 'Beta', size: BODY_B.byteLength, pending: 0 });
        expect(Array.from(r2.get(projectRow(db).blob_key))).toEqual(Array.from(BODY_B));
        expect(r2.size).toBe(1);
    });
});
