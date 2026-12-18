'use strict';

// Table-driven guard for the v1 project routes: an id owned by somebody else must produce
// the same answer as a malformed or unknown id on every route, or the route becomes an
// existence oracle. The individual fixes landed one route at a time (GET, then delete, then
// create), so this matrix locks the whole surface at once, including a stale KV row that
// has no owner while the D1 row does — the case the list route used to leak.
//
// Auth is the real DEV_AUTH_MODE=shim path (x-dev-user header), no module mocks.

const crypto = require('node:crypto');

let projects;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const ID = 'A'.repeat(43);        // the project id every case asks about
const UNKNOWN = 'B'.repeat(43);   // valid format, nothing stored
const MALFORMED = 'not a token!'; // fails isValidTokenFormat
const SHORT = 'abc';

const hashOf = (id) => 'proj:' + crypto.createHash('sha256').update(id).digest('hex');

// Minimal Worker env. `writes` records every mutating call so a refused request can be
// checked for side effects.
function makeEnv({ d1Owner = null, kvMeta = null, blob = new Uint8Array([1]) } = {}) {
    const writes = [];
    return {
        writes,
        env: {
            DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
            MAX_SNAPSHOT_BYTES: '1000',
            MAX_OWNER_STORAGE_BYTES: '2000',
            SNAP_KV: {
                get: async (key) => (key === hashOf(ID) && kvMeta ? JSON.stringify(kvMeta) : null),
                put: async (key) => { writes.push('kv.put ' + String(key).split(':')[0]); },
                delete: async () => { writes.push('kv.delete'); },
            },
            SNAP_R2: {
                get: async () => (blob ? { body: blob } : null),
                put: async () => { writes.push('r2.put'); },
                delete: async () => { writes.push('r2.delete'); },
            },
            PROJECT_DB: {
                prepare(sql) {
                    return {
                        bind(id) {
                            return {
                                first: async () => (sql.includes('SELECT owner') && d1Owner && id === ID ? { owner: d1Owner } : null),
                                run: async () => ({ meta: { changes: 1 } }),
                            };
                        },
                    };
                },
            },
        },
    };
}

function req(pathname, { as = OTHER, ...init } = {}) {
    const headers = { ...(init.headers || {}) };
    if (as) headers['x-dev-user'] = as;
    return new Request('https://share.example.com' + pathname, { ...init, headers });
}

// The four v1 routes as the caller OTHER, for one project id.
const routes = (id) => ({
    get: (env) => projects.fetchProject(req('/api/projects/' + id), id, env),
    del: (env) => projects.deleteProject(req('/api/projects/' + id, { method: 'DELETE' }), id, env),
    post: (env) => projects.createProject(req('/api/projects', {
        method: 'POST',
        headers: { 'x-project-id': id, 'x-project-name': 'Hijack' },
        body: new Uint8Array([5]),
    }), env),
    list: (env) => projects.listProjects(req('/api/projects', { headers: { 'x-project-ids': id } }), env),
});

const NOT_FOUND = [404, { error: 'not found' }];
const OK = [200, undefined];

// expect: [status, body] per route; body === undefined only checks the status.
// writes: the routes expected to mutate storage for this kind.
const KINDS = [
    {
        name: 'foreign id, owner recorded in D1',
        id: ID,
        env: { d1Owner: OWNER, kvMeta: { name: 'Secret lab', owner: OWNER, size: 9 } },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: NOT_FOUND, list: [] },
        writes: [],
    },
    {
        name: 'foreign id, owner only in KV metadata (migration window)',
        id: ID,
        env: { kvMeta: { name: 'Secret lab', owner: OWNER, size: 9 } },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: NOT_FOUND, list: [] },
        writes: [],
    },
    {
        // The list route read KV metadata directly and skipped ownership when the row had
        // no owner, so this record was listed (name + size) to every signed-in user while
        // GET/DELETE/POST hid it.
        name: 'foreign id, D1 owner but a stale KV row without an owner',
        id: ID,
        env: { d1Owner: OWNER, kvMeta: { name: 'Secret lab', size: 9 } },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: NOT_FOUND, list: [] },
        writes: [],
    },
    {
        name: 'unknown id (nothing stored)',
        id: UNKNOWN,
        env: { blob: null },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: OK, list: [] },
        writes: ['post'],
    },
    {
        name: 'malformed id',
        id: MALFORMED,
        env: { blob: null },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: [400, { error: 'invalid project id' }], list: [] },
        writes: [],
    },
    {
        name: 'too-short id',
        id: SHORT,
        env: { blob: null },
        expect: { get: NOT_FOUND, del: NOT_FOUND, post: [400, { error: 'invalid project id' }], list: [] },
        writes: [],
    },
    {
        name: 'own id, owner recorded in D1',
        id: ID,
        env: { d1Owner: OTHER, kvMeta: { name: 'Mine', owner: OTHER, size: 9 } },
        expect: { get: OK, del: OK, post: OK, list: [{ name: 'Mine' }] },
        writes: ['del', 'post'],
    },
    {
        name: 'own id, legacy record without an owner',
        id: ID,
        env: { kvMeta: { name: 'Old lab', size: 9 } },
        expect: { get: OK, del: OK, post: OK, list: [{ name: 'Old lab' }] },
        writes: ['del', 'post'],
    },
];

describe('v1 project routes answer consistently for foreign, unknown and malformed ids', () => {
    test.each(KINDS)('$name', async (kind) => {
        const calls = routes(kind.id);

        for (const route of ['get', 'del', 'post']) {
            const [status, body] = kind.expect[route];
            const { env, writes } = makeEnv(kind.env);
            const res = await calls[route](env);
            expect(res.status).toBe(status);
            if (typeof body === 'object' && body !== null) expect(await res.json()).toEqual(body);
            if (kind.writes.includes(route)) expect({ route, nonEmpty: writes.length > 0 }).toEqual({ route, nonEmpty: true });
            else expect({ route, writes }).toEqual({ route, writes: [] });
        }

        const { env } = makeEnv(kind.env);
        const list = await (await calls.list(env)).json();
        expect(list.map((p) => p.name)).toEqual(kind.expect.list.map((p) => p.name));
    });
});

it('listProjects resolves ownership through projectState, not its own KV check', () => {
    // Source guard: the list route once carried a second copy of the owner rule
    // (`meta.owner !== auth.email`), which is how it drifted from fetch/delete.
    const src = require('fs').readFileSync(require('path').resolve(__dirname, '../../server/src/projects.js'), 'utf8');
    const listBody = src.slice(src.indexOf('export async function listProjects'), src.indexOf('export async function deleteProject'));
    expect(listBody).toMatch(/projectState\(env, pid, hash\)/);
    expect(listBody).not.toMatch(/meta\.owner\s*(&&|\|\||===|!==)/);
});
