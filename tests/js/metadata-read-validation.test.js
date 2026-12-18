'use strict';

// Wrong-typed / partial KV and D1 metadata on read (item 171).
//
// KV metadata is JSON written by earlier builds; D1 rows can be hand-repaired or
// partially migrated. Trusting JS truthiness turned a corrupt field into a plausible
// one: `owner: 0` collapsed to "ownerless" (readable/overwritable by any signed-in
// user), and a wrong-typed share expiresAt made `Date.now() > expiresAt` false so an
// expired link stayed live. The read paths now validate the field type and either
// normalize it for display or fail closed.

let projects;
let v2projects;
let snapshots;
let meta;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
    v2projects = await import('../../server/src/v2/projects.js');
    snapshots = await import('../../server/src/snapshots.js');
    meta = await import('../../server/src/lib/meta.js');
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const PROJECT_ID = 'A'.repeat(43);
const TOKEN = 'C'.repeat(43);
const BLOB = new Uint8Array([7, 8, 9]);

function req(pathname, { as = OWNER, ...init } = {}) {
    const headers = { ...(init.headers || {}) };
    if (as) headers['x-dev-user'] = as;
    return new Request('https://share.example.com' + pathname, { ...init, headers });
}

function projectEnv({ kvMeta = null, row = null, blob = BLOB, r2Gets = null } = {}) {
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '2000',
        SNAP_KV: {
            get: async (key) => (key.startsWith('proj:') && kvMeta ? JSON.stringify(kvMeta) : null),
            put: async () => {},
            delete: async () => {},
        },
        SNAP_R2: {
            get: async (key) => {
                if (r2Gets) r2Gets.push(key);
                return blob ? { body: blob } : null;
            },
            put: async () => {},
            delete: async () => {},
        },
        ...(row ? { PROJECT_DB: projectD1Row(row) } : {}),
    };
}

// Minimal D1 that answers the two project read queries with the given row fields.
function projectD1Row(row) {
    return {
        prepare(sql) {
            return {
                bind() {
                    return {
                        first: async () => {
                            if (sql.includes('pending_blob_key') && !sql.includes('pending,')) {
                                return { owner: row.owner, blob_key: row.blob_key ?? null, pending_blob_key: null };
                            }
                            return {
                                owner: row.owner,
                                name: row.name,
                                size: row.size,
                                created_at: row.created_at,
                                updated_at: row.updated_at,
                                blob_key: row.blob_key ?? null,
                                pending: row.pending ?? 0,
                                committed: row.committed ?? 1,
                            };
                        },
                        run: async () => ({ meta: { changes: 0 } }),
                        all: async () => ({ results: [] }),
                    };
                },
            };
        },
    };
}

function snapshotEnv(rawMeta, blob = BLOB) {
    return {
        SNAP_KV: {
            get: async () => rawMeta,
            delete: async () => {},
        },
        SNAP_R2: {
            get: async () => (blob ? { body: blob } : null),
            delete: async () => {},
        },
    };
}

describe('metadata field guards', () => {
    test('readOwner distinguishes legacy, valid and corrupt values', () => {
        expect(meta.readOwner(undefined)).toEqual({ ok: true, owner: null });
        expect(meta.readOwner(null)).toEqual({ ok: true, owner: null });
        expect(meta.readOwner('alice@example.com')).toEqual({ ok: true, owner: 'alice@example.com' });
        for (const bad of [0, false, '', '   ', 42, { email: OWNER }, [OWNER], true]) {
            expect(meta.readOwner(bad)).toEqual({ ok: false, owner: null });
        }
    });

    test('display fields normalize wrong types instead of leaking them', () => {
        expect(meta.metaText({ name: 1 })).toBe('');
        expect(meta.metaText(42)).toBe('');
        expect(meta.metaText('ok')).toBe('ok');
        expect(meta.metaTimestamp(123)).toBe(123);
        expect(meta.metaTimestamp('2026-01-01')).toBe('2026-01-01');
        expect(meta.metaTimestamp({})).toBe('');
        expect(meta.metaSize(12)).toBe(12);
        expect(meta.metaSize('12')).toBe(12);
        expect(meta.metaSize(-1)).toBe(0);
        expect(meta.metaSize('abc')).toBe(0);
        expect(meta.metaSize({})).toBe(0);
        expect(meta.metaBlobKey('k')).toBe('k');
        expect(meta.metaBlobKey(123)).toBe(null);
        expect(meta.metaBlobKey('')).toBe(null);
    });
});

describe('share metadata expiry and encryption flags', () => {
    test('valid future expiry still serves the blob', async () => {
        const res = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
            JSON.stringify({ owner: OWNER, expiresAt: Date.now() + 60000 })
        ));
        expect(res.status).toBe(200);
    });

    test('wrong-typed expiresAt fails closed instead of never expiring', async () => {
        for (const bad of ['9999999999999', '2099-01-01', {}, true]) {
            const res = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
                JSON.stringify({ owner: OWNER, expiresAt: bad })
            ));
            expect(res.status).toBe(404);
            expect(await res.json()).toEqual({ error: 'not found' });
        }
    });

    test('missing expiresAt (partial record) fails closed', async () => {
        const res = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
            JSON.stringify({ owner: OWNER, size: 3 })
        ));
        expect(res.status).toBe(404);
    });

    test('expired numeric timestamp still answers 410', async () => {
        const res = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
            JSON.stringify({ owner: OWNER, expiresAt: Date.now() - 1000 })
        ));
        expect(res.status).toBe(410);
    });

    test('hasPassword only reports 1 for a real boolean true', async () => {
        const future = Date.now() + 60000;
        const truthyString = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
            JSON.stringify({ owner: OWNER, expiresAt: future, hasPassword: 'false' })
        ));
        expect(truthyString.headers.get('x-snapshot-encrypted')).toBe('0');
        const real = await snapshots.fetchSnapshot(TOKEN, snapshotEnv(
            JSON.stringify({ owner: OWNER, expiresAt: future, hasPassword: true })
        ));
        expect(real.headers.get('x-snapshot-encrypted')).toBe('1');
    });
});

describe('v1 project metadata ownership', () => {
    test('wrong-typed KV owner fails closed for another signed-in caller', async () => {
        for (const badOwner of [0, false, '', { email: OWNER }]) {
            const res = await projects.fetchProject(
                req('/api/projects/' + PROJECT_ID, { as: OTHER }),
                PROJECT_ID,
                projectEnv({ kvMeta: { name: 'Private', owner: badOwner } })
            );
            expect(res.status).toBe(404);
        }
    });

    test('wrong-typed KV owner also refuses an overwrite', async () => {
        const res = await projects.createProject(
            req('/api/projects', {
                as: OTHER,
                method: 'POST',
                headers: { 'x-project-id': PROJECT_ID, 'x-project-name': 'Hijack' },
                body: new Uint8Array([1]),
            }),
            projectEnv({ kvMeta: { name: 'Private', owner: 0 } })
        );
        expect(res.status).toBe(404);
    });

    test('a truly ownerless legacy KV record stays readable', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER }),
            PROJECT_ID,
            projectEnv({ kvMeta: { name: 'Pre-owner' } })
        );
        expect(res.status).toBe(200);
    });

    test('wrong-typed D1 row owner fails closed even when KV has no owner', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { as: OTHER }),
            PROJECT_ID,
            projectEnv({ row: { owner: 0, name: 'Private' } })
        );
        expect(res.status).toBe(404);
    });
});

describe('v1 project metadata display fields', () => {
    test('list normalizes wrong-typed KV fields', async () => {
        const res = await projects.listProjects(
            req('/api/projects', { headers: { 'x-project-ids': PROJECT_ID } }),
            projectEnv({ kvMeta: { name: { evil: true }, size: 'lots', createdAt: [], updatedAt: {}, owner: OWNER } })
        );
        expect(await res.json()).toEqual([{
            id: PROJECT_ID,
            name: '',
            size: 0,
            createdAt: '',
            updatedAt: '',
            owner: OWNER,
        }]);
    });

    test('list normalizes wrong-typed D1 fields and falls back to KV for a partial name', async () => {
        const partial = await projects.listProjects(
            req('/api/projects', { headers: { 'x-project-ids': PROJECT_ID } }),
            projectEnv({
                row: { owner: OWNER, name: '', size: 'lots', created_at: '2026-01-01', updated_at: '2026-01-02' },
                kvMeta: { name: 'Recovered', owner: OWNER, size: 3, updatedAt: 123 },
            })
        );
        expect(await partial.json()).toEqual([{
            id: PROJECT_ID,
            name: 'Recovered',
            size: 3,
            createdAt: '',
            updatedAt: 123,
            owner: OWNER,
        }]);

        const badSize = await projects.listProjects(
            req('/api/projects', { headers: { 'x-project-ids': PROJECT_ID } }),
            projectEnv({ row: { owner: OWNER, name: 'Lab', size: 'lots', created_at: {}, updated_at: 7 } })
        );
        expect(await badSize.json()).toEqual([{
            id: PROJECT_ID,
            name: 'Lab',
            size: 0,
            createdAt: '',
            updatedAt: 7,
            owner: OWNER,
        }]);
    });

    test('fetch normalizes a wrong-typed name before writing the response header', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID),
            PROJECT_ID,
            projectEnv({ kvMeta: { name: { evil: true }, owner: OWNER, updatedAt: {} } })
        );
        expect(res.status).toBe(200);
        expect(decodeURIComponent(res.headers.get('x-project-name'))).toBe('');
        expect(res.headers.get('x-project-updated')).toBe('');
    });
});

describe('v2 list and blob-key reads', () => {
    test('listProjects returns stable JSON field types for a wrong-typed row', async () => {
        const env = {
            DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
            SNAP_KV: { get: async () => null },
            PROJECT_DB: {
                prepare: () => ({
                    bind: () => ({
                        all: async () => ({
                            results: [{
                                id: PROJECT_ID,
                                name: 42,
                                folder_id: 99,
                                size: 'abc',
                                owner: OWNER,
                                created_at: {},
                                updated_at: null,
                            }],
                        }),
                    }),
                }),
            },
        };
        const res = await v2projects.listProjects(req('/api/v2/projects'), env);
        expect(await res.json()).toEqual({
            projects: [{
                id: PROJECT_ID,
                name: '',
                folder_id: null,
                size: 0,
                owner: OWNER,
                created_at: '',
                updated_at: '',
            }],
        });
    });

    test('a wrong-typed blob_key is ignored in favour of the legacy key', async () => {
        const r2Gets = [];
        const env = projectEnv({
            row: { owner: OWNER, name: 'Lab', blob_key: 12345 },
            r2Gets,
        });
        env.PROJECT_DB = {
            prepare(sql) {
                return {
                    bind: () => ({
                        first: async () => (sql.includes('pending, committed') || sql.includes('SELECT pending')
                            ? { pending: 0, committed: 1, blob_key: 12345 }
                            : null),
                    }),
                };
            },
        };
        const res = await v2projects.fetchProject(req('/api/v2/projects/' + PROJECT_ID), env, PROJECT_ID);
        expect(res.status).toBe(200);
        expect(r2Gets).toEqual(['projects/' + PROJECT_ID]);
    });
});
