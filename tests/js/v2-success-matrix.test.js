'use strict';

// v2 handler-boundary success matrix through handleV1() -> handleV2() (item 150).
//
// The rejection matrices prove what the v2 API refuses; this file drives the successful
// folder and project lifecycles through the real top-level router with an in-memory
// D1/R2/KV store: folder create/rename/delete (cascade + project orphan), project
// create (percent-encoded header name, folder header) -> list (root / folder / all) ->
// download (GET/HEAD) -> move / rename / overwrite -> delete, limits (GET/HEAD), plus
// the JSON metadata-body boundary (malformed JSON, wrong Content-Type, oversized).
// Auth is the real DEV_AUTH_MODE=shim path (x-dev-user), no module mocks.

const crypto = require('node:crypto');
const { expectHeadMatchesGet } = require('./helpers/rejection-assertions.js');

let handleV1, MAX_JSON_BODY_BYTES;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
    ({ MAX_JSON_BODY_BYTES } = await import('../../server/src/lib/json-body.js'));
});

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const ORIGIN = 'https://share.example.com';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ─── in-memory D1 / R2 / KV ─────────────────────────────────────────────────

class FakeD1 {
    constructor() {
        this.folders = [];
        this.projects = [];
        this.queries = [];
        this.clock = 0;
    }

    prepare(sql) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        db.queries.push({ sql: norm, args: () => args.slice() });
        return {
            bind(...bound) { args = bound; return this; },
            async all() { return { results: db._all(norm, args) }; },
            async first() { return db._first(norm, args); },
            async run() { return db._run(norm, args); },
        };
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
        if (sql === 'SELECT pending, committed FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1 } : null;
        }
        if (sql === 'SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1, blob_key: row.blob_key ?? null } : null;
        }
        if (sql === 'SELECT blob_key FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { blob_key: row.blob_key ?? null } : null;
        }
        if (sql === 'SELECT pending, pending_at, committed FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0, pending_at: row.pending_at ?? null, committed: row.committed ?? 1 } : null;
        }
        if (sql === 'SELECT pending_at FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending_at: row.pending_at ?? null } : null;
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
        if (sql === 'SELECT pending FROM projects WHERE id = ? AND owner = ?') {
            const row = this.projects.find(p => p.id === args[0] && p.owner === args[1]);
            return row ? { pending: row.pending || 0 } : null;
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
                if (!sql.includes('ON CONFLICT(id) DO UPDATE') || row.owner !== owner || (row.pending || 0) > 0) {
                    return { meta: { changes: 0 } };
                }
                Object.assign(row, {
                    pending: 1, pending_name: pendingName,
                    pending_folder_id: pendingFolderId, pending_size: pendingSize,
                    pending_at: pendingAt, pending_blob_key: pendingBlobKey,
                });
                return { meta: { changes: 1 } };
            }
            // Quota/folder/tombstone guards for the fake: quota uses pending-aware total.
            const others = this.projects
                .filter(p => p.owner === owner && p.id !== id)
                .reduce((sum, p) => sum + ((p.pending || 0) > 0 && p.pending_size != null ? p.pending_size : p.size), 0);
            const quota = /\+ \? <= \?/.test(sql) ? args[args.length - 7] : null;
            if (quota != null && others + size > quota) return { meta: { changes: 0 } };
            if (folderId && !this.folders.some(f => f.id === folderId && f.owner === owner)) return { meta: { changes: 0 } };
            const now = this._stamp();
            this.projects.push({
                id, name, folder_id: folderId, size, owner, pending: 1,
                pending_name: pendingName, pending_folder_id: pendingFolderId,
                pending_size: pendingSize, committed: 0,
                pending_at: pendingAt, pending_blob_key: pendingBlobKey,
                created_at: now, updated_at: now,
            });
            return { meta: { changes: 1 } };
        }
        if (sql.startsWith('UPDATE projects SET name = pending_name')) {
            const [owner, id, owner2] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner2);
            if (row && (row.pending || 0) > 0) {
                row.name = row.pending_name;
                row.folder_id = row.pending_folder_id && this.folders.some(f => f.id === row.pending_folder_id && f.owner === owner)
                    ? row.pending_folder_id : null;
                row.size = row.pending_size;
                row.pending = 0;
                row.committed = 1;
                row.blob_key = row.pending_blob_key ?? null;
                row.pending_name = null;
                row.pending_folder_id = null;
                row.pending_size = null;
                row.pending_at = null;
                row.pending_blob_key = null;
                row.updated_at = this._stamp();
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
        }
        if (sql.startsWith('UPDATE projects SET pending = CASE WHEN pending > 0')) {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (row) {
                row.pending = row.pending > 0 ? row.pending - 1 : 0;
                row.pending_name = null;
                row.pending_folder_id = null;
                row.pending_size = null;
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0')) {
            const [id, owner] = args;
            const before = this.projects.length;
            this.projects = this.projects.filter(p => !(p.id === id && p.owner === owner && p.committed === 0));
            return { meta: { changes: before - this.projects.length } };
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
            if (row && (folderId == null || this.folders.some(f => f.id === folderId && f.owner === owner))) {
                Object.assign(row, { folder_id: folderId, updated_at: this._stamp() });
                if ((row.pending || 0) > 0) row.pending_folder_id = pendingFolderId;
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
        }
        if (sql.startsWith('UPDATE projects SET name = ?')) {
            const [name, pendingName, id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            if (row) {
                Object.assign(row, { name, updated_at: this._stamp() });
                if ((row.pending || 0) > 0) row.pending_name = pendingName;
                return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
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

function makeEnv({ maxSnapshotBytes = '4096', maxOwnerBytes = '8192' } = {}) {
    const db = new FakeD1();
    const kv = new Map();
    const r2 = new Map();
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
            put: async (key, value) => { r2.set(key, new Uint8Array(value)); },
            delete: async (key) => { r2.delete(key); },
        },
    };
    return { env, db, kv, r2 };
}

function req(path, { as = ALICE, method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    if (as) h.set('x-dev-user', as);
    if (body !== undefined && !h.has('content-type')) h.set('content-type', 'application/json');
    return new Request(ORIGIN + path, { method, headers: h, body });
}

const jsonReq = (path, method, obj, opts = {}) =>
    req(path, { ...opts, method, body: JSON.stringify(obj) });

const FOLDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BLOB_A = new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3]);
const BLOB_B = new Uint8Array([9, 8, 7, 6, 5]);

async function createFolder(env, name, parentId, as = ALICE) {
    const res = await handleV1(jsonReq('/api/v2/folders', 'POST', {
        name, ...(parentId ? { parent_id: parentId } : {}),
    }, { as }), env);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toMatch(FOLDER_ID);
    return body;
}

async function createProject(env, { id, name = 'Plan', folderId, blob = BLOB_A, as = ALICE } = {}) {
    const headers = { 'x-project-name': encodeURIComponent(name) };
    if (id) headers['x-project-id'] = id;
    if (folderId) headers['x-folder-id'] = folderId;
    const res = await handleV1(req('/api/v2/projects', {
        as, method: 'POST', headers, body: blob,
    }), env);
    return res;
}

// ─── folder lifecycle ───────────────────────────────────────────────────────

describe('v2 folders — full lifecycle through handleV1()', () => {
    test('create root + child, list as tree, owner isolation, rename, delete cascade', async () => {
        const { env, db } = makeEnv();
        const root = await createFolder(env, 'Reports');
        expect(root).toEqual({ id: root.id, name: 'Reports', parent_id: null, owner: ALICE });
        const child = await createFolder(env, 'Q4', root.id);
        expect(child.parent_id).toBe(root.id);

        // Bob's folder never appears in Alice's tree and vice versa.
        const bobFolder = await createFolder(env, 'Bob Only', undefined, BOB);
        let res = await handleV1(req('/api/v2/folders'), env);
        expect(res.status).toBe(200);
        let { folders } = await res.json();
        expect(folders).toHaveLength(1);
        expect(folders[0]).toMatchObject({ id: root.id, name: 'Reports', owner: ALICE });
        expect(folders[0].children).toHaveLength(1);
        expect(folders[0].children[0]).toMatchObject({ id: child.id, name: 'Q4', parent_id: root.id });
        expect(JSON.stringify(folders)).not.toContain(bobFolder.id);

        res = await handleV1(req('/api/v2/folders', { as: BOB }), env);
        folders = (await res.json()).folders;
        expect(folders.map(f => f.id)).toEqual([bobFolder.id]);

        // Rename own folder; a foreign or unknown id answers 404 and leaves the row alone.
        res = await handleV1(jsonReq('/api/v2/folders/' + child.id, 'PATCH', { name: 'Q4 Final' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: child.id, name: 'Q4 Final' });
        expect(db.folders.find(f => f.id === child.id).name).toBe('Q4 Final');

        res = await handleV1(jsonReq('/api/v2/folders/' + child.id, 'PATCH', { name: 'Stolen' }, { as: BOB }), env);
        expect(res.status).toBe(404);
        expect(db.folders.find(f => f.id === child.id).name).toBe('Q4 Final');

        // A project inside the child; deleting the root cascades and moves the project to root.
        const proj = await createProject(env, { folderId: child.id, name: 'Inside' });
        expect(proj.status).toBe(200);
        const projId = (await proj.json()).id;

        res = await handleV1(req('/api/v2/folders/' + root.id, {
            method: 'DELETE', as: BOB,
        }), env);
        expect(res.status).toBe(404);
        expect(db.folders).toHaveLength(3);

        res = await handleV1(req('/api/v2/folders/' + root.id, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toMatchObject({ ok: true, deletedFolders: 2 });
        expect(db.folders.map(f => f.id)).toEqual([bobFolder.id]);
        expect(db.projects.find(p => p.id === projId).folder_id).toBeNull();

        // The orphaned project is now listed at root for Alice.
        res = await handleV1(req('/api/v2/projects'), env);
        const rootList = await res.json();
        expect(rootList.projects.map(p => p.id)).toContain(projId);
    });

    test('create rejects missing name, bad parent id types, unknown parent and too-deep nesting', async () => {
        const { env, db } = makeEnv();
        let res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: '   ' }), env);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'name is required' });

        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'X', parent_id: { id: 1 } }), env);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid parent_id' });

        res = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'X', parent_id: 'short' }), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'parent folder not found' });

        const bobFolder = await createFolder(env, 'Bob Top', undefined, BOB);
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', {
            name: 'Under Bob', parent_id: bobFolder.id,
        }), env);
        expect(res.status).toBe(404);
        expect(db.folders.filter(f => f.owner === ALICE)).toHaveLength(0);

        // 12 levels are accepted; the 13th is rejected before any insert.
        let parentId = undefined;
        for (let depth = 1; depth <= 12; depth++) {
            parentId = (await createFolder(env, 'L' + depth, parentId)).id;
        }
        const countBefore = db.folders.length;
        res = await handleV1(jsonReq('/api/v2/folders', 'POST', {
            name: 'L13', parent_id: parentId,
        }), env);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain('max 12');
        expect(db.folders.length).toBe(countBefore);
    });
});

// ─── project lifecycle ──────────────────────────────────────────────────────

describe('v2 projects — full lifecycle through handleV1()', () => {
    test('create (encoded header name + folder) -> list -> download GET/HEAD -> move -> rename -> overwrite -> delete', async () => {
        const { env, db, kv, r2 } = makeEnv();
        const folder = await createFolder(env, 'Plans');

        const projectId = 'P' + 'a'.repeat(42);
        let res = await createProject(env, {
            id: projectId, name: 'My Plan / v1', folderId: folder.id, blob: BLOB_A,
        });
        expect(res.status).toBe(200);
        const created = await res.json();
        expect(created).toMatchObject({
            id: projectId, name: 'My Plan / v1', folder_id: folder.id,
            size: BLOB_A.byteLength, owner: ALICE,
        });
        expect(r2.get(db.projects[0].blob_key)).toEqual(BLOB_A);
        expect(r2.size).toBe(1);
        expect(kv.has('proj:' + sha256(projectId))).toBe(true);
        expect(db.projects).toHaveLength(1);

        // List scopes: root, one folder, all.
        res = await handleV1(req('/api/v2/projects'), env);
        await expect(res.json()).resolves.toEqual({ projects: [] });
        res = await handleV1(req('/api/v2/projects?folder=' + folder.id), env);
        expect((await res.json()).projects.map(p => p.id)).toEqual([projectId]);
        res = await handleV1(req('/api/v2/projects?folder=all'), env);
        expect((await res.json()).projects.map(p => p.id)).toEqual([projectId]);

        // Download returns the blob; HEAD mirrors status/headers with no body.
        res = await handleV1(req('/api/v2/projects/' + projectId), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB_A);
        const getRes = res;
        res = await handleV1(req('/api/v2/projects/' + projectId, { method: 'HEAD' }), env);
        expect(res.status).toBe(200);
        expectHeadMatchesGet(getRes, res);
        expect((await res.arrayBuffer()).byteLength).toBe(0);

        // Move to root, then move back; foreign/unknown folders and a foreign project are 404.
        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/move', 'PATCH', { folder_id: null }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: projectId, folder_id: null });
        expect(db.projects[0].folder_id).toBeNull();

        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/move', 'PATCH', { folder_id: folder.id }), env);
        expect(res.status).toBe(200);
        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/move', 'PATCH', { folder_id: 'F'.repeat(43) }), env);
        expect(res.status).toBe(404);
        expect(db.projects[0].folder_id).toBe(folder.id);
        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/move', 'PATCH', { folder_id: 42 }), env);
        expect(res.status).toBe(400);
        res = await handleV1(jsonReq('/api/v2/projects/UNKNOWNUNKNOWNUNKNOWNUNKNOWNUNKNOWNUNKNOWNUNKNOWN/move', 'PATCH', { folder_id: null }), env);
        expect(res.status).toBe(404);

        // Rename.
        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/rename', 'PATCH', { name: 'Renamed' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: projectId, name: 'Renamed' });
        expect(db.projects[0].name).toBe('Renamed');
        res = await handleV1(jsonReq('/api/v2/projects/' + projectId + '/rename', 'PATCH', { name: 'Hijack' }, { as: BOB }), env);
        expect(res.status).toBe(404);
        expect(db.projects[0].name).toBe('Renamed');

        // Overwrite own id updates metadata/blob; overwriting another owner's id is 404.
        res = await createProject(env, {
            id: projectId, name: 'Overwritten', folderId: folder.id, blob: BLOB_B,
        });
        expect(res.status).toBe(200);
        expect(db.projects).toHaveLength(1);
        expect(db.projects[0]).toMatchObject({ name: 'Overwritten', size: BLOB_B.byteLength });
        const liveKey = db.projects[0].blob_key;
        expect(r2.get(liveKey)).toEqual(BLOB_B);
        expect(r2.size).toBe(1);

        res = await createProject(env, { id: projectId, name: 'Stolen', blob: BLOB_A, as: BOB });
        expect(res.status).toBe(404);
        expect(db.projects[0]).toMatchObject({ name: 'Overwritten', owner: ALICE });
        expect(r2.get(liveKey)).toEqual(BLOB_B);

        // For another user the project does not exist, including on download and delete.
        res = await handleV1(req('/api/v2/projects/' + projectId, { as: BOB }), env);
        expect(res.status).toBe(404);
        res = await handleV1(req('/api/v2/projects/' + projectId, { method: 'DELETE', as: BOB }), env);
        expect(res.status).toBe(404);
        expect(db.projects).toHaveLength(1);

        // Owner delete removes D1 row, both R2 keys and KV metadata.
        res = await handleV1(req('/api/v2/projects/' + projectId, { method: 'DELETE' }), env);
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ ok: true });
        expect(db.projects).toHaveLength(0);
        expect(r2.size).toBe(0);
        expect(r2.has(sha256(projectId))).toBe(false);
        expect(kv.has('proj:' + sha256(projectId))).toBe(false);
        res = await handleV1(req('/api/v2/projects/' + projectId), env);
        expect(res.status).toBe(404);
    });

    test('create enforces upload/owner caps, validates ids and folder headers', async () => {
        const { env, db } = makeEnv({ maxSnapshotBytes: '8', maxOwnerBytes: '10' });
        const folder = await createFolder(env, 'Caps');

        let res = await createProject(env, { id: 'A'.repeat(43), name: 'Big', blob: new Uint8Array(9) });
        expect(res.status).toBe(413);
        await expect(res.json()).resolves.toEqual({ error: 'project too large', size: 9, maxBytes: 8 });
        expect(db.projects).toHaveLength(0);

        res = await createProject(env, { id: 'bad id', name: 'Bad', blob: new Uint8Array(1) });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid project id' });

        res = await createProject(env, { id: 'B'.repeat(43), name: 'X', blob: new Uint8Array(1), folderId: 'not-a-folder' });
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'folder not found' });

        res = await createProject(env, { id: 'B'.repeat(43), name: 'First', blob: new Uint8Array(6), folderId: folder.id });
        expect(res.status).toBe(200);
        // A second upload that would push Alice past the 10-byte owner quota is refused.
        res = await createProject(env, { id: 'C'.repeat(43), name: 'Second', blob: new Uint8Array(5) });
        expect(res.status).toBe(413);
        const quota = await res.json();
        expect(quota).toMatchObject({ error: 'storage quota exceeded', size: 5, currentTotal: 6, maxOwnerBytes: 10 });
        expect(db.projects).toHaveLength(1);
        // Replacing the same id does not count its old bytes against the quota.
        res = await createProject(env, { id: 'B'.repeat(43), name: 'First v2', blob: new Uint8Array(8) });
        expect(res.status).toBe(200);
    });

    test('limits reports deployment caps and HEAD mirrors GET', async () => {
        const { env } = makeEnv({ maxSnapshotBytes: '123', maxOwnerBytes: '456' });
        let res = await handleV1(req('/api/v2/limits'), env);
        expect(res.status).toBe(200);
        const limits = await res.json();
        expect(limits).toEqual({ maxSnapshotBytes: 123, maxOwnerStorageBytes: 456 });
        const getRes = res;
        res = await handleV1(req('/api/v2/limits', { method: 'HEAD' }), env);
        expect(res.status).toBe(200);
        expectHeadMatchesGet(getRes, res);
        expect((await res.arrayBuffer()).byteLength).toBe(0);
    });

    test('success-path SQL is owner-scoped and router delegates v2 paths', async () => {
        const { env, db } = makeEnv();
        const folder = await createFolder(env, 'Scoped');
        const proj = await createProject(env, { folderId: folder.id, blob: BLOB_A });
        const projectId = (await proj.json()).id;
        await handleV1(jsonReq('/api/v2/projects/' + projectId + '/rename', 'PATCH', { name: 'Scoped 2' }), env);
        await handleV1(req('/api/v2/projects/' + projectId, { method: 'DELETE' }), env);
        await handleV1(req('/api/v2/folders/' + folder.id, { method: 'DELETE' }), env);

        const writes = db.queries.filter(q => !q.sql.startsWith('SELECT') && !q.sql.startsWith('WITH'));
        expect(writes.length).toBeGreaterThan(0);
        for (const q of writes) {
            // Every write binds the caller's email (last arg for updates/deletes, owner col for inserts).
            expect(q.args()).toContain(ALICE);
            expect(q.args()).not.toContain(BOB);
        }
        const reads = db.queries.filter(q => q.sql.startsWith('SELECT'));
        const probes = new Set([
            'SELECT id, owner FROM projects WHERE id = ?',
            'SELECT owner FROM projects WHERE id = ?',
            'SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?',
        ]);
        for (const q of reads) {
            expect(q.sql).toContain('owner');
            if (probes.has(q.sql)) {
                // Two intentional exceptions: the overwrite and delete handlers read
                // id+owner by id alone and compare owner in JS before any scoped write.
                expect(q.args()).toEqual([projectId]);
            } else {
                expect(q.sql).toContain('owner = ?');
                expect(q.args()).toContain(ALICE);
            }
        }

        // Top-level router delegates all /api/v2/* paths (auth 401, unknown 404, method 405).
        let res = await handleV1(req('/api/v2/folders', { as: null }), env);
        expect(res.status).toBe(401);
        res = await handleV1(req('/api/v2/does-not-exist'), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'not found' });
        res = await handleV1(req('/api/v2/folders', { method: 'PUT' }), env);
        expect(res.status).toBe(405);
    });
});

// ─── JSON body boundary through handleV1() ──────────────────────────────────

describe('v2 JSON metadata body boundary through handleV1()', () => {
    test('malformed JSON is a 400 invalid JSON and writes nothing', async () => {
        const { env, db } = makeEnv();
        const res = await handleV1(req('/api/v2/folders', {
            method: 'POST', body: '{not json',
        }), env);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid JSON' });
        expect(db.folders).toHaveLength(0);
    });

    test('wrong Content-Type: valid JSON is accepted; non-JSON text is rejected', async () => {
        const { env, db } = makeEnv();
        let res = await handleV1(req('/api/v2/folders', {
            method: 'POST', headers: { 'content-type': 'text/plain' },
            body: JSON.stringify({ name: 'Plain' }),
        }), env);
        expect(res.status).toBe(201);
        expect(db.folders).toHaveLength(1);

        res = await handleV1(req('/api/v2/folders', {
            method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'name=Plain',
        }), env);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid JSON' });
        expect(db.folders).toHaveLength(1);
    });

    test('oversized JSON is refused with 413 both by declared length and by actual body', async () => {
        const { env, db } = makeEnv();
        const big = JSON.stringify({ name: 'x'.repeat(MAX_JSON_BODY_BYTES) });
        let res = await handleV1(req('/api/v2/folders', {
            method: 'POST', body: '{"name":"x"}',
            headers: { 'content-length': String(MAX_JSON_BODY_BYTES + 1) },
        }), env);
        expect(res.status).toBe(413);
        await expect(res.json()).resolves.toEqual({
            error: 'request body too large', maxBytes: MAX_JSON_BODY_BYTES,
        });

        res = await handleV1(req('/api/v2/folders', { method: 'POST', body: big }), env);
        expect(res.status).toBe(413);
        expect(db.folders).toHaveLength(0);
    });
});
