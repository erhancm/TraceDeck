'use strict';

// v1 failed-save rollback (items 166, 167).
//
// A first v1 save that throws after claiming the D1 row used to release the claim and
// leave a committed=0, pending=0 ghost row (still summed into the owner storage quota)
// plus the legacy projects/<id> and hash blobs already written. Rollback now removes
// that uncommitted row and its blobs under the delete tombstone, fenced by pending_at so
// a stale rollback can never touch a newer claim.
//
// Item 167: the new bytes are staged only under the per-claim key and committed to D1
// first; the shared legacy keys are refreshed after commit. A failed overwrite at any
// point therefore leaves the old committed metadata and legacy bytes intact.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'W'.repeat(43);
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
            async run() { return db.run(sql, args); },
        };
    }

    run(sql, args) {
        const res = this.db.prepare(sql).run(...args);
        return { meta: { changes: Number(res.changes) } };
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
    if (hooks.failCommit) {
        const origPrepare = db.prepare.bind(db);
        db.prepare = (sql) => {
            if (sql.includes('committed = 1') && sql.includes('pending_at = ?')) {
                return { bind() { return { async run() { throw new Error('d1 commit failed'); } }; } };
            }
            return origPrepare(sql);
        };
    }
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
                r2.set(key, value);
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
    'SELECT name, size, pending, pending_name, pending_at, committed, blob_key, pending_blob_key FROM projects WHERE id = ?'
).get(ID) ?? null;

async function bodyOf(res) {
    return Array.from(new Uint8Array(await res.arrayBuffer()));
}

function isSettled(promise) {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    return () => settled;
}

describe('v1 failed-save cleanup', () => {
    test('failed first save removes the ghost row, legacy blobs and stale KV, and the id stays reusable', async () => {
        const hooks = {};
        const { env, db, kv, r2 } = makeEnv(hooks);
        hooks.onPut = async (key) => {
            if (key.startsWith('projects/' + ID + '/')) throw new Error('r2 write failed');
        };
        kv.set('proj:' + HASH, JSON.stringify({
            name: 'stale', size: BODY_OLD.byteLength, owner: ALICE, updatedAt: 1,
        }));

        const saveRes = await handleV1(v1Save(BODY_A, 'failed'), env);
        expect(saveRes.status).toBe(500);
        // Staging failed before commit; the rollback removes the ghost row and keys.
        expect(row(db)).toBeNull();
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        expect(db.db.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM projects').get().total).toBe(0);
        expect(await (await handleV1(v1List(), env)).json()).toEqual([]);

        // No leftover tombstone or claim blocks a retry of the same id.
        hooks.onPut = null;
        const retryRes = await handleV1(v1Save(BODY_B, 'retry'), env);
        expect(retryRes.status).toBe(200);
        expect(row(db)).toMatchObject({ name: 'retry', size: BODY_B.byteLength, committed: 1, pending: 0 });
        const fetchRes = await handleV1(v1Fetch(), env);
        expect(fetchRes.status).toBe(200);
        expect(await bodyOf(fetchRes)).toEqual(Array.from(BODY_B));
    });

    test('stale rollback cannot remove or release a newer claim that took over the row', async () => {
        const hooks = { failCommit: true };
        const { env, db, r2 } = makeEnv(hooks);
        const putGate = gate();
        let armed = true;
        hooks.onPut = async (key) => {
            if (!armed || !key.startsWith('projects/' + ID + '/')) return;
            armed = false;
            putGate.markStarted();
            await putGate.promise;
        };

        const saveP = handleV1(v1Save(BODY_A, 'first'), env);
        await putGate.started;
        const ourPendingKey = row(db).pending_blob_key;
        expect(r2.has(ourPendingKey)).toBe(false);

        // Simulate the lease expiring and a newer save claiming the same id while this
        // save is still writing its blob.
        const newAt = Date.now() + 60000;
        const newKey = 'projects/' + ID + '/newerclaim';
        db.db.prepare(
            'UPDATE projects SET pending_at = ?, pending_blob_key = ?, pending_size = ? WHERE id = ?'
        ).run(newAt, newKey, BODY_B.byteLength, ID);
        r2.set(newKey, BODY_B);

        putGate.release();
        const saveRes = await saveP;
        expect(saveRes.status).toBe(500);

        const after = row(db);
        expect(after).toMatchObject({ pending: 1, pending_at: newAt, pending_blob_key: newKey });
        expect(r2.has(newKey)).toBe(true);
        expect(r2.has(ourPendingKey)).toBe(false);
    });

    test('failed overwrite keeps the committed metadata and blobs and releases pending', async () => {
        const hooks = {};
        const { env, db, kv, r2 } = makeEnv(hooks);
        db.db.prepare(
            `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, committed, blob_key)
             VALUES (?, ?, ?, ?, '2026-12-17 18:00:00', '2026-12-17 18:00:00', 0, 1, NULL)`
        ).run(ID, 'old', BODY_OLD.byteLength, ALICE);
        r2.set('projects/' + ID, BODY_OLD);
        r2.set(HASH, BODY_OLD);
        kv.set('proj:' + HASH, JSON.stringify({
            name: 'old', size: BODY_OLD.byteLength, owner: ALICE, updatedAt: 1,
        }));
        hooks.onPut = async () => { throw new Error('r2 write failed'); };

        const saveRes = await handleV1(v1Save(BODY_A, 'new'), env);
        expect(saveRes.status).toBe(500);
        expect(row(db)).toMatchObject({
            name: 'old', size: BODY_OLD.byteLength, committed: 1, pending: 0,
            pending_at: null, pending_blob_key: null,
        });
        expect(r2.get('projects/' + ID)).toEqual(BODY_OLD);
        expect(r2.get(HASH)).toEqual(BODY_OLD);
        const fetchRes = await handleV1(v1Fetch(), env);
        expect(fetchRes.status).toBe(200);
        expect(await bodyOf(fetchRes)).toEqual(Array.from(BODY_OLD));
        expect(fetchRes.headers.get('x-project-name')).toBe('old');
    });

    test('failed overwrite at commit keeps old metadata and legacy bytes, drops staged blob', async () => {
        const hooks = { failCommit: true };
        const { env, db, kv, r2 } = makeEnv(hooks);
        db.db.prepare(
            `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, committed, blob_key)
             VALUES (?, ?, ?, ?, '2026-12-17 18:00:00', '2026-12-17 18:00:00', 0, 1, NULL)`
        ).run(ID, 'old', BODY_OLD.byteLength, ALICE);
        r2.set('projects/' + ID, BODY_OLD);
        r2.set(HASH, BODY_OLD);
        kv.set('proj:' + HASH, JSON.stringify({
            name: 'old', size: BODY_OLD.byteLength, owner: ALICE, updatedAt: 1,
        }));

        const saveRes = await handleV1(v1Save(BODY_A, 'new'), env);
        expect(saveRes.status).toBe(500);
        // The staged blob was the only write before the failed commit; it is removed.
        expect(row(db)).toMatchObject({
            name: 'old', size: BODY_OLD.byteLength, committed: 1, pending: 0,
            pending_at: null, pending_blob_key: null,
        });
        expect(r2.get('projects/' + ID)).toEqual(BODY_OLD);
        expect(r2.get(HASH)).toEqual(BODY_OLD);
        expect(r2.size).toBe(2);
        const fetchRes = await handleV1(v1Fetch(), env);
        expect(fetchRes.status).toBe(200);
        expect(await bodyOf(fetchRes)).toEqual(Array.from(BODY_OLD));
        expect(fetchRes.headers.get('x-project-name')).toBe('old');
    });
});
