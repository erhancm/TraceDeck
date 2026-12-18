'use strict';

// A KV metadata row that is not valid JSON (truncated write, hand-edited local store,
// half-migrated record) used to hit a bare JSON.parse in the route handlers. The
// SyntaxError escaped to the Worker catch-all, so a share link or project with an
// unreadable metadata row answered 500 "internal error" with a logged stack instead of
// the 404 used for every unknown id. parseMeta() returns null so the routes answer 404
// and log a warning that does not echo the stored value.
//
// snapshots.js is imported for real; index.js cannot be (it pulls graph_viewer.html in
// as a text module), so fetchSnapshot's call site is guarded by source.

const fs = require('fs');
const path = require('path');

let deleteSnapshot;
let projects;
let parseMeta;

const OWNER = 'owner@example.com';
const TOKEN = 'C'.repeat(43);
const PROJECT_ID = 'A'.repeat(43);

beforeAll(async () => {
    ({ deleteSnapshot } = await import('../../server/src/snapshots.js'));
    projects = await import('../../server/src/projects.js');
    ({ parseMeta } = await import('../../server/src/lib/meta.js'));
});

function snapEnv(rawMeta) {
    const store = new Map([['kv', rawMeta], ['r2', new Uint8Array([1, 2, 3])]]);
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        store,
        SNAP_KV: {
            get: async (key) => (key.length === 64 && store.has('kv') ? store.get('kv') : null),
            delete: async (key) => { if (key.length === 64) store.delete('kv'); },
        },
        SNAP_R2: {
            delete: async (key) => { if (key.length === 64) store.delete('r2'); },
        },
    };
}

function projectEnv(rawMeta) {
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '2000',
        SNAP_KV: {
            get: async () => rawMeta,
            put: async () => {},
            delete: async () => {},
        },
        SNAP_R2: {
            get: async () => ({ body: new Uint8Array([7, 8, 9]) }),
            put: async () => {},
            delete: async () => {},
        },
    };
}

function req(pathname, { method = 'GET', as = OWNER } = {}) {
    const headers = {};
    if (as) headers['x-dev-user'] = as;
    return new Request('https://share.example.com' + pathname, { method, headers });
}

describe('parseMeta', () => {
    test('returns the parsed object for valid JSON', () => {
        expect(parseMeta('{"owner":"a@b.c"}')).toEqual({ owner: 'a@b.c' });
    });

    test.each([
        ['{"owner":', 'truncated object'],
        ['not json', 'plain text'],
        ['', 'empty string'],
        ['null', 'JSON null'],
        ['[]', 'array'],
        ['"str"', 'string value'],
        ['42', 'number value'],
    ])('returns null for %s (%s) without throwing', (raw) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        expect(parseMeta(raw, 'test metadata')).toBeNull();
        warn.mockRestore();
    });

    test('returns null for non-string input', () => {
        expect(parseMeta(null)).toBeNull();
        expect(parseMeta(undefined)).toBeNull();
        expect(parseMeta({})).toBeNull();
    });

    test('warns without echoing the stored value', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        parseMeta('{"secret":"do-not-print"', 'snapshot metadata');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('snapshot metadata');
        expect(String(warn.mock.calls[0][0])).not.toContain('do-not-print');
        warn.mockRestore();
    });
});

describe('share-link revoke with unreadable metadata', () => {
    test('answers 404 (not 500) and deletes nothing', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const e = snapEnv('{"owner":"owner@exa');
        const res = await deleteSnapshot(req('/api/snapshots/' + TOKEN, { method: 'DELETE' }), TOKEN, e);
        expect(res.status).toBe(404);
        expect(e.store.has('kv')).toBe(true);
        expect(e.store.has('r2')).toBe(true);
        warn.mockRestore();
    });
});

describe('v1 project routes with unreadable metadata', () => {
    test('fetchProject answers 404 for an unreadable row instead of serving an unowned blob', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, projectEnv('{"name":'));
        // A corrupt row cannot prove ownership. Serving the blob as an "ownerless"
        // legacy record would let any signed-in user download a project whose
        // metadata was merely damaged (item 152).
        expect(res.status).toBe(404);
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
    });

    test('listProjects skips the broken row instead of 500', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const res = await projects.listProjects(
            new Request('https://share.example.com/api/projects', { headers: { 'x-dev-user': OWNER, 'x-project-ids': PROJECT_ID } }),
            projectEnv('{"name":')
        );
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual([]);
        warn.mockRestore();
    });

    test('deleteProject answers 404 for an unreadable row', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const res = await projects.deleteProject(
            req('/api/projects/' + PROJECT_ID, { method: 'DELETE' }),
            PROJECT_ID,
            projectEnv('{"name":')
        );
        expect(res.status).toBe(404);
        warn.mockRestore();
    });
});

describe('source guard', () => {
    test('no route parses KV metadata with a bare JSON.parse', () => {
        const files = ['server/src/router.js', 'server/src/snapshots.js', 'server/src/projects.js'];
        const bad = [];
        for (const f of files) {
            const src = fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
            if (/JSON\.parse\(\s*metaRaw/.test(src) || /JSON\.parse\(await env\.SNAP_KV/.test(src)) bad.push(f);
        }
        expect(bad).toEqual([]);
    });
});
