'use strict';

// Write-route rejection matrix (item 144).
//
// Every v1/v2 write route answers a rejected request (400/401/403/404/405/413/429) with:
//   1. the shared security-header set from lib/http.js securityHeaders(),
//   2. a JSON body carrying a string `error` and no internal detail,
//   3. no change to R2 objects, KV records or D1 rows.
//
// The routes are driven through their real handlers (v1) and the real v2 router, with
// counting in-memory storage. A snapshot of all storage is compared before/after each
// rejected call. Rate-limit bucket keys (`rl:*`) are excluded: the throttle's own counter
// is expected to advance, it is not user data.

let projects, createSnapshot, deleteSnapshot, handleV2;
let MAX_JSON_BODY_BYTES;
const { createHash } = require('node:crypto');
// Snapshot metadata is stored under sha256(token); node:crypto matches the Worker's hex.
const metaKey = (token) => createHash('sha256').update(token).digest('hex');

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
    ({ createSnapshot } = await import('../../server/src/create-snapshot.js'));
    ({ deleteSnapshot } = await import('../../server/src/snapshots.js'));
    ({ handleV2 } = await import('../../server/src/v2.js'));
    ({ MAX_JSON_BODY_BYTES } = await import('../../server/src/lib/json-body.js'));
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const ID = 'A'.repeat(43);
const OTHER_ID = 'B'.repeat(43);
const FOLDER_ID = 'F'.repeat(43);
const TOKEN = 'T'.repeat(43);

// ─── Minimal in-memory D1 that understands the queries these routes issue ──────

class MemDB {
    constructor({ folders = [], projects = [] } = {}) {
        this.folders = folders;
        this.projects = projects;
    }
    prepare(sql) {
        return new MemStmt(this, sql.replace(/\s+/g, ' ').trim());
    }
}

class MemStmt {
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
        return this._rows()[0] || null;
    }
    async all() {
        return { results: this._rows() };
    }
    async run() {
        return { meta: { changes: this._write() } };
    }
    _rows() {
        const { sql, args, db } = this;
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
        if (sql.startsWith('SELECT id, owner FROM projects WHERE id = ?')) {
            const [id] = args;
            return db.projects.filter(p => p.id === id).map(p => ({ id: p.id, owner: p.owner }));
        }
        if (sql.startsWith('SELECT id FROM folders WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.folders.filter(f => f.id === id && f.owner === owner);
        }
        if (sql.startsWith('SELECT parent_id FROM folders WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.folders.filter(f => f.id === id && f.owner === owner);
        }
        if (sql.startsWith('SELECT COALESCE(SUM(') && sql.includes('FROM projects WHERE owner = ? AND id != ?')) {
            const [owner, excludeId] = args;
            const total = db.projects
                .filter(p => p.owner === owner && p.id !== excludeId)
                .reduce((sum, p) => sum + p.size, 0);
            return [{ total }];
        }
        if (sql.startsWith('SELECT pending FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            return db.projects.filter(p => p.id === id && p.owner === owner)
                .map(p => ({ pending: p.pending || 0 }));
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
        if (sql.includes('WITH RECURSIVE subfolders')) {
            const [rootId, owner1, owner2] = args;
            const ids = new Set();
            const root = db.folders.find(f => f.id === rootId && f.owner === owner1);
            if (root) {
                ids.add(root.id);
                let changed = true;
                while (changed) {
                    changed = false;
                    for (const f of db.folders) {
                        if (f.owner === owner2 && ids.has(f.parent_id) && !ids.has(f.id)) {
                            ids.add(f.id);
                            changed = true;
                        }
                    }
                }
            }
            return [...ids].map(id => ({ id }));
        }
        throw new Error('MemDB: unhandled SELECT: ' + sql);
    }
    _write() {
        const { sql, args, db } = this;
        if (sql.startsWith("UPDATE folders SET name = ?, updated_at = datetime('now') WHERE id = ? AND owner = ?")) {
            const [name, id, owner] = args;
            const f = db.folders.find(x => x.id === id && x.owner === owner);
            if (!f) return 0;
            f.name = name;
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET folder_id = ?, pending_folder_id = CASE')) {
            const [folderId, pendingFolderId, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            p.folder_id = folderId || null;
            if ((p.pending || 0) > 0) p.pending_folder_id = pendingFolderId || null;
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET name = ?, pending_name = CASE')) {
            const [name, pendingName, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            p.name = name;
            if ((p.pending || 0) > 0) p.pending_name = pendingName;
            return 1;
        }
        if (sql.startsWith('INSERT INTO folders')) {
            const [id, name, parent_id, owner] = args;
            db.folders.push({ id, name, parent_id: parent_id || null, owner });
            return 1;
        }
        if (sql.startsWith('INSERT INTO projects')) {
            const [id, name, folder_id, size, owner, pending_name, pending_folder_id, pending_size] = args;
            const row = db.projects.find(p => p.id === id);
            if (row) {
                if (row.owner !== owner || (row.pending || 0) > 0) return 0;
                Object.assign(row, { pending: 1, pending_name, pending_folder_id, pending_size });
                return 1;
            }
            db.projects.push({
                id, name, folder_id: folder_id || null, size, owner, pending: 1,
                pending_name, pending_folder_id: pending_folder_id || null,
                pending_size, committed: 0,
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
                pending_name: null, pending_folder_id: null, pending_size: null,
            });
            return 1;
        }
        if (sql.startsWith('UPDATE projects SET pending = CASE WHEN pending > 0')) {
            const [id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            p.pending = p.pending > 0 ? p.pending - 1 : 0;
            p.pending_name = p.pending_folder_id = p.pending_size = null;
            return 1;
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0')) {
            const [id, owner] = args;
            const before = db.projects.length;
            db.projects = db.projects.filter(p => !(p.id === id && p.owner === owner && p.committed === 0));
            return before - db.projects.length;
        }
        if (sql.startsWith('UPDATE projects SET folder_id = NULL')) {
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            let n = 0;
            db.projects.forEach(p => {
                if (ids.includes(p.folder_id) && p.owner === owner) { p.folder_id = null; n++; }
            });
            return n;
        }
        if (sql.startsWith('DELETE FROM folders WHERE id IN')) {
            const owner = args[args.length - 1];
            const ids = args.slice(0, -1);
            const before = db.folders.length;
            db.folders = db.folders.filter(f => !(ids.includes(f.id) && f.owner === owner));
            return before - db.folders.length;
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ? AND owner = ?')) {
            const [id, owner] = args;
            const before = db.projects.length;
            db.projects = db.projects.filter(p => !(p.id === id && p.owner === owner));
            return before - db.projects.length;
        }
        if (sql.startsWith('UPDATE projects SET name = ?, folder_id = ?, size = ?')) {
            const [name, folder_id, size, id, owner] = args;
            const p = db.projects.find(x => x.id === id && x.owner === owner);
            if (!p) return 0;
            Object.assign(p, { name, folder_id: folder_id || null, size });
            return 1;
        }
        if (sql.startsWith('DELETE FROM projects WHERE id = ?')) {
            const [id] = args;
            const before = db.projects.length;
            db.projects = db.projects.filter(p => p.id !== id);
            return before - db.projects.length;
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
        throw new Error('MemDB: unhandled write: ' + sql);
    }
}

// ─── Env with snapshot-able storage ────────────────────────────────────────────

function makeEnv({ db = {}, r2 = {}, kv = {}, extra = {} } = {}) {
    const dbObj = new MemDB(db);
    const r2Map = new Map(Object.entries(r2));
    const kvMap = new Map(Object.entries(kv));
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '5000',
        PROJECT_DB: dbObj,
        SNAP_R2: {
            get: async (key) => (r2Map.has(key) ? { body: r2Map.get(key) } : null),
            put: async (key, value) => { r2Map.set(key, value); },
            delete: async (key) => { r2Map.delete(key); },
        },
        SNAP_KV: {
            get: async (key) => (kvMap.has(key) ? kvMap.get(key) : null),
            put: async (key, value) => { kvMap.set(key, value); },
            delete: async (key) => { kvMap.delete(key); },
        },
        ...extra,
    };
    env.snapshot = () => JSON.stringify({
        db: { folders: dbObj.folders, projects: dbObj.projects },
        r2: [...r2Map.entries()],
        kv: [...kvMap.entries()].filter(([k]) => !k.startsWith('rl:')).sort(([a], [b]) => a.localeCompare(b)),
    });
    env.kvMap = kvMap;
    return env;
}

function streamBody(bytes) {
    const chunk = new Uint8Array(512).fill(65);
    let sent = 0;
    return new ReadableStream({
        pull(controller) {
            if (sent >= bytes) { controller.close(); return; }
            sent += chunk.length;
            controller.enqueue(chunk);
        },
    });
}

function v1Req(path, { method = 'POST', user = OWNER, headers = {}, body } = {}) {
    const h = new Headers(headers);
    if (user) h.set('x-dev-user', user);
    const init = { method, headers: h };
    if (body !== undefined) {
        const isStream = typeof body === 'object' && body !== null && typeof body.getReader === 'function';
        init.body = body;
        if (isStream) init.duplex = 'half';
    }
    return new Request('https://share.example.com' + path, init);
}

function v2Req(path, { method = 'POST', user = OWNER, headers = {}, body } = {}) {
    return v1Req(path, { method, user, headers, body });
}

const INTERNAL_DETAIL = /ACCESS_TEAM_DOMAIN|ACCESS_AUD|JWKS|TypeError|ReferenceError| at |stack|SQLITE|D1_|R2_|bucket|env\.|colleague/i;

function expectCommon(res, body, status) {
    expect(res.status).toBe(status);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('permissions-policy')).toBeTruthy();
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(typeof body.error).toBe('string');
    expect(body.error.length).toBeGreaterThan(0);
    expect(body.error).not.toMatch(INTERNAL_DETAIL);
    if (status === 429) {
        expect(body.error).toBe('rate limited');
        expect(Number.isInteger(body.retryAfter) && body.retryAfter > 0).toBe(true);
        expect(res.headers.get('retry-after')).toBe(String(body.retryAfter));
    }
}

// One rejected case. `call` receives the env and returns the Response.
function rejected(label, status, { env, call, expectBody }) {
    test(label, async () => {
        const before = env.snapshot();
        const res = await call(env);
        const body = await res.json();
        expectCommon(res, body, status);
        if (expectBody) expect(body).toMatchObject(expectBody);
        expect(env.snapshot()).toBe(before);
    });
}

// A 429 case: first call spends the 1/minute budget, second must be refused.
function throttled(label, { env, call }) {
    test(label, async () => {
        await call(env);
        const before = env.snapshot();
        const res = await call(env);
        const body = await res.json();
        expectCommon(res, body, 429);
        expect(env.snapshot()).toBe(before);
    });
}

// ─── v1 POST /api/projects ─────────────────────────────────────────────────────

describe('v1 POST /api/projects rejections', () => {
    const body = new Uint8Array([1, 2, 3]);

    rejected('401 anonymous', 401, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', { user: '', body }), e),
    });

    rejected('403 cross-origin', 403, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', {
            body, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        }), e),
    });

    rejected('400 empty body', 400, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', { body: new Uint8Array(0) }), e),
    });

    rejected('400 invalid x-project-id', 400, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', { body, headers: { 'x-project-id': 'bad id!' } }), e),
        expectBody: { error: 'invalid project id' },
    });

    rejected('400 invalid x-project-name', 400, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', { body, headers: { 'x-project-name': '%00' } }), e),
        expectBody: { error: 'invalid x-project-name header' },
    });

    rejected('413 over-cap streamed body', 413, {
        env: makeEnv(),
        call: (e) => projects.createProject(v1Req('/api/projects', { body: streamBody(2000) }), e),
        expectBody: { error: 'project too large' },
    });

    rejected('404 another owner\'s project id', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => projects.createProject(v1Req('/api/projects', { body, headers: { 'x-project-id': ID } }), e),
        expectBody: { error: 'not found' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => projects.createProject(v1Req('/api/projects', { body: new Uint8Array(0) }), e),
    });
});

// ─── v1 DELETE /api/projects/:id ───────────────────────────────────────────────

describe('v1 DELETE /api/projects/:id rejections', () => {
    rejected('401 anonymous', 401, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => projects.deleteProject(v1Req('/api/projects/' + ID, { method: 'DELETE', user: '' }), ID, e),
    });

    rejected('404 invalid id', 404, {
        env: makeEnv(),
        call: (e) => projects.deleteProject(v1Req('/api/projects/short', { method: 'DELETE' }), 'short', e),
    });

    rejected('404 missing project', 404, {
        env: makeEnv(),
        call: (e) => projects.deleteProject(v1Req('/api/projects/' + ID, { method: 'DELETE' }), ID, e),
    });

    rejected('404 another owner\'s project', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => projects.deleteProject(v1Req('/api/projects/' + ID, { method: 'DELETE' }), ID, e),
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => projects.deleteProject(v1Req('/api/projects/short', { method: 'DELETE' }), 'short', e),
    });
});

// ─── POST /api/snapshots (share-link upload) ───────────────────────────────────

describe('POST /api/snapshots rejections', () => {
    rejected('401 anonymous', 401, {
        env: makeEnv(),
        call: (e) => createSnapshot(v1Req('/api/snapshots', { user: '', body: new Uint8Array([1]) }), e),
    });

    rejected('403 cross-origin', 403, {
        env: makeEnv(),
        call: (e) => createSnapshot(v1Req('/api/snapshots', {
            body: new Uint8Array([1]), headers: { origin: 'https://evil.example' },
        }), e),
    });

    rejected('400 empty body', 400, {
        env: makeEnv(),
        call: (e) => createSnapshot(v1Req('/api/snapshots', { body: new Uint8Array(0) }), e),
        expectBody: { error: 'empty body' },
    });

    rejected('413 over-cap streamed body', 413, {
        env: makeEnv(),
        call: (e) => createSnapshot(v1Req('/api/snapshots', { body: streamBody(2000) }), e),
        expectBody: { error: 'snapshot too large' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => createSnapshot(v1Req('/api/snapshots', { body: new Uint8Array(0) }), e),
    });
});

// ─── DELETE /api/snapshots/:token ──────────────────────────────────────────────

describe('DELETE /api/snapshots/:token rejections', () => {
    rejected('401 anonymous', 401, {
        env: makeEnv({ kv: { [metaKey(TOKEN)]: JSON.stringify({ owner: OWNER }) } }),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/' + TOKEN, { method: 'DELETE', user: '' }), TOKEN, e),
    });

    rejected('404 invalid token', 404, {
        env: makeEnv(),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/short', { method: 'DELETE' }), 'short', e),
    });

    rejected('404 unknown token', 404, {
        env: makeEnv(),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/' + TOKEN, { method: 'DELETE' }), TOKEN, e),
    });

    rejected('404 malformed metadata', 404, {
        env: makeEnv({ kv: { [metaKey(TOKEN)]: 'not-json' } }),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/' + TOKEN, { method: 'DELETE' }), TOKEN, e),
    });

    rejected('403 another owner\'s link', 403, {
        env: makeEnv({ kv: { [metaKey(TOKEN)]: JSON.stringify({ owner: OTHER, expiresAt: Date.now() + 60000 }) } }),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/' + TOKEN, { method: 'DELETE' }), TOKEN, e),
        expectBody: { error: 'forbidden' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => deleteSnapshot(v1Req('/api/snapshots/short', { method: 'DELETE' }), 'short', e),
    });
});

// ─── v2 POST /api/v2/projects ──────────────────────────────────────────────────

describe('v2 POST /api/v2/projects rejections', () => {
    const body = new Uint8Array([1, 2, 3]);

    rejected('401 anonymous', 401, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { user: '', body }), e),
    });

    rejected('403 cross-origin', 403, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', {
            body, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
        }), e),
    });

    rejected('400 empty body', 400, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body: new Uint8Array(0) }), e),
    });

    rejected('400 invalid x-project-id', 400, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body, headers: { 'x-project-id': 'bad id!' } }), e),
        expectBody: { error: 'invalid project id' },
    });

    rejected('400 invalid x-project-name', 400, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body, headers: { 'x-project-name': '%00' } }), e),
        expectBody: { error: 'invalid x-project-name header' },
    });

    rejected('404 malformed x-folder-id', 404, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body, headers: { 'x-folder-id': 'nope' } }), e),
        expectBody: { error: 'folder not found' },
    });

    rejected('404 unknown folder', 404, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body, headers: { 'x-folder-id': FOLDER_ID } }), e),
        expectBody: { error: 'folder not found' },
    });

    rejected('404 another owner\'s project id', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body, headers: { 'x-project-id': ID } }), e),
        expectBody: { error: 'not found' },
    });

    rejected('413 over-cap streamed body', 413, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body: streamBody(2000) }), e),
        expectBody: { error: 'project too large' },
    });

    rejected('413 owner storage quota exceeded', 413, {
        env: makeEnv({
            extra: { MAX_OWNER_STORAGE_BYTES: '1000' },
            db: { projects: [{ id: OTHER_ID, owner: OWNER, name: 'existing', size: 900, folder_id: null }] },
        }),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body: new Uint8Array(200).fill(1), headers: { 'x-project-id': ID } }), e),
        expectBody: { error: 'storage quota exceeded' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => handleV2(v2Req('/api/v2/projects', { body: new Uint8Array(0) }), e),
    });
});

// ─── v2 folder routes ──────────────────────────────────────────────────────────

describe('v2 POST /api/v2/folders rejections', () => {
    const json = (body, user = OWNER) => v2Req('/api/v2/folders', {
        user,
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
    });

    rejected('401 anonymous', 401, {
        env: makeEnv(),
        call: (e) => handleV2(json({ name: 'Lab' }, ''), e),
    });

    rejected('400 malformed JSON', 400, {
        env: makeEnv(),
        call: (e) => handleV2(json('{not json'), e),
        expectBody: { error: 'invalid JSON' },
    });

    rejected('400 missing name', 400, {
        env: makeEnv(),
        call: (e) => handleV2(json({ name: '   ' }), e),
        expectBody: { error: 'name is required' },
    });

    rejected('400 non-string parent_id', 400, {
        env: makeEnv(),
        call: (e) => handleV2(json({ name: 'Lab', parent_id: 123 }), e),
        expectBody: { error: 'invalid parent_id' },
    });

    rejected('404 unknown parent', 404, {
        env: makeEnv(),
        call: (e) => handleV2(json({ name: 'Lab', parent_id: FOLDER_ID }), e),
        expectBody: { error: 'parent folder not found' },
    });

    rejected('404 another owner\'s parent', 404, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'Other', parent_id: null, owner: OTHER }] } }),
        call: (e) => handleV2(json({ name: 'Lab', parent_id: FOLDER_ID }), e),
        expectBody: { error: 'parent folder not found' },
    });

    rejected('400 folder nesting too deep', 400, {
        env: makeEnv({
            db: {
                folders: Array.from({ length: 12 }, (_, i) => ({
                    id: ('D' + String(i).padStart(2, '0')).padEnd(22, 'x'),
                    name: 'F' + i,
                    parent_id: i === 0 ? null : ('D' + String(i - 1).padStart(2, '0')).padEnd(22, 'x'),
                    owner: OWNER,
                })),
            },
        }),
        call: (e) => handleV2(json({ name: 'Lab', parent_id: ('D11').padEnd(22, 'x') }), e),
        expectBody: { error: expect.stringContaining('folder nesting too deep') },
    });

    rejected('413 oversized JSON', 413, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/folders', {
            body: '{"name":"x"}',
            headers: { 'content-type': 'application/json', 'content-length': String(MAX_JSON_BODY_BYTES + 1) },
        }), e),
        expectBody: { error: 'request body too large' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => handleV2(json({ name: '   ' }), e),
    });
});

describe('v2 PATCH/DELETE folder rejections', () => {
    const jsonReq = (path, body) => v2Req(path, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
    });

    rejected('PATCH 401 anonymous', 401, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OWNER }] } }),
        call: (e) => handleV2(v2Req('/api/v2/folders/' + FOLDER_ID, { method: 'PATCH', user: '', body: '{"name":"Y"}' }), e),
    });

    rejected('PATCH 400 malformed JSON', 400, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OWNER }] } }),
        call: (e) => handleV2(v2Req('/api/v2/folders/' + FOLDER_ID, {
            method: 'PATCH', body: '{bad', headers: { 'content-type': 'application/json' },
        }), e),
        expectBody: { error: 'invalid JSON' },
    });

    rejected('PATCH 400 missing name', 400, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OWNER }] } }),
        call: (e) => handleV2(jsonReq('/api/v2/folders/' + FOLDER_ID, {}), e),
        expectBody: { error: 'name is required' },
    });

    rejected('PATCH 404 unknown folder', 404, {
        env: makeEnv(),
        call: (e) => handleV2(jsonReq('/api/v2/folders/' + FOLDER_ID, { name: 'Y' }), e),
        expectBody: { error: 'not found' },
    });

    rejected('PATCH 404 another owner\'s folder', 404, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OTHER }] } }),
        call: (e) => handleV2(jsonReq('/api/v2/folders/' + FOLDER_ID, { name: 'Y' }), e),
        expectBody: { error: 'not found' },
    });

    rejected('DELETE 401 anonymous', 401, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OWNER }] } }),
        call: (e) => handleV2(v2Req('/api/v2/folders/' + FOLDER_ID, { method: 'DELETE', user: '' }), e),
    });

    rejected('DELETE 404 unknown folder', 404, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/folders/' + FOLDER_ID, { method: 'DELETE' }), e),
        expectBody: { error: 'not found' },
    });

    rejected('DELETE 404 another owner\'s folder', 404, {
        env: makeEnv({ db: { folders: [{ id: FOLDER_ID, name: 'X', parent_id: null, owner: OTHER }] } }),
        call: (e) => handleV2(v2Req('/api/v2/folders/' + FOLDER_ID, { method: 'DELETE' }), e),
        expectBody: { error: 'not found' },
    });

    throttled('PATCH 429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => handleV2(jsonReq('/api/v2/folders/' + FOLDER_ID, {}), e),
    });
});

// ─── v2 project mutation routes ────────────────────────────────────────────────

describe('v2 DELETE /api/v2/projects/:id rejections', () => {
    rejected('401 anonymous', 401, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID, { method: 'DELETE', user: '' }), e),
    });

    rejected('404 missing project', 404, {
        env: makeEnv(),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID, { method: 'DELETE' }), e),
        expectBody: { error: 'not found' },
    });

    rejected('404 another owner\'s project', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID, { method: 'DELETE' }), e),
        expectBody: { error: 'not found' },
    });

    throttled('429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID, { method: 'DELETE' }), e),
    });
});

describe('v2 PATCH project move/rename rejections', () => {
    const patchJson = (path, body) => v2Req(path, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
    });

    rejected('move 401 anonymous', 401, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID + '/move', { method: 'PATCH', user: '', body: '{"folder_id":null}' }), e),
    });

    rejected('move 400 malformed JSON', 400, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID + '/move', {
            method: 'PATCH', body: '{bad', headers: { 'content-type': 'application/json' },
        }), e),
        expectBody: { error: 'invalid JSON' },
    });

    rejected('move 400 non-string folder_id', 400, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: 123 }), e),
        expectBody: { error: 'invalid folder_id' },
    });

    rejected('move 404 malformed folder id', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: 'nope' }), e),
        expectBody: { error: 'folder not found' },
    });

    rejected('move 404 unknown folder', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: FOLDER_ID }), e),
        expectBody: { error: 'folder not found' },
    });

    rejected('move 404 unknown project', 404, {
        env: makeEnv(),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: null }), e),
        expectBody: { error: 'project not found' },
    });

    rejected('move 404 another owner\'s project', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: FOLDER_ID }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: null }), e),
        expectBody: { error: 'project not found' },
    });

    rejected('rename 401 anonymous', 401, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID + '/rename', { method: 'PATCH', user: '', body: '{"name":"y"}' }), e),
    });

    rejected('rename 400 malformed JSON', 400, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(v2Req('/api/v2/projects/' + ID + '/rename', {
            method: 'PATCH', body: '{bad', headers: { 'content-type': 'application/json' },
        }), e),
        expectBody: { error: 'invalid JSON' },
    });

    rejected('rename 400 missing name', 400, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OWNER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/rename', { name: '  ' }), e),
        expectBody: { error: 'name is required' },
    });

    rejected('rename 404 unknown project', 404, {
        env: makeEnv(),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/rename', { name: 'y' }), e),
        expectBody: { error: 'project not found' },
    });

    rejected('rename 404 another owner\'s project', 404, {
        env: makeEnv({ db: { projects: [{ id: ID, owner: OTHER, name: 'x', size: 3, folder_id: null }] } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/rename', { name: 'y' }), e),
        expectBody: { error: 'project not found' },
    });

    throttled('move 429 rate limited', {
        env: makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } }),
        call: (e) => handleV2(patchJson('/api/v2/projects/' + ID + '/move', { folder_id: 123 }), e),
    });
});

// ─── 405 method policy (v2 router) ─────────────────────────────────────────────

describe('v2 write routes 405 + Allow, no storage change', () => {
    test('PUT /api/v2/projects → 405 Allow: GET, HEAD, POST', async () => {
        const env = makeEnv();
        const before = env.snapshot();
        const res = await handleV2(v2Req('/api/v2/projects', { method: 'PUT', body: '{}' }), env);
        const body = await res.json();
        expectCommon(res, body, 405);
        expect(res.headers.get('allow')).toBe('GET, HEAD, POST');
        expect(body.error).toBe('method not allowed');
        expect(env.snapshot()).toBe(before);
    });

    test('POST /api/v2/projects/:id → 405 Allow: GET, HEAD, DELETE', async () => {
        const env = makeEnv();
        const before = env.snapshot();
        const res = await handleV2(v2Req('/api/v2/projects/' + ID, { method: 'POST', body: '{}' }), env);
        const body = await res.json();
        expectCommon(res, body, 405);
        expect(res.headers.get('allow')).toBe('GET, HEAD, DELETE');
        expect(env.snapshot()).toBe(before);
    });
});

