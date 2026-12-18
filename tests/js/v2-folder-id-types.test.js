'use strict';

// v2 folder-reference validation (server/src/v2.js).
//
// `parent_id` (POST /api/v2/folders) and `folder_id` (PATCH /api/v2/projects/:id/move)
// are optional folder ids. Previously any truthy JSON value was forwarded straight to a D1
// `.bind()`: an object or array made D1 throw a TypeError (500 + stack log), while numbers
// and booleans were silently treated as ids (404 or, for falsy values, as "root").
// Only a string (or null / empty string for root) is valid now; everything else is a 400
// before the database is touched. Real string ids keep the old 404/200 behaviour.

let handleV2;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

// Minimal in-memory D1 covering only the folder/project statements these routes issue.
// Like real D1, bind() rejects objects/arrays so a leaky validation path fails loudly.
class FakeD1 {
    constructor() {
        this.folders = [];
        this.projects = [];
        this.binds = 0;
    }
    prepare(sql) {
        const db = this;
        const norm = sql.replace(/\s+/g, ' ').trim();
        return {
            args: [],
            bind(...args) {
                for (const a of args) {
                    if (a !== null && typeof a !== 'string' && typeof a !== 'number') {
                        throw new TypeError('D1_TYPE_ERROR: Type ' + typeof a + ' not supported');
                    }
                }
                db.binds++;
                this.args = args;
                return this;
            },
            async first() {
                if (norm === 'SELECT id FROM folders WHERE id = ? AND owner = ?') {
                    const [id, owner] = this.args;
                    const f = db.folders.find(x => x.id === id && x.owner === owner);
                    return f ? { id: f.id } : null;
                }
                if (norm === 'SELECT parent_id FROM folders WHERE id = ? AND owner = ?') {
                    const [id, owner] = this.args;
                    const f = db.folders.find(x => x.id === id && x.owner === owner);
                    return f ? { parent_id: f.parent_id } : null;
                }
                throw new Error('FakeD1: unhandled SELECT: ' + norm);
            },
            async run() {
                if (norm.startsWith('INSERT INTO folders')) {
                    const [id, name, parent_id, owner] = this.args;
                    db.folders.push({ id, name, parent_id, owner });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET folder_id = ?, pending_folder_id = CASE')) {
                    const [folder_id, pending_folder_id, id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (!p) return { meta: { changes: 0 } };
                    p.folder_id = folder_id || null;
                    if ((p.pending || 0) > 0) p.pending_folder_id = pending_folder_id || null;
                    return { meta: { changes: 1 } };
                }
                throw new Error('FakeD1: unhandled write: ' + norm);
            },
        };
    }
}

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const PROJECT_ID = 'proj_012345678901234567890123456789';

function makeEnv() {
    return { DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1', PROJECT_DB: new FakeD1() };
}

function call(env, method, path, body, user = ALICE) {
    return handleV2(
        new Request('https://example.test' + path, {
            method,
            headers: { 'x-dev-user': user, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }),
        env
    );
}

const INVALID_REFS = [
    ['object', { id: 'abc' }],
    ['empty object', {}],
    ['array', ['abc']],
    ['empty array', []],
    ['number', 7],
    ['zero', 0],
    ['float', 1.5],
    ['true', true],
    ['false', false],
    ['nested object', { parent_id: { id: 'abc' } }],
];

describe('v2 folder references must be strings', () => {
    test.each(INVALID_REFS)('createFolder rejects parent_id as %s with 400 and no DB call', async (_label, bad) => {
        const env = makeEnv();
        const res = await call(env, 'POST', '/api/v2/folders', { name: 'Child', parent_id: bad });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid parent_id' });
        expect(env.PROJECT_DB.binds).toBe(0);
    });

    test.each(INVALID_REFS)('moveProject rejects folder_id as %s with 400 and no DB call', async (_label, bad) => {
        const env = makeEnv();
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'P', folder_id: 'old', owner: ALICE });
        const res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/move', { folder_id: bad });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid folder_id' });
        expect(env.PROJECT_DB.binds).toBe(0);
        expect(env.PROJECT_DB.projects[0].folder_id).toBe('old');
    });

    test('missing, null and empty parent_id create a root folder', async () => {
        for (const body of [{ name: 'A' }, { name: 'B', parent_id: null }, { name: 'C', parent_id: '' }]) {
            const env = makeEnv();
            const res = await call(env, 'POST', '/api/v2/folders', body);
            expect(res.status).toBe(201);
            const data = await res.json();
            expect(data.parent_id).toBeNull();
            expect(env.PROJECT_DB.folders[0].parent_id).toBeNull();
        }
    });

    test('an existing own parent_id string still nests the folder', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'parent_folder_0123456789', name: 'Root', parent_id: null, owner: ALICE });
        const res = await call(env, 'POST', '/api/v2/folders', { name: 'Child', parent_id: 'parent_folder_0123456789' });
        expect(res.status).toBe(201);
        const data = await res.json();
        expect(data.parent_id).toBe('parent_folder_0123456789');
        expect(env.PROJECT_DB.folders[1].parent_id).toBe('parent_folder_0123456789');
    });

    test('unknown and foreign parent_id strings keep answering 404', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'bob_folder_01234567890', name: 'Bob', parent_id: null, owner: BOB });
        for (const id of ['missing_folder_0123456', 'bob_folder_01234567890']) {
            const res = await call(env, 'POST', '/api/v2/folders', { name: 'Child', parent_id: id });
            expect(res.status).toBe(404);
            await expect(res.json()).resolves.toEqual({ error: 'parent folder not found' });
        }
    });

    test('moveProject accepts a string folder_id and null/empty for root', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'dest_folder_0123456789', name: 'Dest', parent_id: null, owner: ALICE });
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'P', folder_id: null, owner: ALICE });

        let res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/move', { folder_id: 'dest_folder_0123456789' });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: PROJECT_ID, folder_id: 'dest_folder_0123456789' });
        expect(env.PROJECT_DB.projects[0].folder_id).toBe('dest_folder_0123456789');

        res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/move', { folder_id: null });
        expect(res.status).toBe(200);
        expect(env.PROJECT_DB.projects[0].folder_id).toBeNull();

        res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/move', { folder_id: '' });
        expect(res.status).toBe(200);
        expect(env.PROJECT_DB.projects[0].folder_id).toBeNull();
    });

    test('moveProject still answers 404 for an unknown or foreign string folder_id', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'bob_folder_01234567890', name: 'Bob', parent_id: null, owner: BOB });
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'P', folder_id: null, owner: ALICE });
        for (const id of ['missing_folder_0123456', 'bob_folder_01234567890']) {
            const res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/move', { folder_id: id });
            expect(res.status).toBe(404);
            await expect(res.json()).resolves.toEqual({ error: 'folder not found' });
        }
    });
});
