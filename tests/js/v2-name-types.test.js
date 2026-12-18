'use strict';

// v2 name fields must be strings (server/src/v2.js).
//
// createFolder, renameFolder and renameProject all read `body.name` through
// `String(body.name || "")`. Any JSON value therefore became a stored name: an object
// turned into "[object Object]", an array was comma-joined, a number/boolean was
// stringified. Clients could create folders/projects with meaningless names. Only a
// string is accepted now; missing, blank and non-string all stay a 400 `name is required`
// before the database is touched. Real string names keep the old trim / 200-char cap.

let handleV2;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

// Minimal in-memory D1 covering only the folder/project statements these routes issue.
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
                throw new Error('FakeD1: unhandled SELECT: ' + norm);
            },
            async run() {
                if (norm.startsWith('INSERT INTO folders')) {
                    const [id, name, parent_id, owner] = this.args;
                    db.folders.push({ id, name, parent_id, owner });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE folders SET name = ?')) {
                    const [name, id, owner] = this.args;
                    const f = db.folders.find(x => x.id === id && x.owner === owner);
                    if (!f) return { meta: { changes: 0 } };
                    f.name = name;
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET name = ?')) {
                    const [name, pendingName, id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (!p) return { meta: { changes: 0 } };
                    p.name = name;
                    if ((p.pending || 0) > 0) p.pending_name = pendingName;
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

const INVALID_NAMES = [
    ['object', { first: 'Bob' }],
    ['empty object', {}],
    ['array', ['a', 'b']],
    ['empty array', []],
    ['number', 7],
    ['zero', 0],
    ['float', 1.5],
    ['true', true],
    ['false', false],
    ['null', null],
];

describe('v2 name fields must be strings', () => {
    test.each(INVALID_NAMES)('createFolder rejects name as %s with 400 and no DB call', async (_label, bad) => {
        const env = makeEnv();
        const res = await call(env, 'POST', '/api/v2/folders', { name: bad });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'name is required' });
        expect(env.PROJECT_DB.binds).toBe(0);
    });

    test.each(INVALID_NAMES)('renameFolder rejects name as %s with 400 and leaves the row alone', async (_label, bad) => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'folder_012345678901234', name: 'Keep', parent_id: null, owner: ALICE });
        const res = await call(env, 'PATCH', '/api/v2/folders/folder_012345678901234', { name: bad });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'name is required' });
        expect(env.PROJECT_DB.binds).toBe(0);
        expect(env.PROJECT_DB.folders[0].name).toBe('Keep');
    });

    test.each(INVALID_NAMES)('renameProject rejects name as %s with 400 and leaves the row alone', async (_label, bad) => {
        const env = makeEnv();
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'Keep', folder_id: null, owner: ALICE });
        const res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/rename', { name: bad });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'name is required' });
        expect(env.PROJECT_DB.binds).toBe(0);
        expect(env.PROJECT_DB.projects[0].name).toBe('Keep');
    });

    test('missing and blank names still answer 400 name is required', async () => {
        for (const body of [{}, { name: '' }, { name: '   ' }, { name: '\t\n' }]) {
            const env = makeEnv();
            const res = await call(env, 'POST', '/api/v2/folders', body);
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({ error: 'name is required' });
            expect(env.PROJECT_DB.binds).toBe(0);
        }
    });

    test('string names are still trimmed and capped at 200 chars', async () => {
        const env = makeEnv();
        const long = 'x'.repeat(260);
        let res = await call(env, 'POST', '/api/v2/folders', { name: '  My Folder  ' });
        expect(res.status).toBe(201);
        expect((await res.json()).name).toBe('My Folder');

        res = await call(env, 'POST', '/api/v2/folders', { name: long });
        expect(res.status).toBe(201);
        expect((await res.json()).name).toBe('x'.repeat(200));
        expect(env.PROJECT_DB.folders[1].name).toBe('x'.repeat(200));
    });

    test('renameFolder and renameProject store a string name', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'folder_012345678901234', name: 'Old', parent_id: null, owner: ALICE });
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'Old', folder_id: null, owner: ALICE });

        let res = await call(env, 'PATCH', '/api/v2/folders/folder_012345678901234', { name: '  New Folder ' });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: 'folder_012345678901234', name: 'New Folder' });
        expect(env.PROJECT_DB.folders[0].name).toBe('New Folder');

        res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/rename', { name: 'New Project' });
        expect(res.status).toBe(200);
        await expect(res.json()).resolves.toEqual({ id: PROJECT_ID, name: 'New Project' });
        expect(env.PROJECT_DB.projects[0].name).toBe('New Project');
    });

    test('foreign names are still both rejected, never revealing the row', async () => {
        const env = makeEnv();
        env.PROJECT_DB.folders.push({ id: 'bob_folder_01234567890', name: 'Bob', parent_id: null, owner: BOB });
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'Bob', folder_id: null, owner: BOB });

        let res = await call(env, 'PATCH', '/api/v2/folders/bob_folder_01234567890', { name: 'Mine' });
        expect(res.status).toBe(404);
        res = await call(env, 'PATCH', '/api/v2/projects/' + PROJECT_ID + '/rename', { name: 'Mine' });
        expect(res.status).toBe(404);
        expect(env.PROJECT_DB.folders[0].name).toBe('Bob');
        expect(env.PROJECT_DB.projects[0].name).toBe('Bob');
    });
});
