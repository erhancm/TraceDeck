'use strict';

// v2 read-route rejection matrix (item 146).
//
// Applies the item 145 matrix to the authenticated v2 D1 API reads: limits, folder
// listing, project listing (root / all / folder contents) and project download. Every
// rejection must carry the shared security-header set, a bounded JSON body with no
// internal detail, the shared 429 contract, and throttle before Access verification.
// HEAD must mirror GET. Ownership must be hidden: a foreign id and an unknown id are
// indistinguishable, and every SQL statement is scoped to the caller in SQL.

const fs = require('node:fs');
const path = require('node:path');
const {
    expectSharedHeaders, expectJsonError, expectHeadMatchesGet,
} = require('./helpers/rejection-assertions.js');

let handleV2;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

const F_ROOT = 'F'.repeat(43);
const F_CHILD = 'G'.repeat(43);
const F_BOB = 'B'.repeat(43);
const F_UNKNOWN = 'U'.repeat(43);

const P_ROOT = 'P'.repeat(43);
const P_IN = 'Q'.repeat(43);
const P_BOB = 'S'.repeat(43);
const P_BOB_ROOT = 'T'.repeat(43);
const P_UNKNOWN = 'X'.repeat(43);

// ─── Fake D1 / R2 / KV ──────────────────────────────────────────────────────

class FakeD1 {
    constructor({ failWith = null } = {}) {
        this.folders = [];
        this.projects = [];
        this.queries = [];
        this.failWith = failWith;
    }

    prepare(sql) {
        if (this.failWith) throw this.failWith;
        const norm = sql.replace(/\s+/g, ' ').trim();
        const db = this;
        let args = [];
        db.queries.push({ sql: norm, args: () => args });
        return {
            bind(...bound) {
                args = bound;
                return this;
            },
            async all() {
                return { results: db._all(norm, args) };
            },
            async first() {
                return db._first(norm, args);
            },
            async run() {
                throw new Error('FakeD1: unexpected write: ' + norm);
            },
        };
    }

    _all(sql, args) {
        if (sql === 'SELECT id, name, parent_id, owner, created_at, updated_at FROM folders WHERE owner = ? ORDER BY name') {
            const [owner] = args;
            return this.folders
                .filter(f => f.owner === owner)
                .sort((a, b) => a.name.localeCompare(b.name));
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            const [owner] = args;
            return this.projects
                .filter(p => p.owner === owner)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id = ? AND owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            const [folderId, owner] = args;
            return this.projects
                .filter(p => p.folder_id === folderId && p.owner === owner)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        }
        if (sql.startsWith('SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id IS NULL AND owner = ? AND committed = 1 ORDER BY updated_at DESC')) {
            const [owner] = args;
            return this.projects
                .filter(p => p.folder_id == null && p.owner === owner)
                .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        }
        throw new Error('FakeD1: unhandled SELECT: ' + sql);
    }

    _first(sql, args) {
        if (sql === 'SELECT pending, committed FROM projects WHERE id = ? AND owner = ?') {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1 } : null;
        }
        if (sql === 'SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?') {
            const [id, owner] = args;
            const row = this.projects.find(p => p.id === id && p.owner === owner);
            return row ? { pending: row.pending || 0, committed: row.committed ?? 1, blob_key: row.blob_key ?? null } : null;
        }
        throw new Error('FakeD1: unhandled SELECT: ' + sql);
    }
}

function seedReadModel() {
    const db = new FakeD1();
    db.folders.push(
        { id: F_ROOT, name: 'Alice Root', parent_id: null, owner: ALICE, created_at: 'now', updated_at: 'now' },
        { id: F_CHILD, name: 'Alice Child', parent_id: F_ROOT, owner: ALICE, created_at: 'now', updated_at: 'now' },
        { id: F_BOB, name: 'Bob Secret Folder', parent_id: null, owner: BOB, created_at: 'now', updated_at: 'now' },
    );
    db.projects.push(
        { id: P_ROOT, name: 'Alice Root Proj', folder_id: null, size: 4, owner: ALICE, created_at: 'now', updated_at: '2026-12-17T10:00:00Z' },
        { id: P_IN, name: 'Alice In Folder', folder_id: F_ROOT, size: 3, owner: ALICE, created_at: 'now', updated_at: '2026-12-17T11:00:00Z' },
        { id: P_BOB_ROOT, name: 'Bob Root Proj', folder_id: null, size: 5, owner: BOB, created_at: 'now', updated_at: '2026-12-17T12:00:00Z' },
        { id: P_BOB, name: 'Bob Secret', folder_id: F_BOB, size: 6, owner: BOB, created_at: 'now', updated_at: '2026-12-17T13:00:00Z' },
    );
    return db;
}

const BLOB = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);

function makeEnv({ db = seedReadModel(), rateLimit, extra = {}, blobs = null } = {}) {
    const kv = new Map();
    const r2 = blobs || new Map([
        ['projects/' + P_ROOT, BLOB],
        ['projects/' + P_IN, BLOB],
    ]);
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        PROJECT_DB: db,
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key) : null),
            put: async (key, value) => { kv.set(key, value); },
            delete: async (key) => { kv.delete(key); },
        },
        SNAP_R2: {
            get: async (key) => (r2.has(key) ? { body: r2.get(key) } : null),
            put: async (key, value) => { r2.set(key, value); },
            delete: async (key) => { r2.delete(key); },
        },
        ...extra,
    };
    if (rateLimit !== undefined) env.RATE_LIMIT_PER_MIN = rateLimit;
    return env;
}

function req(pathname, { method = 'GET', user = ALICE, headers = {} } = {}) {
    const h = new Headers(headers);
    if (user !== null) h.set('x-dev-user', user);
    return new Request('https://share.example.com' + pathname, { method, headers: h });
}

const READ_ROUTES = [
    ['GET /api/v2/limits', '/api/v2/limits'],
    ['GET /api/v2/folders', '/api/v2/folders'],
    ['GET /api/v2/projects', '/api/v2/projects'],
    ['GET /api/v2/projects?folder=:id', '/api/v2/projects?folder=' + F_ROOT],
    ['GET /api/v2/projects/:id', '/api/v2/projects/' + P_ROOT],
];

// ─── shared contract across every v2 read route ─────────────────────────────

describe('v2 read routes — auth, throttle and shared error contract', () => {
    test.each(READ_ROUTES)('%s rejects an anonymous caller with shared headers', async (_label, pathname) => {
        const res = await handleV2(req(pathname, { user: null }), makeEnv());
        await expectJsonError(res, 401);
    });

    test.each(READ_ROUTES)('%s throttles before Access verification', async (_label, pathname) => {
        const env = makeEnv({ rateLimit: '1' });
        const first = await handleV2(req(pathname, { user: null }), env);
        expect(first.status).toBe(401);
        const second = await handleV2(req(pathname, { user: null }), env);
        await expectJsonError(second, 429);
    });

    test.each(READ_ROUTES)('%s 429 uses the shared JSON shape and Retry-After', async (_label, pathname) => {
        const env = makeEnv({ rateLimit: '1' });
        expect((await handleV2(req(pathname), env)).status).toBe(200);
        const res = await handleV2(req(pathname), env);
        await expectJsonError(res, 429);
    });

    test.each(READ_ROUTES)('%s HEAD mirrors GET headers with an empty body', async (_label, pathname) => {
        const get = await handleV2(req(pathname), makeEnv());
        const head = await handleV2(req(pathname, { method: 'HEAD' }), makeEnv());
        expect(get.status).toBe(200);
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });

    test.each(READ_ROUTES)('%s misconfigured Access answers a generic 500', async (_label, pathname) => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const res = await handleV2(
                req(pathname, { user: null, headers: { 'cf-access-jwt-assertion': 'junk' } }),
                {}
            );
            await expectJsonError(res, 500, { error: 'internal error' });
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });
});

// ─── GET /api/v2/limits ─────────────────────────────────────────────────────

describe('GET /api/v2/limits read contract', () => {
    test('200 reports the configured caps as JSON with shared headers', async () => {
        const env = makeEnv({ extra: { MAX_SNAPSHOT_BYTES: '1024', MAX_OWNER_STORAGE_BYTES: '4096' } });
        const res = await handleV2(req('/api/v2/limits'), env);
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(await res.json()).toEqual({ maxSnapshotBytes: 1024, maxOwnerStorageBytes: 4096 });
    });

    test('403 disallowed email stays generic', async () => {
        const env = makeEnv({ extra: { ACCESS_ALLOWED_EMAILS: ALICE } });
        const res = await handleV2(req('/api/v2/limits', { user: BOB }), env);
        await expectJsonError(res, 403, { error: 'email not allowed' });
    });
});

// ─── GET /api/v2/folders ────────────────────────────────────────────────────

describe('GET /api/v2/folders read contract', () => {
    test('200 returns only the caller\'s own tree and excludes foreign/injected rows', async () => {
        const db = seedReadModel();
        db.folders.push({
            id: 'H'.repeat(43), name: 'Bob Injected', parent_id: F_ROOT, owner: BOB,
            created_at: 'now', updated_at: 'now',
        });
        const res = await handleV2(req('/api/v2/folders'), makeEnv({ db }));
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/json');
        const body = await res.json();
        expect(body.folders.map(f => f.name)).toEqual(['Alice Root']);
        expect(body.folders[0].children.map(f => f.id)).toEqual([F_CHILD]);
        expect(JSON.stringify(body)).not.toContain('Bob');
    });
});

// ─── GET /api/v2/projects listings ──────────────────────────────────────────

describe('GET /api/v2/projects listing contract', () => {
    test('root listing returns only the caller\'s own root projects', async () => {
        const res = await handleV2(req('/api/v2/projects'), makeEnv());
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        const body = await res.json();
        expect(body.projects.map(p => p.name)).toEqual(['Alice Root Proj']);
    });

    test('folder=all returns only the caller\'s own projects', async () => {
        const res = await handleV2(req('/api/v2/projects?folder=all'), makeEnv());
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        const body = await res.json();
        expect(body.projects.map(p => p.name).sort()).toEqual(['Alice In Folder', 'Alice Root Proj']);
    });

    test('folder contents return own projects and drop a foreign row with the same folder_id', async () => {
        const db = seedReadModel();
        db.projects.push({
            id: 'J'.repeat(43), name: 'Bob Injected', folder_id: F_ROOT, size: 1,
            owner: BOB, created_at: 'now', updated_at: '2026-12-17T14:00:00Z',
        });
        const res = await handleV2(req('/api/v2/projects?folder=' + F_ROOT), makeEnv({ db }));
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        const body = await res.json();
        expect(body.projects.map(p => p.name)).toEqual(['Alice In Folder']);
    });

    test('a foreign folder and an unknown folder are indistinguishable (empty list)', async () => {
        const env = makeEnv();
        const foreign = await handleV2(req('/api/v2/projects?folder=' + F_BOB), env);
        const unknown = await handleV2(req('/api/v2/projects?folder=' + F_UNKNOWN), env);
        expect(foreign.status).toBe(200);
        expectSharedHeaders(foreign);
        expect({ status: foreign.status, body: await foreign.text() })
            .toEqual({ status: unknown.status, body: await unknown.text() });
        expect(foreign.headers.get('content-type')).toBe('application/json');
    });

    test.each([
        ['short id', 'abc'],
        ['oversized id', 'A'.repeat(65)],
        ['space', 'bad%20id'],
        ['path-ish', '..%2Fx'],
    ])('malformed folder query id (%s) is a generic 404 without touching D1', async (_label, bad) => {
        const db = seedReadModel();
        const res = await handleV2(req('/api/v2/projects?folder=' + bad), makeEnv({ db }));
        await expectJsonError(res, 404, { error: 'not found' });
        expect(db.queries).toHaveLength(0);
    });
});

// ─── GET /api/v2/projects/:id ───────────────────────────────────────────────

describe('GET /api/v2/projects/:id download contract', () => {
    test('200 returns the blob with octet-stream, identity encoding and shared headers', async () => {
        const env = makeEnv();
        const res = await handleV2(req('/api/v2/projects/' + P_ROOT), env);
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(res.headers.get('content-encoding')).toBe('identity');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB);
        // The ownership scope is part of the SQL query, not a post-fetch comparison.
        expect(env.PROJECT_DB.queries).toHaveLength(1);
        expect(env.PROJECT_DB.queries[0].sql).toBe('SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?');
        expect(env.PROJECT_DB.queries[0].args()).toEqual([P_ROOT, ALICE]);
    });

    test('unknown id is a generic 404', async () => {
        const res = await handleV2(req('/api/v2/projects/' + P_UNKNOWN), makeEnv());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('foreign project is indistinguishable from an unknown one and never read', async () => {
        const db = seedReadModel();
        const env = makeEnv({ db });
        const foreign = await handleV2(req('/api/v2/projects/' + P_BOB), env);
        const unknown = await handleV2(req('/api/v2/projects/' + P_UNKNOWN), makeEnv());
        expect(foreign.status).toBe(404);
        expectSharedHeaders(foreign);
        expect({ status: foreign.status, body: await foreign.text() })
            .toEqual({ status: unknown.status, body: await unknown.text() });
        expect(db.queries.every(q => q.sql.includes('owner = ?'))).toBe(true);
    });

    test('missing blob for an owned project is a generic 404', async () => {
        const env = makeEnv({ blobs: new Map() });
        const res = await handleV2(req('/api/v2/projects/' + P_ROOT), env);
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('malformed path id or short id is a generic 404', async () => {
        for (const bad of ['bad%20id', 'p-123']) {
            const env = makeEnv();
            const res = await handleV2(req('/api/v2/projects/' + bad), env);
            await expectJsonError(res, 404, { error: 'not found' });
        }
    });
});

// ─── generic 500 for database failures ──────────────────────────────────────

describe('v2 read routes hide database errors behind a generic 500', () => {
    const routes = [
        '/api/v2/folders',
        '/api/v2/projects',
        '/api/v2/projects?folder=' + F_ROOT,
        '/api/v2/projects/' + P_ROOT,
    ];

    test.each(routes)('%s returns generic 500 with shared headers', async (pathname) => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const db = new FakeD1({ failWith: new Error('D1_ERROR: no such table: secret_folders') });
            const res = await handleV2(req(pathname), makeEnv({ db }));
            const body = await expectJsonError(res, 500, { error: 'internal error' });
            expect(JSON.stringify(body)).not.toContain('secret_folders');
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });
});

// ─── HEAD parity on rejections ──────────────────────────────────────────────

describe('v2 read rejection HEAD parity', () => {
    test('401, 404, 429 and 500 mirror GET status/headers with an empty body', async () => {
        const cases = [
            ['401', '/api/v2/folders', { user: null }],
            ['404', '/api/v2/projects/' + P_UNKNOWN, {}],
            ['429', '/api/v2/limits', {}],
            ['500', '/api/v2/folders', {}],
        ];
        for (const [label, pathname, opts] of cases) {
            const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
            const nowSpy = label === '429' ? jest.spyOn(Date, 'now').mockReturnValue(1797532800000) : null;
            try {
                let env = makeEnv();
                if (label === '429') {
                    env = makeEnv({ rateLimit: '1' });
                    await handleV2(req(pathname, { ...opts, user: null }), env);
                }
                if (label === '500') env = makeEnv({ db: new FakeD1({ failWith: new Error('boom') }) });
                const get = await handleV2(req(pathname, opts), env);
                let headEnv = env;
                if (label === '500') headEnv = makeEnv({ db: new FakeD1({ failWith: new Error('boom') }) });
                const head = await handleV2(req(pathname, { ...opts, method: 'HEAD' }), headEnv);
                expect(get.status).toBe(Number(label));
                expectHeadMatchesGet(get, head);
                expect(await head.text()).toBe('');
            } finally {
                if (nowSpy) nowSpy.mockRestore();
                spy.mockRestore();
            }
        }
    });
});

// ─── router wiring guard ────────────────────────────────────────────────────

describe('v2 read router wiring', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../server/src/v2/projects.js'), 'utf8');

    test('project download scopes the lookup on owner in SQL and has no unscoped owner probe', () => {
        const start = src.indexOf('export async function fetchProject');
        const body = src.slice(start, src.indexOf('\n}\n', start));
        expect(src).toContain('SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?');
        expect(body).toContain('waitForCommittedProject(env, projectId, auth.email)');
        expect(body).not.toContain('SELECT owner FROM projects WHERE id = ?');
        expect(body).not.toContain('meta.owner !==');
    });

    test('list queries and folder query ids are validated before D1', () => {
        expect(src).toContain('WHERE owner = ? AND committed = 1 ORDER BY updated_at DESC');
        expect(src).toContain('WHERE folder_id = ? AND owner = ? AND committed = 1');
        expect(src).toContain('WHERE folder_id IS NULL AND owner = ? AND committed = 1');
        expect(src).toContain('isValidTokenFormat(folderId)');
    });
});
