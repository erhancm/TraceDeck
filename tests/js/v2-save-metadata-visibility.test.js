'use strict';

// v2 save/metadata visibility (item 160).
//
// Old save path updated name/folder/size in D1 before writing the R2 blob, so a list or
// download during an upload could see the new metadata paired with the previous blob (or
// a brand-new project whose blob did not exist yet). The new path stages target metadata
// in pending_* and flips it visible only after the blob writes finish; downloads wait
// briefly for pending to settle, and failed writes roll back cleanly. Tests use real
// SQLite via node:sqlite and pause R2 puts to hold the save mid-flight.

let handleV1;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const { DatabaseSync } = require('node:sqlite');

const ALICE = 'alice@example.com';
const ORIGIN = 'https://share.example.com';
const ID = 'O'.repeat(43);
const ID_B = 'P'.repeat(43);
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
    let putCount = 0;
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
                putCount += 1;
                if (hooks.onPut) await hooks.onPut(key, putCount);
                puts.push({ key, first: value[0], length: value.byteLength });
                r2.set(key, new Uint8Array(value));
            },
            delete: async (key) => { r2.delete(key); },
        },
    };
    return { env, db, kv, r2, puts };
}

function req(path, { method = 'GET', headers = {}, body } = {}) {
    const h = new Headers(headers);
    h.set('x-dev-user', ALICE);
    return new Request(ORIGIN + path, { method, headers: h, body });
}

function postProject(body, name, id = ID, folderId) {
    const headers = {
        'x-project-id': id,
        'x-project-name': encodeURIComponent(name),
    };
    if (folderId) headers['x-folder-id'] = folderId;
    return req('/api/v2/projects', { method: 'POST', headers, body });
}

const listAll = async (env) => {
    const res = await handleV1(req('/api/v2/projects?folder=all'), env);
    expect(res.status).toBe(200);
    return (await res.json()).projects;
};
const projectRow = (db) =>
    db.db.prepare('SELECT name, size, pending, pending_name, pending_size, committed, folder_id, blob_key FROM projects WHERE id = ?').get(ID) ?? null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('v2 save/metadata visibility', () => {
    test('overwrite list keeps the committed metadata until the blob write commits; download waits and returns new bytes', async () => {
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
        armed = true; // arm the gate for the next save (the overwrite)

        const saveB = handleV1(postProject(BODY_B, 'Beta'), env);
        await putGate.started;

        // Mid-upload: list still shows the committed previous version, not the target.
        let listed = await listAll(env);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ name: 'Alpha', size: BODY_A.byteLength });
        expect(projectRow(db)).toMatchObject({
            name: 'Alpha', size: BODY_A.byteLength, pending: 1,
            pending_name: 'Beta', pending_size: BODY_B.byteLength,
        });

        // Download must not return old bytes now or new bytes before commit; it waits.
        let getDone = false;
        const getP = handleV1(req('/api/v2/projects/' + ID), env).then(async (res) => {
            getDone = true;
            return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
        });
        await sleep(40);
        expect(getDone).toBe(false);

        putGate.release();
        expect((await saveB).status).toBe(200);
        const got = await getP;
        expect(got.status).toBe(200);
        expect(Array.from(got.bytes)).toEqual(Array.from(BODY_B));
        expect(Array.from(r2.get(projectRow(db).blob_key))).toEqual(Array.from(BODY_B));
        listed = await listAll(env);
        expect(listed[0]).toMatchObject({ name: 'Beta', size: BODY_B.byteLength });
    });

    test('a new project is hidden from lists until its first blob write commits', async () => {
        const putGate = gate();
        let gated = false;
        const { env } = makeEnv({
            onPut: async () => {
                if (gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });

        const save = handleV1(postProject(BODY_A, 'Fresh'), env);
        await putGate.started;
        expect(await listAll(env)).toEqual([]);

        let getDone = false;
        const getP = handleV1(req('/api/v2/projects/' + ID), env).then(async (res) => {
            getDone = true;
            return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
        });
        await sleep(40);
        expect(getDone).toBe(false);

        putGate.release();
        expect((await save).status).toBe(200);
        const got = await getP;
        expect(got.status).toBe(200);
        expect(Array.from(got.bytes)).toEqual(Array.from(BODY_A));
        const listed = await listAll(env);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ name: 'Fresh', size: BODY_A.byteLength });
    });

    test('download still blocked past the wait budget answers 409 while the save is stuck', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        armed = true;

        const save = handleV1(postProject(BODY_B, 'Beta'), env);
        await putGate.started;

        const getRes = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(getRes.status).toBe(409);
        await expect(getRes.json()).resolves.toEqual({ error: 'save in progress, please retry' });

        putGate.release();
        expect((await save).status).toBe(200);
        const after = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(after.status).toBe(200);
        expect(Array.from(new Uint8Array(await after.arrayBuffer()))).toEqual(Array.from(BODY_B));
    }, 10000);

    test('failed overwrite write rolls back to the previous metadata and readable blob', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let failNextNewKeyPut = false;
        const { env, db } = makeEnv({
            onPut: async (key) => {
                if (failNextNewKeyPut && key.startsWith('projects/')) {
                    failNextNewKeyPut = false;
                    throw new Error('injected R2 put failure');
                }
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        failNextNewKeyPut = true;

        const res = await handleV1(postProject(BODY_B, 'Beta'), env);
        expect(res.status).toBe(500);

        expect(projectRow(db)).toMatchObject({
            name: 'Alpha', size: BODY_A.byteLength, pending: 0,
            pending_name: null, pending_size: null,
        });
        const listed = await listAll(env);
        expect(listed[0]).toMatchObject({ name: 'Alpha', size: BODY_A.byteLength });
        const getRes = await handleV1(req('/api/v2/projects/' + ID), env);
        expect(getRes.status).toBe(200);
        expect(Array.from(new Uint8Array(await getRes.arrayBuffer()))).toEqual(Array.from(BODY_A));

        // Retry succeeds and flips everything together.
        expect((await handleV1(postProject(BODY_B, 'Beta'), env)).status).toBe(200);
        expect(projectRow(db)).toMatchObject({ name: 'Beta', size: BODY_B.byteLength, pending: 0 });
        spy.mockRestore();
    });

    test('failed first save of a new project removes the hidden row and staged blobs', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        let fail = true;
        const { env, db, r2, kv } = makeEnv({
            onPut: async () => {
                if (fail) { fail = false; throw new Error('injected R2 put failure'); }
            },
        });
        const res = await handleV1(postProject(BODY_A, 'Fresh'), env);
        expect(res.status).toBe(500);
        expect(projectRow(db)).toBeNull();
        expect(await listAll(env)).toEqual([]);
        expect(r2.size).toBe(0);
        expect(kv.size).toBe(0);
        spy.mockRestore();
    });

    test('in-flight target size reserves quota while visible size is still the old one', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env, db } = makeEnv({
            maxOwnerBytes: 20,
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        // 12-byte project fills 12 of the 20-byte quota.
        expect((await handleV1(postProject(new Uint8Array(12).fill(1), 'Alpha'), env)).status).toBe(200);
        armed = true;

        // Overwrite with 20 bytes reserves the full quota before its blob is written.
        const grow = handleV1(postProject(new Uint8Array(20).fill(3), 'Grown'), env);
        await putGate.started;
        expect(projectRow(db)).toMatchObject({ name: 'Alpha', size: 12, pending: 1, pending_size: 20 });

        const other = await handleV1(postProject(BODY_A, 'Other', ID_B), env);
        expect(other.status).toBe(413);
        await expect(other.json()).resolves.toMatchObject({
            error: 'storage quota exceeded', size: BODY_A.byteLength,
            currentTotal: 20, maxOwnerBytes: 20,
        });

        putGate.release();
        expect((await grow).status).toBe(200);
        expect(projectRow(db)).toMatchObject({ name: 'Grown', size: 20, pending: 0 });
    });

    test('rename during an in-flight overwrite survives the save commit', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        armed = true;

        const save = handleV1(postProject(BODY_B, 'Beta'), env);
        await putGate.started;
        const renameRes = await handleV1(req('/api/v2/projects/' + ID + '/rename', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'Gamma' }),
        }), env);
        expect(renameRes.status).toBe(200);

        putGate.release();
        expect((await save).status).toBe(200);
        const listed = await listAll(env);
        expect(listed[0]).toMatchObject({ name: 'Gamma', size: BODY_B.byteLength });
    });

    test('folder deleted during an in-flight save: commit falls back to root instead of dangling', async () => {
        const putGate = gate();
        let gated = false;
        let armed = false;
        const { env, db } = makeEnv({
            onPut: async () => {
                if (!armed || gated) return;
                gated = true;
                putGate.markStarted();
                await putGate.promise;
            },
        });
        expect((await handleV1(postProject(BODY_A, 'Alpha'), env)).status).toBe(200);
        const folderRes = await handleV1(req('/api/v2/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'Doomed' }),
        }), env);
        expect(folderRes.status).toBe(201);
        const folderId = (await folderRes.json()).id;
        armed = true;

        const save = handleV1(postProject(BODY_B, 'Beta', ID, folderId), env);
        await putGate.started;
        const delFolder = await handleV1(req('/api/v2/folders/' + folderId, { method: 'DELETE' }), env);
        expect(delFolder.status).toBe(200);

        putGate.release();
        expect((await save).status).toBe(200);
        expect(projectRow(db)).toMatchObject({ name: 'Beta', size: BODY_B.byteLength, folder_id: null });
        const listed = await listAll(env);
        expect(listed[0]).toMatchObject({ name: 'Beta', folder_id: null });
    });
});
