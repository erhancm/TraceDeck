'use strict';

// v1 POST /api/projects read `x-project-name` straight from the header and stored
// `String(name).substring(0, 200)`:
//   - the app sends the header percent-encoded, so "Lab A" was stored as "Lab%20A";
//   - percent-encoded control characters (%00 NUL, %0A newline, %7F DEL) were stored
//     verbatim, forging lines in logs/exports and breaking filenames/headers;
//   - whitespace-only values were accepted as names;
//   - substring() cut UTF-16 code units, so an emoji straddling the 200 cap became a
//     lone high surrogate (rendered as U+FFFD).
// The v2 route was hardened earlier; both routes now share lib/name.js and answer
// 400 `invalid x-project-name header` for a malformed/invalid value.

let projects;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
});

const OWNER = 'owner@example.com';
const PROJECT_ID = 'A'.repeat(43);

function makeEnv({ kvMeta = null, d1Owner = null } = {}) {
    const writes = [];
    const kv = new Map();
    const env = {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '2000',
        SNAP_KV: {
            get: async (k) => (kv.has(k) ? kv.get(k) : kvMeta ? JSON.stringify(kvMeta) : null),
            put: async (k, v) => { kv.set(k, v); writes.push({ kind: 'kv', key: k, value: v }); },
            delete: async () => {},
        },
        SNAP_R2: {
            get: async () => null,
            put: async (k) => { writes.push({ kind: 'r2', key: k }); },
            delete: async () => {},
        },
        PROJECT_DB: {
            prepare(sql) {
                return {
                    bind(...args) {
                        return {
                            first: async () => (sql.includes('SELECT owner') && d1Owner ? { owner: d1Owner } : null),
                            run: async () => { writes.push({ kind: 'd1', sql, args }); return { meta: { changes: 1 } }; },
                        };
                    },
                };
            },
        },
    };
    return { env, writes, kv };
}

function create(env, nameHeader) {
    const headers = {
        'x-dev-user': OWNER,
        'x-project-id': PROJECT_ID,
        'content-type': 'application/octet-stream',
    };
    if (nameHeader !== undefined) headers['x-project-name'] = nameHeader;
    return projects.createProject(
        new Request('https://share.example.com/api/projects', {
            method: 'POST',
            headers,
            body: new Uint8Array([1, 2, 3]),
        }),
        env
    );
}

describe('v1 project names via x-project-name header', () => {
    test('a percent-encoded name is decoded before it is stored and returned', async () => {
        const { env, kv } = makeEnv();
        const res = await create(env, encodeURIComponent('Lab A — 50 Hz'));
        expect(res.status).toBe(200);
        expect((await res.json()).name).toBe('Lab A — 50 Hz');
        const stored = await kv.get('proj:' + require('node:crypto').createHash('sha256').update(PROJECT_ID).digest('hex'));
        expect(JSON.parse(stored).name).toBe('Lab A — 50 Hz');
    });

    test('missing or empty header still yields Untitled Project', async () => {
        for (const value of [undefined, '']) {
            const { env, kv } = makeEnv();
            const res = await create(env, value);
            expect(res.status).toBe(200);
            expect((await res.json()).name).toBe('Untitled Project');
            const stored = await kv.get('proj:' + require('node:crypto').createHash('sha256').update(PROJECT_ID).digest('hex'));
            expect(JSON.parse(stored).name).toBe('Untitled Project');
        }
    });

    test.each([
        ['NUL', '%00'],
        ['newline', '%0A'],
        ['CR', '%0D'],
        ['tab', '%09'],
        ['DEL', '%7F'],
    ])('rejects a %s control character with 400 and writes nothing', async (_label, value) => {
        const { env, writes } = makeEnv();
        const res = await create(env, 'Lab' + value + 'A');
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid x-project-name header' });
        expect(writes).toEqual([]);
    });

    test('rejects a whitespace-only encoded name', async () => {
        for (const value of ['%20%20', '%09%0A']) {
            const { env, writes } = makeEnv();
            const res = await create(env, value);
            expect(res.status).toBe(400);
            expect(writes).toEqual([]);
        }
    });

    test('rejects malformed percent-encoding with 400, not a 500', async () => {
        for (const value of ['%', '%E0%A4%A', '%ZZ']) {
            const { env, writes } = makeEnv();
            const res = await create(env, value);
            expect(res.status).toBe(400);
            expect(await res.json()).toEqual({ error: 'invalid x-project-name header' });
            expect(writes).toEqual([]);
        }
    });

    test('caps at 200 code points without splitting an emoji', async () => {
        const { env, kv } = makeEnv();
        const name = '😀'.repeat(201);
        const res = await create(env, encodeURIComponent(name));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.name).toBe('😀'.repeat(200));
        expect(body.name.length).toBe(400);
        expect(body.name).not.toContain('\uFFFD');
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(body.name)).toBe(false);
        const stored = await kv.get('proj:' + require('node:crypto').createHash('sha256').update(PROJECT_ID).digest('hex'));
        expect(JSON.parse(stored).name).toBe('😀'.repeat(200));
    });

    test('trims surrounding whitespace and keeps the name under 200 chars', async () => {
        const { env, kv } = makeEnv();
        const res = await create(env, encodeURIComponent('  ' + 'a'.repeat(205) + '  '));
        expect(res.status).toBe(200);
        expect((await res.json()).name).toBe('a'.repeat(200));
        const stored = await kv.get('proj:' + require('node:crypto').createHash('sha256').update(PROJECT_ID).digest('hex'));
        expect(JSON.parse(stored).name).toBe('a'.repeat(200));
    });

    test('rejects an invalid name before creating or overwriting a project', async () => {
        const { env, writes } = makeEnv({ d1Owner: OWNER });
        const res = await create(env, encodeURIComponent('bad\nname'));
        expect(res.status).toBe(400);
        expect(writes).toEqual([]);
    });
});
