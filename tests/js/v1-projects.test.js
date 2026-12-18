'use strict';

// v1 project routes used to answer GET /api/projects/:id without any authentication or
// owner check, while create/delete on the same id required the owner. Any party holding a
// project id (they appear in URLs and request logs) could download the blob. The handlers
// live in server/src/projects.js so they can be exercised here; index.js pulls the viewer
// HTML through a `with { type: "text" }` import that Node's ESM loader cannot load.
//
// Auth is the real DEV_AUTH_MODE=shim path (x-dev-user header), no module mocks.

let projects;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const PROJECT_ID = 'A'.repeat(43);
const BLOB = new Uint8Array([7, 8, 9]);

function env({ d1Owner = null, kvMeta = null, blob = BLOB } = {}) {
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '2000',
        SNAP_KV: {
            get: async () => (kvMeta ? JSON.stringify(kvMeta) : null),
            put: async () => {},
            delete: async () => {},
        },
        SNAP_R2: {
            get: async () => (blob ? { body: blob } : null),
            put: async () => {},
            delete: async () => {},
        },
        PROJECT_DB: {
            prepare(sql) {
                return {
                    bind() {
                        return {
                            first: async () => (sql.includes('SELECT owner') && d1Owner ? { owner: d1Owner } : null),
                            run: async () => ({}),
                        };
                    },
                };
            },
        },
    };
}

function req(pathname, { as = OWNER, ...init } = {}) {
    const headers = { ...(init.headers || {}) };
    if (as) headers['x-dev-user'] = as;
    return new Request('https://share.example.com' + pathname, { ...init, headers });
}

describe('v1 project download authz', () => {
    test('anonymous GET is rejected with 401', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: '' }),
            PROJECT_ID,
            env({ d1Owner: OWNER })
        );
        expect(res.status).toBe(401);
    });

    test('owner GET returns the blob with the security headers', async () => {
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, env({
            d1Owner: OWNER,
            kvMeta: { name: 'Lab A', owner: OWNER, updatedAt: 123 },
        }));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
        expect(res.headers.get('x-frame-options')).toBe('DENY');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(BLOB);
    });

    test("another user's project answers 404, not the blob", async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER }),
            PROJECT_ID,
            env({ d1Owner: OWNER, kvMeta: { name: 'Lab A', owner: OWNER } })
        );
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'not found' });
    });

    test('owner in KV metadata only (no D1 row) still blocks other users', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER }),
            PROJECT_ID,
            env({ kvMeta: { name: 'Legacy', owner: OWNER } })
        );
        expect(res.status).toBe(404);
    });

    test('a legacy record without an owner stays readable for a signed-in user', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER }),
            PROJECT_ID,
            env({ kvMeta: { name: 'Pre-owner' } })
        );
        expect(res.status).toBe(200);
    });
});

describe('v1 project list/create/delete keep the owner boundary', () => {
    test('listProjects hides metadata owned by someone else', async () => {
        const res = await projects.listProjects(
            req('/api/projects', { as: OTHER, headers: { 'x-project-ids': PROJECT_ID } }),
            env({ kvMeta: { name: 'Private lab', owner: OWNER, size: 3 } })
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual([]);
    });

    test('listProjects returns the caller\'s own record and omits another owner\'s from the same request', async () => {
        // The handler checks a list of client-supplied ids one by one. Returning a correct
        // answer for a single id is not enough: the owner comparison has to happen per id,
        // or one foreign record in a mixed batch would ride along with the caller's own.
        const crypto = require('node:crypto');
        const mine = 'B'.repeat(43);
        const theirs = 'C'.repeat(43);
        const key = (id) => 'proj:' + crypto.createHash('sha256').update(id).digest('hex');
        const records = {
            [key(mine)]: JSON.stringify({ name: 'My Lab', owner: OWNER, size: 3 }),
            [key(theirs)]: JSON.stringify({ name: 'Their Lab', owner: OTHER, size: 5 }),
        };
        const e = env({});
        e.SNAP_KV.get = async (k) => records[k] ?? null;

        const res = await projects.listProjects(
            req('/api/projects', { as: OWNER, headers: { 'x-project-ids': mine + ',' + theirs } }),
            e
        );
        const data = await res.json();
        expect(data.map(p => p.id)).toEqual([mine]);
        expect(JSON.stringify(data)).not.toContain('Their Lab');
    });

    test("createProject refuses to overwrite another owner's project", async () => {
        const res = await projects.createProject(
            req('/api/projects', {
                as: OTHER,
                method: 'POST',
                headers: { 'x-project-id': PROJECT_ID, 'x-project-name': 'Hijack' },
                body: new Uint8Array([1]),
            }),
            env({ d1Owner: OWNER })
        );
        // 404, not 403: an id owned by someone else must look exactly like a missing one.
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'not found' });
    });

    test("deleteProject refuses another owner's project", async () => {
        const res = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER, method: 'DELETE' }),
            PROJECT_ID,
            env({ d1Owner: OWNER })
        );
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'not found' });
    });

    test('deleteProject answers 404 for an unknown id, like a foreign one', async () => {
        // It used to answer 200 {ok:true} for an id nothing knew, while a foreign id got
        // 404. Deleting lets the caller compare the two and learn whether the id exists.
        const deletes = [];
        const e = env({});
        e.SNAP_R2.delete = async (k) => { deletes.push(k); };
        e.SNAP_KV.delete = async (k) => { deletes.push(k); };

        const res = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER, method: 'DELETE' }),
            PROJECT_ID,
            e
        );
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'not found' });
        expect(deletes).toEqual([]);
    });

    test('delete on a foreign id and on an unknown id are indistinguishable', async () => {
        const unknownId = 'B'.repeat(43);
        const unknown = await projects.deleteProject(
            req('/api/projects/' + unknownId, { as: OTHER, method: 'DELETE' }),
            unknownId,
            env({})
        );
        const foreign = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER, method: 'DELETE' }),
            PROJECT_ID,
            env({ d1Owner: OWNER })
        );
        expect(foreign.status).toBe(unknown.status);
        expect(await foreign.json()).toEqual(await unknown.json());
    });

    test('deleteProject deletes the caller\'s own project', async () => {
        const deletes = [];
        const e = env({ d1Owner: OWNER, kvMeta: { name: 'Mine', owner: OWNER, size: 3 } });
        e.SNAP_R2.delete = async (k) => { deletes.push(k); };
        e.SNAP_KV.delete = async (k) => { deletes.push(k); };

        const res = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { as: OWNER, method: 'DELETE' }),
            PROJECT_ID,
            e
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(deletes).toContain('projects/' + PROJECT_ID);
        expect(deletes).toContain('proj:' + require('node:crypto').createHash('sha256').update(PROJECT_ID).digest('hex'));
    });

    test("a foreign project id is refused like a missing one, not with 'forbidden'", async () => {
        // 403 here confirmed that an id existed and belonged to somebody else. The answer
        // must match what a read of a nonexistent id returns: 404 { error: "not found" }.
        const unknownRead = await projects.fetchProject(
            req('/api/projects/' + 'B'.repeat(43), { as: OTHER }),
            'B'.repeat(43),
            env({ blob: null })
        );
        expect(unknownRead.status).toBe(404);
        const unknownBody = await unknownRead.json();

        const foreignDelete = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER, method: 'DELETE' }),
            PROJECT_ID,
            env({ d1Owner: OWNER })
        );
        expect(foreignDelete.status).toBe(404);
        expect(await foreignDelete.json()).toEqual(unknownBody);

        const foreignCreate = await projects.createProject(
            req('/api/projects', {
                as: OTHER,
                method: 'POST',
                headers: { 'x-project-id': PROJECT_ID, 'x-project-name': 'Hijack' },
                body: new Uint8Array([1]),
            }),
            env({ d1Owner: OWNER })
        );
        expect(foreignCreate.status).toBe(404);
        expect(await foreignCreate.json()).toEqual(unknownBody);
    });
});

describe('v1 project create is rate limited per IP', () => {
    // The route writes two R2 objects plus KV/D1 rows per call, so it shares the upload
    // throttle with the share-link endpoint. Before this, only /api/snapshots had one.
    function limitedEnv({ perMin = '1' } = {}) {
        const store = new Map();
        const puts = [];
        return {
            puts,
            env: {
                DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
                RATE_LIMIT_PER_MIN: perMin,
                MAX_SNAPSHOT_BYTES: '1000',
                SNAP_KV: {
                    get: async (key) => (store.has(key) ? store.get(key) : null),
                    put: async (key, value) => { store.set(key, value); },
                    delete: async (key) => { store.delete(key); },
                },
                SNAP_R2: {
                    get: async () => null,
                    put: async (key) => { puts.push(key); },
                    delete: async () => {},
                },
                PROJECT_DB: null,
            },
        };
    }

    test('second create in the same minute answers 429 and writes nothing', async () => {
        const { env, puts } = limitedEnv({ perMin: '1' });
        const first = await projects.createProject(
            req('/api/projects', {
                method: 'POST',
                headers: { 'x-project-id': 'B'.repeat(43), 'x-project-name': 'One' },
                body: new Uint8Array([1, 2]),
            }),
            env
        );
        expect(first.status).toBe(200);
        expect(puts.length).toBe(3); // staged blob + two legacy keys

        const second = await projects.createProject(
            req('/api/projects', {
                method: 'POST',
                headers: { 'x-project-id': 'C'.repeat(43), 'x-project-name': 'Two' },
                body: new Uint8Array([3, 4]),
            }),
            env
        );
        expect(second.status).toBe(429);
        const body = await second.json();
        expect(body.error).toBe('rate limited');
        expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(second.headers.get('x-frame-options')).toBe('DENY');
        expect(puts.length).toBe(3); // nothing stored for the refused call
    });
});
