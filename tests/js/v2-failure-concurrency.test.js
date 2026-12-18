'use strict';

// v2 failure injection, concurrency, throttle-scope and wide-cascade boundaries
// through handleV1() -> handleV2() (item 151).
//
// The v2 success matrix (item 150) drives healthy lifecycles. This file exercises
// what happens when storage misbehaves mid-request and when two requests race:
//  - folder cascade delete wider than D1's 100-bound-parameter-per-query limit
//  - R2/D1/KV failures during createProject / deleteProject (generic 500, no
//    half-visible project, retry heals)
//  - concurrent same-id saves (idempotent upsert instead of a UNIQUE 500)
//  - per-IP throttle buckets stay separate across v2 scopes, and throttle runs
//    before the Access identity check
//
// FakeD1 enforces the real D1 bound-parameter ceiling and projects.id UNIQUE so a
// regression fails here instead of in production.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const ORIGIN = 'https://share.example.com';
const D1_MAX_PARAMS = 100;

// ─── in-memory D1 with D1 limits + failure injection ────────────────────────

class FakeD1 {
    constructor({ maxParams = D1_MAX_PARAMS } = {}) {
        this.folders = [];
        this.projects = [];
        this.queries = [];
        this.maxParams = maxParams;
        this.failures = [];
        this.clock = 0;
    }

    failOnce(snippet) {
        this.failures.push(snippet);
    }

    prepare(sql) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        db.queries.push({ sql: norm, args: () => args.slice() });
        const stmt = {
            bind(...bound) { args = bound; return stmt; },
            async all() { return { results: db._guard(norm, args, () => db._all(norm, args)) }; },
            async first() { return db._guard(norm, args, () => db._first(norm, args)); },
            async run() { return db._guard(norm, args, () => db._run(norm, args)); },
        };
        return stmt;
    }

    _guard(sql, args, fn) {
        if (args.length > this.maxParams) {
            throw new Error(`D1_ERROR: too many SQL variables (${args.length} > ${this.maxParams})`);
        }
        const idx = this.failures.findIndex(f => sql.includes(f));
        if (idx !== -1) {
            this.failures.splice(idx, 1);
            throw new Error('injected D1 failure: ' + sql.slice(0, 40));
        }
        return fn();
    }

    _stamp() {
        this.clock += 1;
        return '2026-12-17 19:00:' + String(this.clock).padStart(2, '0');
    }

    _all(sql, args) {
        const projectCols = 'SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects';
        if (sql === 'SELECT id, name, parent_id, owner, created_at, updated_at FROM folders WHERE owner = ? ORDER BY name') {
            return this.folders.filter(f => f.owner === args[0])
                .sort((a, b) => a.name.localeCompare(b.name)).map(f => ({ ...f }));
        }
        if (sql.startsWith(projectCols + ' WHERE owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            return this.projects.filter(p => p.owner === args[0] && p.committed !== 0)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).map(p => ({ ...p }));
        }
        if (sql.startsWith(projectCols + ' WHERE folder_id = ? AND owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            return this.projects.filter(p => p.folder_id === args[0] && p.owner === args[1] && p.committed !== 0)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).map(p => ({ ...p }));
        }
        if (sql.startsWith(projectCols + ' WHERE folder_id IS NULL AND owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            return this.projects.filter(p => p.folder_id == null && p.owner === args[0] && p.committed !== 0)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).map(p => ({ ...p }));
        }
        if (sql.startsWith('SELECT id FROM folders WHERE parent_id IN (')) {
            const owner = args[args.length - 1];
            const parentIds = args.slice(0, -1);
            return this.folders.filter(f => f.owner === owner && parentIds.includes(f.parent_id)).map(f => ({ id: f.id }));
        }
        if (sql.startsWith('WITH RECURSIVE subfolders AS')) {
            const [rootId, owner, owner2] = args;
            const ids = new Set();
            let wave = this.folders.filter(f => f.id === rootId && f.owner === owner).map(f => f.id);
            while (wave.length) {
                wave.forEach(id => ids.add(id));
                wave = this.folders
                    .filter(f => f.owner === owner2 && wave.includes(f.parent_id) && !ids.has(f.id))
                    .map(f => f.id);
            }
            return [...ids].map(id => ({ id }));
        }
        throw new Error('FakeD1 unhandled SELECT: ' + sql);
    }

    _first(sql, args) {
        if (sql === 'SELECT id FROM folders WHERE id = ? AND owner = ?') {
            const row = this.folders.find(f => f.id === args[0] && f.owner === args[1]);
            return row ? { id: row.id } : null;
        }
        if (sql === 'SELECT parent_id FROM folders WHERE id = ? AND owner = ?') {
            const row = this.folders.find(f => f.id === args[0] && f.owner === args[1]);
            return row ? { parent_id: row.parent_id } : null;
        }
        if (sql === 'SELECT id FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { id: row.id } : null;
        }
        if (sql === 'SELECT id, owner FROM projects WHERE id = ?') {
            const row = this.projects.find(p => p.id === args[0]);
            return row ? { id: row.id, owner: row.owner } : null;
        }
        if (sql === 'SELECT owner FROM projects WHERE id = ?') {
            const row = this.projects.find(p => p.id === args[0]);
            return row ? { owner: row.owner } : null;
        }
        if (sql === 'SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?') {
            const row = this.projects.find(p => p.id === args[0]);
            return row ? { owner: row.owner, blob_key: row.blob_key ?? null, pending_blob_key: row.pending_blob_key ?? null } : null;
        }
        if (sql === 'SELECT blob_key FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { blob_key: row.blob_key ?? null } : null;
        }
        if (sql === 'SELECT pending FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0 } : null;
        }
        if (sql === 'SELECT pending, committed FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1 } : null;
        }
        if (sql === 'SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1, blob_key: row.blob_key ?? null } : null;
        }
        if (sql === 'SELECT pending, pending_at, committed, pending_blob_key FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, pending_at: row.pending_at ?? null, committed: row.committed ?? 1, pending_blob_key: row.pending_blob_key ?? null } : null;
        }
        if (sql === 'SELECT pending, pending_at, committed FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, pending_at: row.pending_at ?? null, committed: row.committed ?? 1 } : null;
        }
        if (sql === 'SELECT pending_at FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending_at: row.pending_at ?? null } : null;
        }
        if (sql.startsWith('SELECT COALESCE(SUM(') && sql.includes('FROM projects WHERE owner = ? AND id != ?')) {
            const total = this.projects
                .filter(p => p.owner === args[0] && p.id !== args[1])
                .reduce((sum, p) => sum + ((p.pending || 0) > 0 && p.pending_size != null ? p.pending_size : p.size), 0);
            return { total };
        }
        throw new Error('FakeD1 unhandled SELECT: ' + sql);
    }

    _run(sql, args) {
        if (sql.startsWith('INSERT INTO folders')) {
            const [id, name, parentId, owner] = args;
            const now = this._stamp();
            this.folders.push({ id, name, parent_id: parentId, owner, created_at: now, updated_at: now });
            return { meta: { changes: 1 } };
        }
        if (sql.startsWith('UPDATE folders SET name')) {
            const [name, id, owner] = args;
            const row = this.folders.find(f => f.id === id && f.owner === owner);
            if (row) Object.assign(row, { name, updated_at: this._stamp() });
            return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith('UPDATE projects SET folder_id = NULL')) {
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            let changes = 0;
            for (const p of this.projects) {
                if (p.owner === owner && ids.includes(p.folder_id)) {
                    p.folder_id = null;
                    p.updated_at = this._stamp();
                    changes += 1;
                }
            }
            return { meta: { changes } };
        }
        if (sql.startsWith('DELETE FROM folders WHERE id IN')) {
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            const before = this.folders.length;
            this.folders = this.folders.filter(f => !(f.owner === owner && ids.includes(f.id)));
            return { meta: { changes: before - this.folders.length } };
        }
        if (sql.startsWith('INSERT INTO projects')) {
            const [id, name, folderId, size, owner, pendingName, pendingFolderId, pendingSize] = args;
            const pendingAt = args[8];
            const pendingBlobKey = args[9];
            const row = this.projects.find(p => p.id === id);
            if (row) {
                // UNIQUE(id) unless the statement is an upsert whose owner/pending guard passes.
                if (!sql.includes('ON CONFLICT(id) DO UPDATE')) {
                    throw new Error('D1_ERROR: UNIQUE constraint failed: projects.id');
                }
                if (row.owner !== owner || (row.pending || 0) > 0) return { meta: { changes: 0 } };
                Object.assign(row, {
                    pending: 1, pending_name: pendingName,
                    pending_folder_id: pendingFolderId, pending_size: pendingSize,
                    pending_at: pendingAt, pending_blob_key: pendingBlobKey,
                });
                return { meta: { changes: 1 } };
            }
            const now = this._stamp();
            this.projects.push({
                id, name, folder_id: folderId, size, owner, pending: 1,
                pending_name: pendingName, pending_folder_id: pendingFolderId,
                pending_size: pendingSize, committed: 0, created_at: now, updated_at: now,
                pending_at: pendingAt, pending_blob_key: pendingBlobKey,
            });
            return { meta: { changes: 1 } };
        }
        if (sql.startsWith('UPDATE projects SET name = pending_name')) {
            const [owner, id, owner2] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner2);
            if (row && (row.pending || 0) > 0) {
                const folderOk = row.pending_folder_id == null || this.folders.some(f => f.id === row.pending_folder_id && f.owner === owner);
                Object.assign(row, {
                    name: row.pending_name, folder_id: folderOk ? (row.pending_folder_id ?? null) : null,
                    size: row.pending_size, pending: 0, committed: 1,
                    blob_key: row.pending_blob_key ?? null,
                    pending_name: null, pending_folder_id: null, pending_size: null,
                    pending_at: null, pending_blob_key: null,
                    updated_at: this._stamp(),
                });
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
        }
        if (sql.startsWith('UPDATE projects SET pending = CASE WHEN pending > 0')) {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (!row) return { meta: { changes: 0 } };
            row.pending = row.pending > 0 ? row.pending - 1 : 0;
            row.pending_name = row.pending_folder_id = row.pending_size = null;
            row.pending_at = null;
            row.pending_blob_key = null;
            return { meta: { changes: 1 } };
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0')) {
            const [id, owner] = args;
            const before = this.projects.length;
            this.projects = this.projects.filter(p => !(p.id === id && p.owner === owner && p.committed === 0));
            return { meta: { changes: before - this.projects.length } };
        }
        if (sql.startsWith('UPDATE projects SET name = ?, folder_id = ?')) {
            const [name, folderId, size, id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (row) Object.assign(row, { name, folder_id: folderId, size, updated_at: this._stamp() });
            return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            const before = this.projects.length;
            this.projects = this.projects.filter(p => !(p.id === id && p.owner === owner));
            return { meta: { changes: before - this.projects.length } };
        }
        if (sql.startsWith('UPDATE projects SET folder_id = ?')) {
            const [folderId, pendingFolderId, id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            const ok = row && (folderId == null || this.folders.some(f => f.id === folderId && f.owner === owner));
            if (ok) {
                Object.assign(row, { folder_id: folderId, updated_at: this._stamp() });
                if ((row.pending || 0) > 0) row.pending_folder_id = pendingFolderId;
            }
            return { meta: { changes: ok ? 1 : 0 } };
        }
        if (sql.startsWith('UPDATE projects SET name = ?')) {
            const [name, pendingName, id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (row) {
                Object.assign(row, { name, updated_at: this._stamp() });
                if ((row.pending || 0) > 0) row.pending_name = pendingName;
            }
            return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith('UPDATE projects SET pending = pending - 1')) {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (row && (row.pending || 0) > 0) { row.pending -= 1; return { meta: { changes: 1 } }; }
            return { meta: { changes: 0 } };
        }
        if (sql.startsWith('INSERT OR IGNORE INTO project_tombstones')) {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith('DELETE FROM project_tombstones')) {
            return { meta: { changes: 1 } };
        }
        throw new Error('FakeD1 unhandled write: ' + sql);
    }
}

function makeEnv({ maxSnapshotBytes = '4096', maxOwnerBytes = '1000000', rateLimit } = {}) {
    const db = new FakeD1();
    const kv = new Map();
    const r2 = new Map();
    const hooks = {
        failR2Put: null,    // (key, n) -> bool; n = 1-based put attempt
        failR2Delete: null, // (key) -> bool
        failKvPut: null,    // (key) -> bool
        r2Puts: 0,
    };
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: String(maxSnapshotBytes),
        MAX_OWNER_STORAGE_BYTES: String(maxOwnerBytes),
        PROJECT_DB: db,
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key) : null),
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
    if (rateLimit !== undefined) env.RATE_LIMIT_PER_MIN = String(rateLimit);
    return { env, db, kv, r2, hooks };
}

function req(path, { as = ALICE, method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    if (as) h.set('x-dev-user', as);
    if (body !== undefined && !h.has('content-type')) h.set('content-type', 'application/json');
    return new Request(ORIGIN + path, { method, headers: h, body });
}

const jsonReq = (path, method, obj, opts = {}) =>
    req(path, { ...opts, method, body: JSON.stringify(obj) });

const BLOB_A = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3]);
const BLOB_B = new Uint8Array([9, 8, 7, 6, 0x55]);

async function createFolder(env, name, parentId, opts = {}) {
    const res = await handleV1(jsonReq('/api/v2/folders', 'POST', {
        name, ...(parentId ? { parent_id: parentId } : {}),
    }, opts), env);
    expect(res.status).toBe(201);
    return res.json();
}

function postProject(pathId, { name = 'Plan', folderId, blob = BLOB_A, as = ALICE, headers = {} } = {}) {
    const h = { 'x-project-name': encodeURIComponent(name), ...headers };
    if (pathId) h['x-project-id'] = pathId;
    if (folderId) h['x-folder-id'] = folderId;
    return req('/api/v2/projects', { as, method: 'POST', headers: h, body: blob });
}

function silence500() {
    return jest.spyOn(console, 'error').mockImplementation(() => {});
}

// ─── wide cascade delete vs D1's 100-parameter ceiling ──────────────────────

describe('v2 folder cascade delete — wide trees stay under D1 limits', () => {
    test('deleting a folder with 120+ descendants chunks IN lists to <= 100 bindings', async () => {
        const { env, db } = makeEnv();
        const root = await createFolder(env, 'Root');
        const children = [];
        for (let i = 0; i < 120; i++) {
            children.push(await createFolder(env, 'Child ' + String(i).padStart(3, '0'), root.id));
        }
        const grandchild = await createFolder(env, 'Grandchild', children[10].id);
        const projA = await handleV1(postProject(null, { name: 'In A', folderId: children[7].id, blob: BLOB_A }), env);
        expect(projA.status).toBe(200);
        const projAId = (await projA.json()).id;
        const projB = await handleV1(postProject(null, { name: 'In B', folderId: grandchild.id, blob: BLOB_B }), env);
        expect(projB.status).toBe(200);
        const projBId = (await projB.json()).id;

        const queriesBefore = db.queries.length;
        const res = await handleV1(req('/api/v2/folders/' + root.id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ ok: true, deletedFolders: 122 });

        // Every query sent to D1 during the delete stayed within the real 100-binding cap.
        const deleteQueries = db.queries.slice(queriesBefore);
        for (const q of deleteQueries) {
            expect(q.args().length).toBeLessThanOrEqual(D1_MAX_PARAMS);
            expect(q.args()).toContain(ALICE);
        }
        const orphanUpdates = deleteQueries.filter(q => q.sql.startsWith('UPDATE projects SET folder_id = NULL'));
        const folderDeletes = deleteQueries.filter(q => q.sql.startsWith('DELETE FROM folders WHERE id IN'));
        expect(orphanUpdates.length).toBeGreaterThanOrEqual(2);
        expect(folderDeletes.length).toBeGreaterThanOrEqual(2);

        expect(db.folders.filter(f => f.owner === ALICE)).toHaveLength(0);
        expect(db.projects.find(p => p.id === projAId).folder_id).toBeNull();
        expect(db.projects.find(p => p.id === projBId).folder_id).toBeNull();
    });
});

// ─── failure injection: createProject ───────────────────────────────────────

describe('v2 createProject — storage failures mid-write', () => {
    test('first R2 put fails: generic 500, uncommitted row and staged state rolled back, retry succeeds', async () => {
        const spy = silence500();
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'P'.repeat(43);
        hooks.failR2Put = () => true;
        let res = await handleV1(postProject(id), env);
        expect(res.status).toBe(500);
        await expect(res.json()).resolves.toEqual({ error: 'internal error' });
        // A failed first save rolls back the uncommitted row and cleaned-up blobs.
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);

        res = await handleV1(req('/api/v2/projects/' + id), env);
        expect(res.status).toBe(404);

        hooks.failR2Put = null;
        res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(1);
        expect(r2.size).toBe(1);
        spy.mockRestore();
    });

    test('overwrite blob put fails: 500, committed blob kept, retry succeeds cleanly', async () => {
        const spy = silence500();
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'Q'.repeat(43);
        let res = await handleV1(postProject(id, { blob: BLOB_A }), env);
        expect(res.status).toBe(200);
        const liveKey = db.projects[0].blob_key;
        expect(r2.size).toBe(1);

        hooks.failR2Put = () => true;
        res = await handleV1(postProject(id, { name: 'Updated', blob: BLOB_B }), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(1);
        expect(db.projects[0]).toMatchObject({ name: 'Plan', size: BLOB_A.byteLength, pending: 0 });
        expect(r2.size).toBe(1);
        expect(r2.get(liveKey)).toEqual(BLOB_A);
        expect(kv.size).toBe(1);

        hooks.failR2Put = null;
        res = await handleV1(postProject(id, { name: 'Updated', blob: BLOB_B }), env);
        expect(res.status).toBe(200);
        expect(r2.size).toBe(1);
        expect(r2.get(db.projects[0].blob_key)).toEqual(BLOB_B);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(1);
        spy.mockRestore();
    });

    test('D1 upsert fails: 500, no R2/KV writes, GET 404, retry reconciles', async () => {
        const spy = silence500();
        const { env, db, kv, r2 } = makeEnv();
        const id = 'R'.repeat(43);
        db.failOnce('INSERT INTO projects');
        let res = await handleV1(postProject(id), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);

        res = await handleV1(req('/api/v2/projects/' + id), env);
        expect(res.status).toBe(404);

        res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(1);
        expect(r2.size).toBe(1);
        spy.mockRestore();
    });

    test('legacy KV put failure does not fail a saved project', async () => {
        const { env, db, kv, r2, hooks } = makeEnv();
        hooks.failKvPut = () => true;
        const id = 'S'.repeat(43);
        const res = await handleV1(postProject(id), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ id, size: BLOB_A.byteLength });
        expect(db.projects).toHaveLength(1);
        expect(r2.size).toBe(1);
        expect(kv.size).toBe(0);
    });

    test('overwrite D1 upsert failure: 500, old metadata and blob kept, retry aligns both', async () => {
        const spy = silence500();
        const { env, db, r2 } = makeEnv();
        const id = 'T'.repeat(43);
        let res = await handleV1(postProject(id, { name: 'Original', blob: BLOB_A }), env);
        expect(res.status).toBe(200);

        db.failOnce('INSERT INTO projects');
        res = await handleV1(postProject(id, { name: 'Updated', blob: BLOB_B }), env);
        expect(res.status).toBe(500);
        expect(db.projects[0]).toMatchObject({ name: 'Original', size: BLOB_A.byteLength });
        // The D1 claim failed before any blob write, so the old blob is still served.
        expect(r2.get(db.projects[0].blob_key)).toEqual(BLOB_A);

        res = await handleV1(postProject(id, { name: 'Updated', blob: BLOB_B }), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(db.projects[0]).toMatchObject({ name: 'Updated', size: BLOB_B.byteLength });
        expect(r2.get(db.projects[0].blob_key)).toEqual(BLOB_B);
        spy.mockRestore();
    });
});

// ─── failure injection: deletes ─────────────────────────────────────────────

describe('v2 deleteProject / deleteFolder — failure ordering', () => {
    test('deleteProject R2 delete rejection is swallowed: 200, row gone, blob unreachable', async () => {
        const { env, db, kv, r2, hooks } = makeEnv();
        const id = 'U'.repeat(43);
        await handleV1(postProject(id), env);
        expect(r2.size).toBe(1);

        hooks.failR2Delete = () => true;
        const res = await handleV1(req('/api/v2/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true });
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        // Best-effort cleanup leaves the blob behind, but no route can read it.
        expect(r2.size).toBe(1);
        const get = await handleV1(req('/api/v2/projects/' + id), env);
        expect(get.status).toBe(404);
    });

    test('deleteProject D1 delete failure: 500 and R2/KV untouched; retry deletes everything', async () => {
        const spy = silence500();
        const { env, db, kv, r2 } = makeEnv();
        const id = 'V'.repeat(43);
        await handleV1(postProject(id), env);

        db.failOnce('DELETE FROM projects WHERE id = ? AND owner = ?');
        let res = await handleV1(req('/api/v2/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(500);
        expect(db.projects).toHaveLength(1);
        expect(kv.size).toBe(1);
        expect(r2.size).toBe(1);

        res = await handleV1(req('/api/v2/projects/' + id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(0);
        expect(kv.size).toBe(0);
        expect(r2.size).toBe(0);
        spy.mockRestore();
    });

    test('deleteFolder orphan-update failure: 500 with tree intact; retry cascades cleanly', async () => {
        const spy = silence500();
        const { env, db } = makeEnv();
        const root = await createFolder(env, 'Keep');
        const child = await createFolder(env, 'Sub', root.id);
        const proj = await handleV1(postProject(null, { folderId: child.id }), env);
        const projId = (await proj.json()).id;

        db.failOnce('UPDATE projects SET folder_id = NULL');
        let res = await handleV1(req('/api/v2/folders/' + root.id, { method: 'DELETE' }), env);
        expect(res.status).toBe(500);
        expect(db.folders).toHaveLength(2);
        expect(db.projects.find(p => p.id === projId).folder_id).toBe(child.id);

        res = await handleV1(req('/api/v2/folders/' + root.id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        expect(db.folders).toHaveLength(0);
        expect(db.projects.find(p => p.id === projId).folder_id).toBeNull();
        spy.mockRestore();
    });
});

// ─── concurrency ────────────────────────────────────────────────────────────

describe('v2 concurrency — racing saves', () => {
    test('two concurrent same-id saves both succeed and leave one consistent row', async () => {
        const { env, db, r2 } = makeEnv();
        const id = 'W'.repeat(43);
        const [a, b] = await Promise.all([
            handleV1(postProject(id, { name: 'First', blob: BLOB_A }), env),
            handleV1(postProject(id, { name: 'Second', blob: BLOB_B }), env),
        ]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        const row = db.projects[0];
        expect(['First', 'Second']).toContain(row.name);
        const stored = r2.get(row.blob_key);
        expect(stored.byteLength).toBe(row.size);
        expect(db.projects.filter(p => p.id === id)).toHaveLength(1);
    });

    test('cross-owner same-id create race: one 200, one 404, blob belongs to winner', async () => {
        const spy = silence500();
        const { env, db, r2 } = makeEnv();
        const id = 'N'.repeat(43);
        const [alice, bob] = await Promise.all([
            handleV1(postProject(id, { as: ALICE, name: 'Alice', blob: BLOB_A }), env),
            handleV1(postProject(id, { as: BOB, name: 'Bob', blob: BLOB_B }), env),
        ]);
        expect([alice.status, bob.status].sort()).toEqual([200, 404]);
        expect(db.projects).toHaveLength(1);
        // Only the winner wrote R2: no loser blob may overwrite the winner's bytes.
        expect(r2.size).toBe(1);
        const winnerKey = db.projects[0].blob_key;
        if (alice.status === 200) {
            expect(db.projects[0]).toMatchObject({ owner: ALICE, name: 'Alice' });
            expect(r2.get(winnerKey)).toEqual(BLOB_A);
        } else {
            expect(db.projects[0]).toMatchObject({ owner: BOB, name: 'Bob' });
            expect(r2.get(winnerKey)).toEqual(BLOB_B);
        }
        spy.mockRestore();
    });

    test('concurrent saves with distinct ids all persist', async () => {
        const { env, db } = makeEnv();
        const ids = ['X', 'Y', 'Z'].map(c => c.repeat(43));
        const results = await Promise.all(ids.map((id, i) => handleV1(
            postProject(id, { name: 'P' + i, blob: i === 1 ? BLOB_B : BLOB_A }), env,
        )));
        expect(results.map(r => r.status)).toEqual([200, 200, 200]);
        expect(db.projects.map(p => p.id).sort()).toEqual([...ids].sort());
    });

    test('concurrent child-folder creation under one parent both succeed', async () => {
        const { env, db } = makeEnv();
        const root = await createFolder(env, 'Parent');
        const results = await Promise.all([
            handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'A', parent_id: root.id }), env),
            handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'B', parent_id: root.id }), env),
        ]);
        expect(results.map(r => r.status)).toEqual([201, 201]);
        expect(db.folders.filter(f => f.parent_id === root.id)).toHaveLength(2);
    });
});

// ─── throttle buckets across v2 scopes ──────────────────────────────────────

describe('v2 throttle — per-scope buckets and order before auth', () => {
    test('write budget exhaustion does not block reads/limits; a fresh IP gets its own budget', async () => {
        const { env } = makeEnv({ rateLimit: 2 });
        const ip = { 'x-forwarded-for': '198.51.100.7' };
        let res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'One' }, { headers: ip }), env);
        expect(res.status).toBe(201);
        const folderId = (await res.json()).id;
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Two' }, { headers: ip }), env);
        expect(res.status).toBe(201);
        const folder2Id = (await res.json()).id;

        // Third write-scope call is throttled (folder + project writes share "project-v2").
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Three' }, { headers: ip }), env);
        expect(res.status).toBe(429);
        const limited = await res.json();
        expect(limited.error).toBe('rate limited');
        expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
        res = await handleV1(jsonReq('/api/v2/folders/' + folderId, 'PATCH', { name: 'Renamed' }, { headers: ip }), env);
        expect(res.status).toBe(429);

        // Read and limits scopes have their own buckets.
        res = await handleV1(req('/api/v2/folders', { headers: ip }), env);
        expect(res.status).toBe(200);
        res = await handleV1(req('/api/v2/projects', { headers: ip }), env);
        expect(res.status).toBe(200);
        res = await handleV1(req('/api/v2/limits', { headers: ip }), env);
        expect(res.status).toBe(200);

        // Another client IP is unaffected; Bob on the exhausted IP is throttled too.
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Fresh' }, {
            headers: { 'x-forwarded-for': '198.51.100.8' },
        }), env);
        expect(res.status).toBe(201);
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Bob' }, {
            as: BOB, headers: ip,
        }), env);
        expect(res.status).toBe(429);

        // Exhausted write bucket still rejects before auth, so a valid request stays blocked.
        expect(folder2Id).toBeTruthy();
    });

    test('throttle increments before auth: an anonymous 401 spends the write bucket', async () => {
        const { env } = makeEnv({ rateLimit: 1 });
        const ip = { 'x-forwarded-for': '198.51.100.9' };
        let res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Anon' }, {
            as: null, headers: ip,
        }), env);
        expect(res.status).toBe(401);

        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Alice' }, { headers: ip }), env);
        expect(res.status).toBe(429);
        // Reads remain available on their own scope.
        res = await handleV1(req('/api/v2/folders', { headers: ip }), env);
        expect(res.status).toBe(200);
    });
});
