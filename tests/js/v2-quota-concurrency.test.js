'use strict';

// v2 per-owner storage quota under concurrency (item 155).
//
// The quota pre-check in createProject() is a separate SELECT SUM(size) followed by the
// row write. Two uploads with different ids can both pass that pre-check before either
// row exists, so enforcing the cap only there lets the owner exceed MAX_OWNER_STORAGE_BYTES.
//
// This file backs PROJECT_DB with real SQLite (node:sqlite) and pauses two concurrent
// INSERT statements at a barrier, so both requests provably pass the pre-check first and
// only the atomic quota guard inside the claim statement decides the winner. The SQL is
// validated by SQLite itself rather than by a hand-written fake.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const ORIGIN = 'https://share.example.com';
const ID_A = 'A'.repeat(23) + 'a';
const ID_B = 'B'.repeat(23) + 'b';
const BLOB_A = new Uint8Array(12).fill(1);
const BLOB_B = new Uint8Array(12).fill(2);

// ─── D1-compatible adapter over a real in-memory SQLite database ────────────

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
        this.beforeRun = null;
        this.inserts = 0;
    }

    prepare(sql) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        const stmt = {
            bind(...bound) { args = bound; return stmt; },
            async all() { return { results: db.db.prepare(sql).all(...args) }; },
            async first() { return db.db.prepare(sql).get(...args) ?? null; },
            async run() {
                if (db.beforeRun) await db.beforeRun(norm);
                const res = db.db.prepare(sql).run(...args);
                return { meta: { changes: Number(res.changes) } };
            },
        };
        return stmt;
    }
}

// Hold every INSERT INTO projects until `want` of them are waiting, so the competing
// uploads are released together after both already evaluated the pre-check.
function pauseInsertsUntilAllArrive(db, want) {
    let waiting = [];
    db.beforeRun = async (sql) => {
        if (!sql.startsWith('INSERT INTO projects') || db.released) return;
        await new Promise((resolve) => {
            waiting.push(resolve);
            if (waiting.length === want) {
                db.released = true;
                const all = waiting;
                waiting = [];
                all.forEach((r) => r());
            }
        });
    };
}

function makeEnv({ maxOwnerBytes = 20, maxSnapshotBytes = 4096 } = {}) {
    const db = new SqliteD1();
    const kv = new Map();
    const r2 = new Map();
    const r2Puts = [];
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: String(maxSnapshotBytes),
        MAX_OWNER_STORAGE_BYTES: String(maxOwnerBytes),
        PROJECT_DB: db,
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key) : null),
            put: async (key, value) => { kv.set(key, value); },
            delete: async (key) => { kv.delete(key); },
        },
        SNAP_R2: {
            get: async (key) => (r2.has(key) ? { body: r2.get(key) } : null),
            put: async (key, value) => { r2Puts.push(key); r2.set(key, new Uint8Array(value)); },
            delete: async (key) => { r2.delete(key); },
        },
    };
    return { env, db, kv, r2, r2Puts };
}

function postProject(id, { as = ALICE, blob = BLOB_A, name = 'Plan' } = {}) {
    return new Request(ORIGIN + '/api/v2/projects', {
        method: 'POST',
        headers: {
            'x-dev-user': as,
            'x-project-id': id,
            'x-project-name': encodeURIComponent(name),
        },
        body: blob,
    });
}

const totalFor = (db, owner) =>
    db.db.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM projects WHERE owner = ?').get(owner).total;

// ─── quota race ─────────────────────────────────────────────────────────────

describe('v2 createProject — per-owner quota under concurrency', () => {
    test('two simultaneous different-id uploads cannot jointly exceed the owner quota', async () => {
        const { env, db, kv, r2Puts } = makeEnv({ maxOwnerBytes: 20 });
        pauseInsertsUntilAllArrive(db, 2);

        const [resA, resB] = await Promise.all([
            handleV1(postProject(ID_A, { blob: BLOB_A }), env),
            handleV1(postProject(ID_B, { blob: BLOB_B }), env),
        ]);

        const results = [
            { id: ID_A, res: resA },
            { id: ID_B, res: resB },
        ];
        const winner = results.find((r) => r.res.status === 200);
        const loser = results.find((r) => r.res.status !== 200);
        expect(winner).toBeTruthy();
        expect(winner.res.status).toBe(200);
        expect(loser.res.status).toBe(413);
        await expect(loser.res.json()).resolves.toMatchObject({
            error: 'storage quota exceeded',
            size: 12,
            currentTotal: 12,
            maxOwnerBytes: 20,
        });

        // The stored total stays within the cap and only the winner's row exists.
        expect(totalFor(db, ALICE)).toBe(12);
        const rows = db.db.prepare('SELECT id FROM projects WHERE owner = ?').all(ALICE);
        expect(rows.map((r) => r.id)).toEqual([winner.id]);

        // The refused upload wrote no R2 blob and no legacy KV metadata: one winner,
        // one staging-then-live R2 blob and one KV entry.
        expect(r2Puts).toHaveLength(1);
        expect(kv.size).toBe(1);
    });

    test('a sequential over-quota upload is refused and leaves no partial state', async () => {
        const { env, db, kv, r2Puts } = makeEnv({ maxOwnerBytes: 20 });

        const first = await handleV1(postProject(ID_A, { blob: BLOB_A }), env);
        expect(first.status).toBe(200);

        const second = await handleV1(postProject(ID_B, { blob: BLOB_B }), env);
        expect(second.status).toBe(413);
        await expect(second.json()).resolves.toMatchObject({
            error: 'storage quota exceeded',
            size: 12,
            currentTotal: 12,
            maxOwnerBytes: 20,
        });

        expect(totalFor(db, ALICE)).toBe(12);
        expect(r2Puts).toHaveLength(1);
        expect(kv.size).toBe(1);
    });

    test('overwriting the same id excludes its old bytes and is capped at the quota', async () => {
        const { env, db } = makeEnv({ maxOwnerBytes: 20 });
        expect((await handleV1(postProject(ID_A, { blob: BLOB_A }), env)).status).toBe(200);

        // 20 bytes replaces the 12-byte blob: sum excludes the old row, so it fits.
        const grow = await handleV1(postProject(ID_A, { blob: new Uint8Array(20).fill(3) }), env);
        expect(grow.status).toBe(200);
        expect(totalFor(db, ALICE)).toBe(20);

        // 21 bytes exceeds the 20-byte quota even though it replaces the only project.
        const tooBig = await handleV1(postProject(ID_A, { blob: new Uint8Array(21).fill(4) }), env);
        expect(tooBig.status).toBe(413);
        await expect(tooBig.json()).resolves.toMatchObject({
            error: 'storage quota exceeded',
            size: 21,
            currentTotal: 0,
            maxOwnerBytes: 20,
        });
        expect(totalFor(db, ALICE)).toBe(20);
    });

    test('a racing upload cannot exceed the quota of a different owner owning the same id', async () => {
        const { env, db } = makeEnv({ maxOwnerBytes: 20 });
        expect((await handleV1(postProject(ID_A, { as: ALICE, blob: BLOB_A }), env)).status).toBe(200);

        // Bob tries to overwrite Alice's id with bytes that fit his own quota: still 404.
        const bob = await handleV1(postProject(ID_A, { as: BOB, blob: BLOB_B }), env);
        expect(bob.status).toBe(404);

        // Alice can still overwrite her own row; the quota excludes her old 12 bytes.
        const alice = await handleV1(postProject(ID_A, { as: ALICE, blob: new Uint8Array(18).fill(5) }), env);
        expect(alice.status).toBe(200);
        expect(totalFor(db, ALICE)).toBe(18);
        expect(totalFor(db, BOB)).toBe(0);
    });
});
