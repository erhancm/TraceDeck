'use strict';

// v2 folder-membership races (item 156).
//
// createProject/moveProject/createFolder checked folder ownership in one SELECT and
// wrote the reference in a later statement. A folder deleted between those two steps
// left a project.folder_id (or folders.parent_id) pointing at a missing row, so the
// project vanished from both root and folder listings. This file backs PROJECT_DB with
// real SQLite (node:sqlite) and pauses one statement mid-flight so a concurrent
// deleteFolder completes before the reference write runs; the guarded single-statement
// write must reject it with 404 and persist nothing.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const BLOB = new Uint8Array(12).fill(1);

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

// Pause the next matching run() statement until `release()` is called. Clearing the
// hook on first match lets the concurrently issued deleteFolder run normally.
function pauseNextRun(db, match) {
    let release;
    const gate = new Promise((r) => { release = r; });
    let markStarted;
    const started = new Promise((r) => { markStarted = r; });
    db.beforeRun = async (sql) => {
        if (!match(sql)) return;
        db.beforeRun = null;
        markStarted();
        await gate;
    };
    return { started, release };
}

function makeEnv() {
    const db = new SqliteD1();
    const kv = new Map();
    const r2 = new Map();
    const r2Puts = [];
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
            put: async (key, value) => { r2Puts.push(key); r2.set(key, new Uint8Array(value)); },
            delete: async (key) => { r2.delete(key); },
        },
    };
    return { env, db, kv, r2, r2Puts };
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    h.set('x-dev-user', ALICE);
    if (body !== undefined && !h.has('content-type')) h.set('content-type', 'application/json');
    return new Request(ORIGIN + path, { method, headers: h, body });
}
const jsonReq = (path, method, obj) => req(path, { method, body: JSON.stringify(obj) });

async function createFolder(env, name, parentId) {
    const res = await handleV1(jsonReq('/api/v2/folders', 'POST', {
        name, ...(parentId ? { parent_id: parentId } : {}),
    }), env);
    expect(res.status).toBe(201);
    return res.json();
}

function postProject(id, { folderId, name = 'Plan' } = {}) {
    const headers = { 'x-project-id': id, 'x-project-name': encodeURIComponent(name) };
    if (folderId) headers['x-folder-id'] = folderId;
    return req('/api/v2/projects', { method: 'POST', headers, body: BLOB });
}

const projectRow = (db, id) =>
    db.db.prepare('SELECT folder_id, owner FROM projects WHERE id = ?').get(id) ?? null;

// ─── create vs folder delete ────────────────────────────────────────────────

describe('v2 folder membership under concurrency', () => {
    test('createProject racing a folder delete is refused; no dangling folder_id or blob', async () => {
        const { env, db, r2Puts, r2, kv } = makeEnv();
        const folder = await createFolder(env, 'Reports');
        const id = 'A'.repeat(43);

        const paused = pauseNextRun(db, (sql) => sql.startsWith('INSERT INTO projects'));
        const createP = handleV1(postProject(id, { folderId: folder.id }), env);
        await paused.started;

        const del = await handleV1(req('/api/v2/folders/' + folder.id, { method: 'DELETE' }), env);
        expect(del.status).toBe(200);
        paused.release();

        const res = await createP;
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'folder not found' });

        expect(projectRow(db, id)).toBeNull();
        expect(r2Puts).toEqual([]);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
    });

    test('moveProject racing a folder delete is refused and the project stays at root', async () => {
        const { env, db } = makeEnv();
        const folder = await createFolder(env, 'Reports');
        const id = 'B'.repeat(43);
        expect((await handleV1(postProject(id), env)).status).toBe(200);

        const paused = pauseNextRun(db, (sql) => sql.startsWith('UPDATE projects SET folder_id = ?'));
        const moveP = handleV1(jsonReq('/api/v2/projects/' + id + '/move', 'PATCH', { folder_id: folder.id }), env);
        await paused.started;

        const del = await handleV1(req('/api/v2/folders/' + folder.id, { method: 'DELETE' }), env);
        expect(del.status).toBe(200);
        paused.release();

        const res = await moveP;
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'folder not found' });
        expect(projectRow(db, id).folder_id).toBeNull();

        // Still visible in the caller's root listing.
        const list = await handleV1(req('/api/v2/projects'), env);
        const { projects } = await list.json();
        expect(projects.map((p) => p.id)).toEqual([id]);
    });

    test('createFolder racing a parent delete is refused; no orphan folder row', async () => {
        const { env, db } = makeEnv();
        const parent = await createFolder(env, 'Root');

        const paused = pauseNextRun(db, (sql) => sql.startsWith('INSERT INTO folders'));
        const createP = handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Child', parent_id: parent.id }), env);
        await paused.started;

        const del = await handleV1(req('/api/v2/folders/' + parent.id, { method: 'DELETE' }), env);
        expect(del.status).toBe(200);
        paused.release();

        const res = await createP;
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'parent folder not found' });
        expect(db.db.prepare('SELECT COUNT(*) AS n FROM folders').get().n).toBe(0);
    });

    test('createFolder during the delete cascade is swept; no orphan child folder remains', async () => {
        const { env, db } = makeEnv();
        const parent = await createFolder(env, 'Root');

        // Pause after deleteFolder snapshotted descendants but before it removes rows.
        const paused = pauseNextRun(db, (sql) => sql.startsWith('DELETE FROM folders'));
        const delP = handleV1(req('/api/v2/folders/' + parent.id, { method: 'DELETE' }), env);
        await paused.started;

        const child = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Late child', parent_id: parent.id }), env);
        expect(child.status).toBe(201);
        paused.release();

        const del = await delP;
        expect(del.status).toBe(200);
        expect((await del.json()).deletedFolders).toBe(2);
        expect(db.db.prepare('SELECT COUNT(*) AS n FROM folders').get().n).toBe(0);
    });

    test('project filed under a folder swept during delete is moved to root, not stranded', async () => {
        const { env, db } = makeEnv();
        const parent = await createFolder(env, 'Root');
        const id = 'D'.repeat(43);

        const paused = pauseNextRun(db, (sql) => sql.startsWith('DELETE FROM folders'));
        const delP = handleV1(req('/api/v2/folders/' + parent.id, { method: 'DELETE' }), env);
        await paused.started;

        const childRes = await handleV1(jsonReq('/api/v2/folders', 'POST', { name: 'Late child', parent_id: parent.id }), env);
        const child = await childRes.json();
        expect((await handleV1(postProject(id, { folderId: child.id }), env)).status).toBe(200);
        paused.release();

        expect((await delP).status).toBe(200);
        expect(db.db.prepare('SELECT COUNT(*) AS n FROM folders').get().n).toBe(0);
        expect(projectRow(db, id).folder_id).toBeNull();
        const list = await handleV1(req('/api/v2/projects'), env);
        const { projects } = await list.json();
        expect(projects.map((p) => p.id)).toEqual([id]);
    });

    test('moveProject during folder delete never leaves the project pointing at the deleted folder', async () => {
        const { env, db } = makeEnv();
        const folder = await createFolder(env, 'Reports');
        const id = 'C'.repeat(43);
        expect((await handleV1(postProject(id), env)).status).toBe(200);

        // Delete the folder row, but pause right after the pre-pass nulled references so
        // the concurrent move runs while the folder still exists.
        const paused = pauseNextRun(db, (sql) => sql.startsWith('DELETE FROM folders'));
        const delP = handleV1(req('/api/v2/folders/' + folder.id, { method: 'DELETE' }), env);
        await paused.started;

        const move = await handleV1(jsonReq('/api/v2/projects/' + id + '/move', 'PATCH', { folder_id: folder.id }), env);
        expect(move.status).toBe(200);
        expect(projectRow(db, id).folder_id).toBe(folder.id);
        paused.release();

        const del = await delP;
        expect(del.status).toBe(200);
        expect(projectRow(db, id).folder_id).toBeNull();
        const list = await handleV1(req('/api/v2/projects'), env);
        const { projects } = await list.json();
        expect(projects.map((p) => p.id)).toEqual([id]);
    });
});
