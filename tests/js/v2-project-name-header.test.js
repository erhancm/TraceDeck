'use strict';

// v2 POST /api/v2/projects reads the project display name from the `x-project-name`
// header (percent-encoded by the app), not from the JSON body. That path used to
// `decodeURIComponent(...).substring(0, 200)`:
//   - percent-encoded control characters (%00 NUL, %0A newline, %7F DEL) were stored
//     verbatim, letting a name forge lines in logs/exports or break filenames;
//   - a whitespace-only value (%20%20) was accepted as a name;
//   - substring() cut UTF-16 code units, so an emoji straddling the 200 cap became a
//     lone high surrogate (rendered as U+FFFD) instead of being kept or dropped whole.
// The JSON name path (folders / renames) shares the same cleaner now, so both agree
// on trimming, control characters and the code-point cap. Malformed percent-encoding
// still answers 400 `invalid x-project-name header`.

let handleV2;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

class FakeD1 {
    constructor() {
        this.projects = [];
        this.writes = 0;
    }
    prepare(sql) {
        const db = this;
        const norm = sql.replace(/\s+/g, ' ').trim();
        return {
            args: [],
            bind(...args) { this.args = args; return this; },
            async first() {
                if (norm === 'SELECT id, owner FROM projects WHERE id = ?') {
                    const [id] = this.args;
                    const p = db.projects.find(x => x.id === id);
                    return p ? { id: p.id, owner: p.owner } : null;
                }
                if (norm.startsWith('SELECT COALESCE(SUM(') && norm.includes('FROM projects WHERE owner = ? AND id != ?')) {
                    const [owner, excludeId] = this.args;
                    const total = db.projects
                        .filter(p => p.owner === owner && p.id !== excludeId)
                        .reduce((sum, p) => sum + p.size, 0);
                    return { total };
                }
                if (norm === 'SELECT blob_key FROM projects WHERE id = ? AND owner = ?') {
                    const [id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    return p ? { blob_key: p.blob_key ?? null } : null;
                }
                throw new Error('FakeD1: unhandled SELECT: ' + norm);
            },
            async run() {
                if (norm.startsWith('INSERT INTO projects')) {
                    db.writes++;
                    const [id, name, folder_id, size, owner, pending_name, pending_folder_id, pending_size] = this.args;
                    const pending_at = this.args[8];
                    const pending_blob_key = this.args[9];
                    const row = db.projects.find(x => x.id === id);
                    if (row) {
                        if (row.owner !== owner || (row.pending || 0) > 0) return { meta: { changes: 0 } };
                        Object.assign(row, { pending: 1, pending_name, pending_folder_id, pending_size, pending_at, pending_blob_key });
                        return { meta: { changes: 1 } };
                    }
                    db.projects.push({
                        id, name: name, folder_id: folder_id || null, size, owner,
                        pending: 1, pending_name, pending_folder_id: pending_folder_id || null,
                        pending_size, committed: 0, pending_at, pending_blob_key,
                    });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET name = pending_name')) {
                    db.writes++;
                    const [owner, id, owner2] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner2);
                    if (!p || !(p.pending > 0)) return { meta: { changes: 0 } };
                    Object.assign(p, {
                        name: p.pending_name, folder_id: p.pending_folder_id || null,
                        size: p.pending_size, pending: 0, committed: 1,
                        blob_key: p.pending_blob_key ?? null,
                        pending_name: null, pending_folder_id: null, pending_size: null,
                        pending_at: null, pending_blob_key: null,
                    });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET pending = CASE WHEN pending > 0')) {
                    db.writes++;
                    const [id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (!p) return { meta: { changes: 0 } };
                    p.pending = p.pending > 0 ? p.pending - 1 : 0;
                    p.pending_name = p.pending_folder_id = p.pending_size = null;
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET name = ?, folder_id = ?, size = ?')) {
                    db.writes++;
                    const [name, folder_id, size, id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (!p) return { meta: { changes: 0 } };
                    Object.assign(p, { name, folder_id: folder_id || null, size });
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET name = ?, pending_name = CASE')) {
                    db.writes++;
                    const [name, pendingName, id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (!p) return { meta: { changes: 0 } };
                    p.name = name;
                    if ((p.pending || 0) > 0) p.pending_name = pendingName;
                    return { meta: { changes: 1 } };
                }
                if (norm.startsWith('UPDATE projects SET pending = pending - 1')) {
                    const [id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (p && (p.pending || 0) > 0) { p.pending -= 1; return { meta: { changes: 1 } }; }
                    return { meta: { changes: 0 } };
                }
                if (norm.startsWith('UPDATE projects SET deleting = 1')) {
                    const [id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (p && !p.deleting) { p.deleting = 1; return { meta: { changes: 1 } }; }
                    return { meta: { changes: 0 } };
                }
                if (norm.startsWith('UPDATE projects SET deleting = 0')) {
                    const [id, owner] = this.args;
                    const p = db.projects.find(x => x.id === id && x.owner === owner);
                    if (p) { p.deleting = 0; return { meta: { changes: 1 } }; }
                    return { meta: { changes: 0 } };
                }
                throw new Error('FakeD1: unhandled write: ' + norm);
            },
        };
    }
}

const ALICE = 'alice@example.com';
const PROJECT_ID = 'proj_012345678901234567890123456789';

function makeEnv() {
    const kv = new Map();
    const r2 = new Map();
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        PROJECT_DB: new FakeD1(),
        MAX_SNAPSHOT_BYTES: '26214400',
        SNAP_R2: {
            async put(k, v) { r2.set(k, v); },
            async get(k) { return r2.has(k) ? { body: r2.get(k) } : null; },
            async delete(k) { r2.delete(k); },
        },
        SNAP_KV: {
            async put(k, v) { kv.set(k, v); },
            async get(k) { return kv.has(k) ? kv.get(k) : null; },
            async delete(k) { kv.delete(k); },
        },
    };
}

function createProject(env, headerValue, raw = false) {
    const headers = { 'x-dev-user': ALICE, 'x-project-id': PROJECT_ID, 'content-type': 'application/octet-stream' };
    if (headerValue !== undefined) {
        headers['x-project-name'] = raw ? headerValue : encodeURIComponent(headerValue);
    }
    return handleV2(
        new Request('https://example.test/api/v2/projects', { method: 'POST', headers, body: 'blob' }),
        env
    );
}

function renameProject(env, name) {
    return handleV2(
        new Request('https://example.test/api/v2/projects/' + PROJECT_ID + '/rename', {
            method: 'PATCH',
            headers: { 'x-dev-user': ALICE, 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
        }),
        env
    );
}

describe('v2 project names via x-project-name header and JSON', () => {
    test('missing or empty header still yields Untitled Project', async () => {
        for (const headers of [undefined, '']) {
            const env = makeEnv();
            const res = await createProject(env, headers, true);
            expect(res.status).toBe(200);
            expect((await res.json()).name).toBe('Untitled Project');
            expect(env.PROJECT_DB.projects[0].name).toBe('Untitled Project');
        }
    });

    test('percent-encoded normal names are decoded, trimmed and stored', async () => {
        const env = makeEnv();
        const res = await createProject(env, '  My Project  ');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.name).toBe('My Project');
        expect(env.PROJECT_DB.projects[0].name).toBe('My Project');
    });

    test('malformed percent-encoding still answers 400 before the database', async () => {
        for (const bad of ['%', '%E0%A4%A', '%ZZ', '100%']) {
            const env = makeEnv();
            const res = await createProject(env, bad, true);
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({ error: 'invalid x-project-name header' });
            expect(env.PROJECT_DB.writes).toBe(0);
        }
    });

    test.each([
        ['NUL', 'a%00b'],
        ['newline', 'a%0Ab'],
        ['carriage return', 'a%0Db'],
        ['tab', 'a%09b'],
        ['DEL', 'a%7Fb'],
        ['leading control via whitespace', '%20%00'],
    ])('control character in header (%s) is rejected with 400', async (_label, rawValue) => {
        const env = makeEnv();
        const res = await createProject(env, rawValue, true);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'invalid x-project-name header' });
        expect(env.PROJECT_DB.writes).toBe(0);
        expect(env.PROJECT_DB.projects).toHaveLength(0);
    });

    test('whitespace-only header value is rejected with 400', async () => {
        for (const rawValue of ['%20', '%20%20%09']) {
            const env = makeEnv();
            const res = await createProject(env, rawValue, true);
            expect(res.status).toBe(400);
            await expect(res.json()).resolves.toEqual({ error: 'invalid x-project-name header' });
            expect(env.PROJECT_DB.writes).toBe(0);
        }
    });

    test('200 cap keeps an emoji whole instead of splitting a surrogate pair', async () => {
        const env = makeEnv();
        const name = 'a'.repeat(199) + '😀'; // 200 code points, 201 UTF-16 code units
        const res = await createProject(env, name);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.name).toBe(name);
        expect(body.name.isWellFormed()).toBe(true);
        expect(env.PROJECT_DB.projects[0].name).toBe(name);
    });

    test('long astral names are capped at 200 code points and stay well-formed', async () => {
        const env = makeEnv();
        const name = '😀'.repeat(260);
        const res = await createProject(env, name);
        expect(res.status).toBe(200);
        const stored = (await res.json()).name;
        expect(stored).toBe('😀'.repeat(200));
        expect(stored.isWellFormed()).toBe(true);
        expect(Array.from(stored)).toHaveLength(200);
    });

    test('JSON body names share the control-character rejection and code-point cap', async () => {
        const env = makeEnv();
        env.PROJECT_DB.projects.push({ id: PROJECT_ID, name: 'Keep', folder_id: null, size: 4, owner: ALICE });

        let res = await renameProject(env, 'a\nb');
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual({ error: 'name is required' });
        expect(env.PROJECT_DB.projects[0].name).toBe('Keep');

        res = await renameProject(env, 'x\u0000y');
        expect(res.status).toBe(400);
        expect(env.PROJECT_DB.projects[0].name).toBe('Keep');

        res = await renameProject(env, 'a'.repeat(199) + '😀');
        expect(res.status).toBe(200);
        const stored = (await res.json()).name;
        expect(stored).toBe('a'.repeat(199) + '😀');
        expect(stored.isWellFormed()).toBe(true);
    });
});
