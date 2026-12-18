'use strict';

// Ownership/authorization tests for the v2 D1 folder+project API (server/src/v2.js).
//
// This module is a Cloudflare Worker ES module (`import`/`export`), so it's loaded here
// via a dynamic import() rather than `require()` — Node's module-syntax auto-detection
// (no Babel/transform needed) reparses it as ESM on the fly. D1/R2/KV are simulated with
// minimal in-memory fakes scoped to exactly the query shapes v2.js actually issues; this
// is not a general SQL engine, just enough to exercise the ownership-enforcement logic
// end-to-end through the real `handleV2` router.

let handleV2;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

// ─── Fake D1 ────────────────────────────────────────────────────────────────────

class FakeD1 {
    constructor() {
        this.folders = [];
        this.projects = [];
    }
    prepare(sql) {
        return new FakeStatement(this, sql.replace(/\s+/g, ' ').trim());
    }
}

class FakeStatement {
    constructor(db, sql) {
        this.db = db;
        this.sql = sql;
        this.args = [];
    }
    bind(...args) {
        this.args = args;
        return this;
    }
    async first() {
        return this._select()[0] || null;
    }
    async all() {
        return { results: this._select() };
    }
    async run() {
        return { meta: { changes: this._write() } };
    }

    _select() {
        const { sql, args, db } = this;

        if (sql.startsWith('SELECT parent_id FROM folders WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.folders.filter(f => f.id === id && f.owner === owner);
        }
        if (sql.startsWith('SELECT id, name, parent_id, owner, created_at, updated_at FROM folders WHERE owner = ?')) {
            const [owner] = args;
            return db.folders.filter(f => f.owner === owner).sort((a, b) => a.name.localeCompare(b.name));
        }
        if (sql.startsWith('SELECT id FROM folders WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.folders.filter(f => f.id === id && f.owner === owner);
        }
        if (sql.includes('WITH RECURSIVE subfolders')) {
            const [rootId, owner1, owner2] = args;
            const all = db.folders;
            const ids = new Set();
            const root = all.find(f => f.id === rootId && f.owner === owner1);
            if (root) {
                ids.add(root.id);
                let changed = true;
                while (changed) {
                    changed = false;
                    for (const f of all) {
                        if (f.owner === owner2 && ids.has(f.parent_id) && !ids.has(f.id)) {
                            ids.add(f.id);
                            changed = true;
                        }
                    }
                }
            }
            return [...ids].map(id => ({ id }));
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE owner = ? AND committed = 1')) {
            const [owner] = args;
            return db.projects.filter(p => p.owner === owner && p.committed !== 0).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id = ? AND owner = ? AND committed = 1')) {
            const [folderId, owner] = args;
            return db.projects.filter(p => p.folder_id === folderId && p.owner === owner && p.committed !== 0);
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id IS NULL AND owner = ? AND committed = 1')) {
            const [owner] = args;
            return db.projects.filter(p => p.folder_id == null && p.owner === owner && p.committed !== 0);
        }
        if (sql.startsWith('SELECT owner FROM projects WHERE id = ?')) {
            const [id] = args;
            return db.projects.filter(p => p.id === id).map(p => ({ owner: p.owner }));
        }
        if (sql.startsWith('SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?')) {
            const [id] = args;
            return db.projects.filter(p => p.id === id).map(p => ({
                owner: p.owner, blob_key: p.blob_key ?? null, pending_blob_key: p.pending_blob_key ?? null,
            }));
        }
        if (sql.startsWith('SELECT blob_key FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ blob_key: p.blob_key ?? null }));
        }
        if (sql.startsWith('SELECT id FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner).map(p => ({ id: p.id }));
        }
        if (sql.startsWith('SELECT id, owner FROM projects WHERE id = ?')) {
            const [id] = args;
            return db.projects.filter(p => p.id === id).map(p => ({ id: p.id, owner: p.owner }));
        }
        if (sql.startsWith('SELECT COALESCE(SUM(') && sql.includes('FROM projects WHERE owner = ? AND id != ?')) {
            const [owner, excludeId] = args;
            const total = db.projects
                .filter(p => p.owner === owner && p.id !== excludeId)
                .reduce((sum, p) => sum + ((p.pending || 0) > 0 && p.pending_size != null ? p.pending_size : p.size), 0);
            return [{ total }];
        }
        if (sql.startsWith('SELECT pending, committed FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending: p.pending || 0, committed: p.committed ?? 1 }));
        }
        if (sql.startsWith('SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending: p.pending || 0, committed: p.committed ?? 1, blob_key: p.blob_key ?? null }));
        }
        if (sql.startsWith('SELECT pending, pending_at, committed, pending_blob_key FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({
                    pending: p.pending || 0, pending_at: p.pending_at ?? null,
                    committed: p.committed ?? 1, pending_blob_key: p.pending_blob_key ?? null,
                }));
        }
        if (sql.startsWith('SELECT pending, pending_at, committed FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending: p.pending || 0, pending_at: p.pending_at ?? null, committed: p.committed ?? 1 }));
        }
        if (sql.startsWith('SELECT pending_at FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending_at: p.pending_at ?? null }));
        }
        if (sql.startsWith('SELECT pending FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending: p.pending || 0 }));
        }
        throw new Error('FakeD1: unhandled SELECT: ' + sql);
    }

    _write() {
        const { sql, args, db } = this;

        if (sql.startsWith('INSERT INTO folders')) {
            const [id, name, parent_id, owner] = args;
            db.folders.push({ id, name, parent_id: parent_id || null, owner, created_at: 'now', updated_at: 'now' });
            return 1;
        }
        if (sql.startsWith('UPDATE folders SET name = ?, updated_at = datetime(\'now\') WHERE id = ? AND owner = ?')) {
            const [name, id, owner] = args;
            const f = db.folders.find(x => x.id === id && x.owner === owner);
            if (!f) return 0;
            f.name = name;
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET folder_id = NULL')) {
            // last bound arg is owner; everything before it is the IN(...) id list
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            let changed = 0;
            db.projects.forEach(p => {
                if (ids.includes(p.folder_id) && p.owner === owner) { p.folder_id = null; changed++; }
            });
            return changed;
        }
        if (sql.startsWith('DELETE FROM folders WHERE id IN')) {
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            const before = db.folders.length;
            db.folders = db.folders.filter(f => !(ids.includes(f.id) && f.owner === owner));
            return before - db.folders.length;
        }
        if (sql.startsWith('INSERT INTO projects')) {
            const [id, name, folder_id, size, owner, pending_name, pending_folder_id, pending_size] = args;
            const pending_at = args[8];
            const pending_blob_key = args[9];
            const row = db.projects.find(p => p.id === id);
            if (row) {
                if (row.owner !== owner || (row.pending || 0) > 0) return 0;
                Object.assign(row, { pending: 1, pending_name, pending_folder_id, pending_size, pending_at, pending_blob_key });
                return 1;
            }
            db.projects.push({
                id, name, folder_id: folder_id || null, size, owner, pending: 1,
                pending_name, pending_folder_id: pending_folder_id || null,
                pending_size, committed: 0, pending_at, pending_blob_key,
                created_at: 'now', updated_at: 'now',
            });
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET name = pending_name')) {
            const [owner, id, owner2] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner2);
            if (!p || !(p.pending > 0)) return 0;
            Object.assign(p, {
                name: p.pending_name, folder_id: p.pending_folder_id || null,
                size: p.pending_size, pending: 0, committed: 1,
                blob_key: p.pending_blob_key ?? null,
                pending_name: null, pending_folder_id: null, pending_size: null,
                pending_at: null, pending_blob_key: null,
            });
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET pending = CASE WHEN pending > 0')) {
            const [id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            p.pending = p.pending > 0 ? p.pending - 1 : 0;
            p.pending_name = p.pending_folder_id = p.pending_size = null;
            p.pending_at = null;
            p.pending_blob_key = null;
            return 1;
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0')) {
            const [id, owner] = args;
            const before = db.projects.length;
            db.projects = db.projects.filter(p => !(p.id === id && p.owner === owner && p.committed === 0));
            return before - db.projects.length;
        }
        if (sql.startsWith('UPDATE projects SET name = ?, folder_id = ?, size = ?')) {
            const [name, folder_id, size, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            Object.assign(p, { name, folder_id: folder_id || null, size });
            return 1;
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            const before = db.projects.length;
            db.projects = db.projects.filter(p => !(p.id === id && p.owner === owner));
            return before - db.projects.length;
        }
        if (sql.startsWith('UPDATE projects SET folder_id = ?, pending_folder_id = CASE')) {
            const [folder_id, pending_folder_id, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            if (folder_id != null && !db.folders.some(f => f.id === folder_id && f.owner === owner)) return 0;
            p.folder_id = folder_id || null;
            if ((p.pending || 0) > 0) p.pending_folder_id = pending_folder_id || null;
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET name = ?, pending_name = CASE')) {
            const [name, pending_name, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            p.name = name;
            if ((p.pending || 0) > 0) p.pending_name = pending_name;
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET pending = pending - 1')) {
            const [id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (p && (p.pending || 0) > 0) { p.pending -= 1; return 1; }
            return 0;
        }
        if (sql.startsWith('INSERT OR IGNORE INTO project_tombstones')) {
            const [id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            return p ? 1 : 0;
        }
        if (sql.startsWith('DELETE FROM project_tombstones')) {
            return 1;
        }
        throw new Error('FakeD1: unhandled write: ' + sql);
    }
}

// ─── Fake R2 / KV ───────────────────────────────────────────────────────────────

function makeFakeR2() {
    const store = new Map();
    return {
        async put(key, value) { store.set(key, value); },
        async get(key) {
            if (!store.has(key)) return null;
            return { body: store.get(key) };
        },
        async delete(key) { store.delete(key); },
        _store: store,
    };
}

function makeFakeKV() {
    const store = new Map();
    return {
        async put(key, value) { store.set(key, value); },
        async get(key) { return store.has(key) ? store.get(key) : null; },
        async delete(key) { store.delete(key); },
    };
}

function makeEnv(overrides = {}) {
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        PROJECT_DB: new FakeD1(),
        SNAP_R2: makeFakeR2(),
        SNAP_KV: makeFakeKV(),
        MAX_SNAPSHOT_BYTES: '26214400',
        ...overrides,
    };
}

function req(method, path, { user, body, headers } = {}) {
    const h = new Headers(headers || {});
    if (user) h.set('x-dev-user', user);
    let init = { method, headers: h };
    if (body !== undefined) {
        init.body = typeof body === 'string' ? body : JSON.stringify(body);
        if (typeof body !== 'string') h.set('content-type', 'application/json');
    }
    return new Request('https://example.test' + path, init);
}

// A valid-looking 32-byte-random-derived token id (matches /^[A-Za-z0-9_-]{20,64}$/).
let idCounter = 0;
function fakeId() {
    idCounter++;
    return 'tok_' + 'x'.repeat(20) + idCounter;
}

// ─── Tests ──────────────────────────────────────────────────────────────────────

describe('v2 API ownership enforcement', () => {
    let env;
    const ALICE = 'alice@example.com';
    const BOB = 'bob@example.com';

    beforeEach(() => {
        env = makeEnv();
    });

    async function createFolder(user, name, parentId) {
        const res = await handleV2(req('POST', '/api/v2/folders', { user, body: { name, parent_id: parentId || null } }), env);
        return res.status === 201 ? await res.json() : { __status: res.status };
    }

    async function createProject(user, { id, name, folderId, size } = {}) {
        const headers = {};
        if (id) headers['x-project-id'] = id;
        if (name) headers['x-project-name'] = name;
        if (folderId) headers['x-folder-id'] = folderId;
        const body = 'x'.repeat(size || 10);
        const res = await handleV2(req('POST', '/api/v2/projects', { user, body, headers }), env);
        const json = await res.json();
        return { status: res.status, json };
    }

    test('listFolders only returns the caller\'s own folders', async () => {
        await createFolder(ALICE, 'Alice Folder');
        await createFolder(BOB, 'Bob Folder');

        const res = await handleV2(req('GET', '/api/v2/folders', { user: ALICE }), env);
        const data = await res.json();
        expect(data.folders).toHaveLength(1);
        expect(data.folders[0].name).toBe('Alice Folder');
    });

    test('createFolder rejects nesting under another owner\'s folder', async () => {
        const bobFolder = await createFolder(BOB, 'Bob Root');
        const res = await handleV2(
            req('POST', '/api/v2/folders', { user: ALICE, body: { name: 'Sneaky', parent_id: bobFolder.id } }),
            env
        );
        expect(res.status).toBe(404);
    });

    test('renameFolder on another owner\'s folder returns 404 and does not rename', async () => {
        const bobFolder = await createFolder(BOB, 'Original Name');
        const res = await handleV2(
            req('PATCH', '/api/v2/folders/' + bobFolder.id, { user: ALICE, body: { name: 'Hijacked' } }),
            env
        );
        expect(res.status).toBe(404);
        expect(env.PROJECT_DB.folders.find(f => f.id === bobFolder.id).name).toBe('Original Name');
    });

    test('deleteFolder on another owner\'s folder returns 404 and does not delete', async () => {
        const bobFolder = await createFolder(BOB, 'Bob Folder');
        const res = await handleV2(req('DELETE', '/api/v2/folders/' + bobFolder.id, { user: ALICE }), env);
        expect(res.status).toBe(404);
        expect(env.PROJECT_DB.folders.some(f => f.id === bobFolder.id)).toBe(true);
    });

    test('listProjects only returns the caller\'s own projects (folder=all)', async () => {
        await createProject(ALICE, { id: fakeId(), name: 'Alice Proj' });
        await createProject(BOB, { id: fakeId(), name: 'Bob Proj' });

        const res = await handleV2(req('GET', '/api/v2/projects?folder=all', { user: ALICE }), env);
        const data = await res.json();
        expect(data.projects).toHaveLength(1);
        expect(data.projects[0].name).toBe('Alice Proj');
    });

    // The folder-scoped and root listings are separate SQL statements from folder=all.
    // Each one carries its own owner predicate, so each one needs its own assertion:
    // dropping owner = ? from just one branch would still pass the folder=all test.
    test('listProjects with no folder param returns only the caller\'s own root projects', async () => {
        await createProject(ALICE, { id: fakeId(), name: 'Alice Root' });
        await createProject(BOB, { id: fakeId(), name: 'Bob Root' });

        const res = await handleV2(req('GET', '/api/v2/projects', { user: ALICE }), env);
        const data = await res.json();
        expect(data.projects.map(p => p.name)).toEqual(['Alice Root']);
    });

    test('listProjects in an own folder returns own projects and drops a foreign row with the same folder_id', async () => {
        const folder = await createFolder(ALICE, 'Alice Folder');
        await createProject(ALICE, { id: fakeId(), name: 'Alice In Folder', folderId: folder.id });
        // Simulates a corrupted or pre-ownership row that points at Alice's folder while
        // belonging to Bob: the folder predicate alone would hand it to Alice.
        env.PROJECT_DB.projects.push({
            id: fakeId(), name: 'Bob Injected', folder_id: folder.id, size: 3,
            owner: BOB, created_at: 'now', updated_at: 'now',
        });

        const res = await handleV2(
            req('GET', '/api/v2/projects?folder=' + folder.id, { user: ALICE }), env
        );
        const data = await res.json();
        expect(data.projects.map(p => p.name)).toEqual(['Alice In Folder']);
    });

    test('listProjects scoped to another owner\'s folder returns nothing', async () => {
        const bobFolder = await createFolder(BOB, 'Bob Folder');
        await createProject(BOB, { id: fakeId(), name: 'Bob Secret', folderId: bobFolder.id });

        const res = await handleV2(
            req('GET', '/api/v2/projects?folder=' + bobFolder.id, { user: ALICE }), env
        );
        expect((await res.json()).projects).toEqual([]);
    });

    test('listProjects keeps folder-scoped siblings apart when both owners share a folder name', async () => {
        const aliceFolder = await createFolder(ALICE, 'Projects');
        const bobFolder = await createFolder(BOB, 'Projects');
        await createProject(ALICE, { id: fakeId(), name: 'Alice Mine', folderId: aliceFolder.id });
        await createProject(BOB, { id: fakeId(), name: 'Bob Mine', folderId: bobFolder.id });

        const res = await handleV2(
            req('GET', '/api/v2/projects?folder=' + aliceFolder.id, { user: ALICE }), env
        );
        expect((await res.json()).projects.map(p => p.name)).toEqual(['Alice Mine']);
    });

    test('listFolders nests own children and never attaches a foreign folder row', async () => {
        const root = await createFolder(ALICE, 'Alice Root');
        const child = await createFolder(ALICE, 'Alice Child', root.id);
        // Same corruption shape as the project case: a foreign row pointing into the
        // caller's tree must not be attached to it (or appear anywhere in the response).
        env.PROJECT_DB.folders.push({
            id: fakeId(), name: 'Bob Injected Folder', parent_id: root.id, owner: BOB,
            created_at: 'now', updated_at: 'now',
        });

        const res = await handleV2(req('GET', '/api/v2/folders', { user: ALICE }), env);
        const data = await res.json();
        expect(data.folders.map(f => f.name)).toEqual(['Alice Root']);
        expect(data.folders[0].children.map(f => f.id)).toEqual([child.id]);
        expect(JSON.stringify(data)).not.toContain('Bob Injected Folder');
    });

    test('listFolders places a caller folder whose parent is missing at the root, not under a foreign row', async () => {
        const bobFolder = await createFolder(BOB, 'Bob Root');
        // A caller-owned row with a parent_id that is not in the caller's own tree (for
        // example a legacy link to a folder that used to exist) must surface as a root
        // instead of vanishing from the response.
        env.PROJECT_DB.folders.push({
            id: fakeId(), name: 'Alice Orphan', parent_id: bobFolder.id, owner: ALICE,
            created_at: 'now', updated_at: 'now',
        });

        const res = await handleV2(req('GET', '/api/v2/folders', { user: ALICE }), env);
        const data = await res.json();
        expect(data.folders.map(f => f.name)).toEqual(['Alice Orphan']);
        expect(JSON.stringify(data)).not.toContain('Bob Root');
    });

    test('fetchProject on another owner\'s project returns 404', async () => {
        const id = fakeId();
        await createProject(BOB, { id, name: 'Bob Secret' });
        const res = await handleV2(req('GET', '/api/v2/projects/' + id, { user: ALICE }), env);
        expect(res.status).toBe(404);
    });

    test('fetchProject on own project succeeds', async () => {
        const id = fakeId();
        await createProject(ALICE, { id, name: 'Alice Proj' });
        const res = await handleV2(req('GET', '/api/v2/projects/' + id, { user: ALICE }), env);
        expect(res.status).toBe(200);
    });

    test('createProject cannot overwrite another owner\'s existing project id', async () => {
        const id = fakeId();
        await createProject(BOB, { id, name: 'Bob Original' });
        const { status, json } = await createProject(ALICE, { id, name: 'Alice Overwrite Attempt' });
        // 404, not 403: the route must not confirm that the id belongs to someone else.
        expect(status).toBe(404);
        expect(json).toEqual({ error: 'not found' });
        // Bob's project must be untouched
        const stillBob = env.PROJECT_DB.projects.find(p => p.id === id);
        expect(stillBob.owner).toBe(BOB);
        expect(stillBob.name).toBe('Bob Original');
    });

    test('deleteProject on another owner\'s project returns 404 and does not delete', async () => {
        const id = fakeId();
        await createProject(BOB, { id, name: 'Bob Proj' });
        const res = await handleV2(req('DELETE', '/api/v2/projects/' + id, { user: ALICE }), env);
        expect(res.status).toBe(404);
        expect(await res.clone().json()).toEqual({ error: 'not found' });
        expect(env.PROJECT_DB.projects.some(p => p.id === id)).toBe(true);
    });

    test('a foreign project id is indistinguishable from an unknown one', async () => {
        // Status + body for "exists but not mine" must match "never existed" on every
        // id-taking route, otherwise a caller can probe which ids are taken.
        const foreignId = fakeId();
        const unknownId = fakeId();
        await createProject(BOB, { id: foreignId, name: 'Bob Proj' });

        async function probe(method, id, opts = {}) {
            const res = await handleV2(req(method, '/api/v2/projects/' + id, { user: ALICE, ...opts }), env);
            return { status: res.status, body: await res.text() };
        }

        const fetchSame = [
            await probe('GET', foreignId),
            await probe('GET', unknownId),
        ];
        expect(fetchSame[0]).toEqual(fetchSame[1]);

        const deleteSame = [
            await probe('DELETE', foreignId),
            await probe('DELETE', unknownId),
        ];
        expect(deleteSame[0]).toEqual(deleteSame[1]);

        // rename/move already scope their UPDATE on owner, so both answer 404 alike.
        for (const kind of ['rename', 'move']) {
            const body = kind === 'rename' ? { name: 'Hijacked' } : { folder_id: null };
            const a = await probe('PATCH', foreignId + '/' + kind, { body });
            const b = await probe('PATCH', unknownId + '/' + kind, { body });
            expect(a).toEqual(b);
            expect(a.status).toBe(404);
        }
        // The failed probes changed nothing on Bob's project.
        const stillBob = env.PROJECT_DB.projects.find(p => p.id === foreignId);
        expect(stillBob.name).toBe('Bob Proj');
    });

    test('deleteProject on own project succeeds', async () => {
        const id = fakeId();
        await createProject(ALICE, { id, name: 'Alice Proj' });
        const res = await handleV2(req('DELETE', '/api/v2/projects/' + id, { user: ALICE }), env);
        expect(res.status).toBe(200);
        expect(env.PROJECT_DB.projects.some(p => p.id === id)).toBe(false);
    });

    test('moveProject into another owner\'s folder returns 404', async () => {
        const id = fakeId();
        await createProject(ALICE, { id, name: 'Alice Proj' });
        const bobFolder = await createFolder(BOB, 'Bob Folder');
        const res = await handleV2(
            req('PATCH', '/api/v2/projects/' + id + '/move', { user: ALICE, body: { folder_id: bobFolder.id } }),
            env
        );
        expect(res.status).toBe(404);
    });

    test('renameProject on another owner\'s project returns 404 and does not rename', async () => {
        const id = fakeId();
        await createProject(BOB, { id, name: 'Bob Original' });
        const res = await handleV2(
            req('PATCH', '/api/v2/projects/' + id + '/rename', { user: ALICE, body: { name: 'Hijacked' } }),
            env
        );
        expect(res.status).toBe(404);
        expect(env.PROJECT_DB.projects.find(p => p.id === id).name).toBe('Bob Original');
    });

    test('folder nesting beyond MAX_FOLDER_DEPTH is rejected', async () => {
        let parentId = null;
        let lastStatus = 201;
        // MAX_FOLDER_DEPTH is 12; try to create 14 levels deep and confirm one fails.
        for (let i = 0; i < 14 && lastStatus !== 400; i++) {
            const res = await handleV2(
                req('POST', '/api/v2/folders', { user: ALICE, body: { name: 'Level ' + i, parent_id: parentId } }),
                env
            );
            lastStatus = res.status;
            if (res.status === 201) {
                const data = await res.json();
                parentId = data.id;
            }
        }
        expect(lastStatus).toBe(400);
    });

    test('createProject rejects uploads that would exceed the per-owner storage quota', async () => {
        env = makeEnv({ MAX_OWNER_STORAGE_BYTES: '100' });
        await createProject(ALICE, { id: fakeId(), name: 'First', size: 60 });
        const { status, json } = await createProject(ALICE, { id: fakeId(), name: 'Second', size: 60 });
        expect(status).toBe(413);
        expect(json.error).toBe('storage quota exceeded');
    });

    test('createProject allows uploads within the per-owner storage quota', async () => {
        env = makeEnv({ MAX_OWNER_STORAGE_BYTES: '1000' });
        await createProject(ALICE, { id: fakeId(), name: 'First', size: 60 });
        const { status } = await createProject(ALICE, { id: fakeId(), name: 'Second', size: 60 });
        expect(status).toBe(200);
    });

    // The 413 the owner met as "Cloud save failed: request failed (413): project too large"
    // was this cap: a real project had outgrown it. A refusal now names both sizes, because
    // "too large" alone does not tell anyone which number to move.
    test('createProject refuses a body over the single-upload cap, naming both sizes', async () => {
        env = makeEnv({ MAX_SNAPSHOT_BYTES: '1024' });
        const { status, json } = await createProject(ALICE, { id: fakeId(), name: 'Too Big', size: 2000 });
        expect(status).toBe(413);
        expect(json.error).toBe('project too large');
        expect(json.size).toBe(2000);
        expect(json.maxBytes).toBe(1024);
    });

    test('createProject accepts a body exactly at the cap', async () => {
        env = makeEnv({ MAX_SNAPSHOT_BYTES: '1024' });
        const { status } = await createProject(ALICE, { id: fakeId(), name: 'Exactly At', size: 1024 });
        expect(status).toBe(200);
    });

    test('an over-quota refusal names the stored total and the quota', async () => {
        env = makeEnv({ MAX_OWNER_STORAGE_BYTES: '100' });
        await createProject(ALICE, { id: fakeId(), name: 'First', size: 60 });
        const { status, json } = await createProject(ALICE, { id: fakeId(), name: 'Second', size: 60 });
        expect(status).toBe(413);
        expect(json.size).toBe(60);
        expect(json.currentTotal).toBe(60);
        expect(json.maxOwnerBytes).toBe(100);
    });

    // The client checks a payload against these numbers before uploading it, so what this
    // endpoint reports has to be the cap the upload path enforces — including the default a
    // deploy with no variables at all would use.
    test('GET /api/v2/limits reports the caps this deployment enforces', async () => {
        env = makeEnv({ MAX_SNAPSHOT_BYTES: '1024', MAX_OWNER_STORAGE_BYTES: '4096' });
        const res = await handleV2(req('GET', '/api/v2/limits', { user: ALICE }), env);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ maxSnapshotBytes: 1024, maxOwnerStorageBytes: 4096 });
    });

    test('GET /api/v2/limits falls back to the 64 MiB default when the deployment sets none', async () => {
        env = makeEnv({ MAX_SNAPSHOT_BYTES: undefined, MAX_OWNER_STORAGE_BYTES: undefined });
        const res = await handleV2(req('GET', '/api/v2/limits', { user: ALICE }), env);
        expect(await res.json()).toEqual({ maxSnapshotBytes: 67108864, maxOwnerStorageBytes: 1073741824 });
    });

    test('GET /api/v2/limits needs the caller to be authenticated', async () => {
        const res = await handleV2(req('GET', '/api/v2/limits', {}), env);
        expect(res.status).toBe(401);
    });

    test('unauthenticated requests are rejected before touching the database', async () => {
        const res = await handleV2(req('GET', '/api/v2/folders', {}), env);
        expect(res.status).toBe(401);
    });
});

// POST /api/v2/projects had a per-owner storage quota but no per-minute ceiling, so one signed
// in client could stream saves (each one two R2 puts + D1/KV rows) as fast as the edge took
// them. The handler now calls the shared limiter from lib/ratelimit.js with its own bucket.
describe('v2 project create rate limit', () => {
    const ALICE = 'alice@example.com';
    const IP = '203.0.113.7';

    function save(env, { ip = IP, id = fakeId(), size = 10 } = {}) {
        return handleV2(
            req('POST', '/api/v2/projects', {
                user: ALICE,
                body: 'x'.repeat(size),
                headers: { 'x-project-id': id, 'cf-connecting-ip': ip },
            }),
            env
        );
    }

    test('allows the per-minute budget, then answers 429 with Retry-After', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '2' });
        expect((await save(env)).status).toBe(200);
        expect((await save(env)).status).toBe(200);
        const refused = await save(env);
        expect(refused.status).toBe(429);
        expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
        const body = await refused.json();
        expect(body.error).toBe('rate limited');
        expect(body.retryAfter).toBeGreaterThan(0);
        expect(body.retryAfter).toBeLessThanOrEqual(60);
        expect(refused.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    });

    test('a refused save writes nothing', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '1' });
        expect((await save(env, { id: fakeId() })).status).toBe(200);
        const before = env.PROJECT_DB.projects.length;
        const r2Before = env.SNAP_R2._store.size;
        const refused = await save(env, { id: fakeId() });
        expect(refused.status).toBe(429);
        expect(env.PROJECT_DB.projects.length).toBe(before);
        expect(env.SNAP_R2._store.size).toBe(r2Before);
    });

    test('budgets are per client IP', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '1' });
        expect((await save(env, { ip: '198.51.100.1' })).status).toBe(200);
        expect((await save(env, { ip: '198.51.100.1' })).status).toBe(429);
        expect((await save(env, { ip: '198.51.100.2' })).status).toBe(200);
    });

    test('disabled when RATE_LIMIT_PER_MIN is 0 or unset', async () => {
        for (const perMin of ['0', undefined]) {
            const env = makeEnv({ RATE_LIMIT_PER_MIN: perMin });
            for (let i = 0; i < 5; i++) expect((await save(env)).status).toBe(200);
        }
    });
});

// GET /api/v2/limits verifies an Access JWT like every other auth route but was skipped
// by the per-IP throttle added to the rest (and to /api/me). The limiter runs before
// requireAuth with its own bucket, so junk tokens cannot force RSA/JWKS work and the
// one-per-load limits read never spends the listing budget.
describe('v2 limits route throttle', () => {
    const ALICE = 'alice@example.com';

    function limits(env, { ip = '203.0.113.7', user = ALICE } = {}) {
        return handleV2(
            req('GET', '/api/v2/limits', { user, headers: { 'cf-connecting-ip': ip } }),
            env
        );
    }

    test('allows the per-minute budget, then answers 429 with Retry-After', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '1' });
        expect((await limits(env)).status).toBe(200);
        const refused = await limits(env);
        expect(refused.status).toBe(429);
        expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
        const body = await refused.json();
        expect(body.error).toBe('rate limited');
        expect(body.retryAfter).toBeGreaterThan(0);
        expect(body.retryAfter).toBeLessThanOrEqual(60);
        expect(refused.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    });

    test('throttles before the auth check, so anonymous junk tokens are refused', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '1' });
        expect((await limits(env, { user: '' })).status).toBe(401);
        const refused = await limits(env, { user: '' });
        expect(refused.status).toBe(429);
    });

    test('budgets are per client IP and separate from the listing bucket', async () => {
        const env = makeEnv({ RATE_LIMIT_PER_MIN: '1' });
        expect((await limits(env, { ip: '198.51.100.1' })).status).toBe(200);
        expect((await limits(env, { ip: '198.51.100.1' })).status).toBe(429);
        expect((await limits(env, { ip: '198.51.100.2' })).status).toBe(200);
        // A spent limits bucket must not block a folder listing for the same client.
        const listing = await handleV2(
            req('GET', '/api/v2/folders', { user: ALICE, headers: { 'cf-connecting-ip': '198.51.100.1' } }),
            env
        );
        expect(listing.status).toBe(200);
    });

    test('disabled when RATE_LIMIT_PER_MIN is 0 or unset', async () => {
        for (const perMin of ['0', undefined]) {
            const env = makeEnv({ RATE_LIMIT_PER_MIN: perMin });
            for (let i = 0; i < 5; i++) expect((await limits(env)).status).toBe(200);
        }
    });
});
