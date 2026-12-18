'use strict';

// v1/v2 blob-key interoperability + bounded staging-key sweep (item 163).
//
// v2 saves store bytes under a private per-claim key recorded in projects.blob_key; v1
// stores under the shared projects/<id> + sha256(id) keys and clears blob_key. These
// tests run both API versions against one real-SQLite D1 row and one R2 map to prove
// each side reads/deletes/overwrites the other's data and leaves no orphan blobs.

let handleV1;
let sweepStagingKeys;
let STAGING_SWEEP_MAX_KEYS;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
    ({ sweepStagingKeys, STAGING_SWEEP_MAX_KEYS } = await import('../../server/src/lib/staging-keys.js'));
});

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'S'.repeat(43);
const BODY_A = new Uint8Array(11).fill(1);
const BODY_B = new Uint8Array(17).fill(2);
const BODY_C = new Uint8Array(23).fill(3);
const BODY_D = new Uint8Array(29).fill(4);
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

function makeEnv() {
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
                r2.set(key, new Uint8Array(value));
                uploadedAt.set(key, new Date());
            },
            delete: async (key) => { r2.delete(key); uploadedAt.delete(key); },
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
    return { env, db, kv, r2, uploadedAt };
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

const row = (db, id = ID) =>
    db.db.prepare('SELECT name, size, blob_key, pending_blob_key, pending, committed FROM projects WHERE id = ?').get(id) ?? null;

async function bodyOf(res) {
    return Array.from(new Uint8Array(await res.arrayBuffer()));
}

function seedStagingKey(r2, uploadedAt, key, uploadedMs) {
    r2.set(key, new Uint8Array([9, 9]));
    uploadedAt.set(key, new Date(uploadedMs));
}

describe('v1/v2 blob-key interoperability', () => {
    test('v1 fetch and delete work on a v2-saved project; delete removes the per-claim blob', async () => {
        const { env, db, kv, r2 } = makeEnv();
        expect((await handleV1(v2Save(BODY_A, 'Alpha'), env)).status).toBe(200);
        const blobKey = row(db).blob_key;
        expect(blobKey).toMatch(new RegExp('^projects/' + ID + '/'));
        expect(r2.has(blobKey)).toBe(true);

        const got = await handleV1(v1Fetch(), env);
        expect(got.status).toBe(200);
        expect(await bodyOf(got)).toEqual(Array.from(BODY_A));

        const del = await handleV1(v1Delete(), env);
        expect(del.status).toBe(200);
        expect(row(db)).toBeNull();
        expect(r2.has(blobKey)).toBe(false);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
    });

    test('v1 save is read by v2; v1 overwrite replaces and deletes the v2 per-claim blob; v2 reads the new bytes', async () => {
        const { env, db, r2 } = makeEnv();
        expect((await handleV1(v1Save(BODY_A, 'from-v1'), env)).status).toBe(200);
        const v1FirstKey = row(db).blob_key;
        expect(v1FirstKey).toMatch(new RegExp('^projects/' + ID + '/'));
        expect(r2.has(v1FirstKey)).toBe(true);
        expect(r2.has('projects/' + ID)).toBe(true);
        expect(r2.has(hashOf(ID))).toBe(true);

        const v2a = await handleV1(v2Fetch(), env);
        expect(v2a.status).toBe(200);
        expect(await bodyOf(v2a)).toEqual(Array.from(BODY_A));

        expect((await handleV1(v2Save(BODY_B, 'from-v2'), env)).status).toBe(200);
        const v2BlobKey = row(db).blob_key;
        expect(v2BlobKey).toMatch(new RegExp('^projects/' + ID + '/'));
        expect(r2.has(v2BlobKey)).toBe(true);

        expect((await handleV1(v1Save(BODY_C, 'overwrite-v1'), env)).status).toBe(200);
        const r = row(db);
        expect(r.blob_key).toMatch(new RegExp('^projects/' + ID + '/'));
        expect(r.blob_key).not.toBe(v2BlobKey);
        expect(r.blob_key).not.toBe(v1FirstKey);
        expect(r.pending_blob_key).toBeNull();
        expect(r.name).toBe('overwrite-v1');
        expect(r.size).toBe(BODY_C.byteLength);
        expect(r2.has(v2BlobKey)).toBe(false);
        expect(r2.has(v1FirstKey)).toBe(false);
        expect(r2.get(r.blob_key)).toEqual(BODY_C);
        expect(r2.has('projects/' + ID)).toBe(true);
        expect(r2.has(hashOf(ID))).toBe(true);

        const v2c = await handleV1(v2Fetch(), env);
        expect(v2c.status).toBe(200);
        expect(await bodyOf(v2c)).toEqual(Array.from(BODY_C));

        expect((await handleV1(v2Save(BODY_D, 'v2-again'), env)).status).toBe(200);
        const v2d = await handleV1(v2Fetch(), env);
        expect(v2d.status).toBe(200);
        expect(await bodyOf(v2d)).toEqual(Array.from(BODY_D));
        expect(r2.has(r.blob_key)).toBe(false);
        expect(r2.has('projects/' + ID)).toBe(false);
        expect(r2.has(hashOf(ID))).toBe(false);
    });

    test('v1 delete sweeps unreferenced staging keys once the tombstone drains pending claims', async () => {
        const { env, r2, uploadedAt } = makeEnv();
        expect((await handleV1(v2Save(BODY_A, 'Alpha'), env)).status).toBe(200);
        const orphanOld = 'projects/' + ID + '/old-orphan';
        const fresh = 'projects/' + ID + '/fresh-claim';
        seedStagingKey(r2, uploadedAt, orphanOld, Date.now() - 10 * 60 * 1000);
        seedStagingKey(r2, uploadedAt, fresh, Date.now());

        expect((await handleV1(v1Delete(), env)).status).toBe(200);
        expect(r2.has(orphanOld)).toBe(false);
        // Both keys are unreferenced by any pending claim (the row is drained under the
        // tombstone), so v1 delete can now clean them instead of leaking fresh orphans.
        expect(r2.has(fresh)).toBe(false);
    });

    test('v2 delete sweeps all orphan staging keys under the deleted project prefix', async () => {
        const { env, r2, uploadedAt } = makeEnv();
        expect((await handleV1(v2Save(BODY_A, 'Alpha'), env)).status).toBe(200);
        seedStagingKey(r2, uploadedAt, 'projects/' + ID + '/dead-1', Date.now() - 60000);
        seedStagingKey(r2, uploadedAt, 'projects/' + ID + '/dead-2', Date.now());

        expect((await handleV1(v2Delete(), env)).status).toBe(200);
        expect(r2.size).toBe(0);
    });
});

describe('bounded staging-key sweep helper', () => {
    test('respects maxKeys, keep, prefix and olderThan filters', async () => {
        const store = new Map([
            ['projects/' + ID + '/keep', { body: 1, uploaded: new Date(Date.now() - 10000) }],
            ['projects/' + ID + '/old-1', { body: 2, uploaded: new Date(Date.now() - 60000) }],
            ['projects/' + ID + '/old-2', { body: 3, uploaded: new Date(Date.now() - 60000) }],
            ['projects/' + ID + '/old-3', { body: 4, uploaded: new Date(Date.now() - 60000) }],
            ['projects/' + ID + '/fresh', { body: 5, uploaded: new Date() }],
            ['projects/other/keep', { body: 6, uploaded: new Date(Date.now() - 60000) }],
        ]);
        const bucket = {
            list: async ({ prefix, cursor, limit }) => {
                const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort()
                    .filter((k) => !cursor || k > cursor);
                const page = keys.slice(0, Math.min(limit, 1000));
                const truncated = page.length < keys.length;
                return {
                    objects: page.map((key) => ({ key, uploaded: store.get(key).uploaded })),
                    truncated,
                    cursor: truncated ? page[page.length - 1] : undefined,
                };
            },
            delete: async (key) => { store.delete(key); },
        };
        const env = { SNAP_R2: bucket };

        const n = await sweepStagingKeys(env, ID, { keep: 'projects/' + ID + '/keep', olderThanMs: 30000, maxKeys: 4 });
        expect(n).toBe(2);
        expect(store.has('projects/' + ID + '/old-1')).toBe(false);
        expect(store.has('projects/' + ID + '/old-2')).toBe(false);
        expect(store.has('projects/' + ID + '/old-3')).toBe(true);
        expect(store.has('projects/' + ID + '/keep')).toBe(true);
        expect(store.has('projects/' + ID + '/fresh')).toBe(true);
        expect(store.has('projects/other/keep')).toBe(true);
        expect(STAGING_SWEEP_MAX_KEYS).toBeGreaterThan(0);
    });
});
