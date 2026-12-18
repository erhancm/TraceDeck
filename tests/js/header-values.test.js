'use strict';

// fetchProject() copies stored project metadata straight into response headers. The
// Response/Headers constructors throw TypeError for CR, LF, NUL or non-Latin-1 values,
// and encodeURIComponent throws URIError on a lone surrogate — so one corrupt or hostile
// metadata row turned a perfectly valid project download into a 500 with a logged stack.
// The helpers in lib/http.js now always produce a safe header value, and the download
// still returns the blob.

let projects;
let http;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
    http = await import('../../server/src/lib/http.js');
});

const OWNER = 'owner@example.com';
const PROJECT_ID = 'A'.repeat(43);
const BLOB = new Uint8Array([7, 8, 9]);

function req() {
    return new Request('https://share.example.com/api/projects/' + PROJECT_ID, {
        headers: { 'x-dev-user': OWNER },
    });
}

function env({ kvMeta = null, d1Name = null, d1UpdatedAt = null } = {}) {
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
            get: async () => ({ body: BLOB }),
            put: async () => {},
            delete: async () => {},
        },
        PROJECT_DB: {
            prepare(sql) {
                return {
                    bind() {
                        return {
                            first: async () => {
                                if (sql.includes('SELECT owner')) return { owner: OWNER };
                                if (sql.includes('SELECT name, updated_at')) {
                                    return { name: d1Name, updated_at: d1UpdatedAt };
                                }
                                return null;
                            },
                        };
                    },
                };
            },
        },
    };
}

describe('header value helpers', () => {
    test('encodeHeaderText percent-encodes normal names', () => {
        expect(http.encodeHeaderText('Lab A / 2026')).toBe(encodeURIComponent('Lab A / 2026'));
    });

    test('encodeHeaderText replaces lone surrogates instead of throwing', () => {
        expect(() => encodeURIComponent('\uD800')).toThrow();
        const encoded = http.encodeHeaderText('x\uD800y');
        expect(encoded).toBe('x%EF%BF%BDy');
        expect(decodeURIComponent(encoded)).toBe('x\uFFFDy');
    });

    test('encodeHeaderText keeps a valid surrogate pair (emoji) round-trippable', () => {
        const encoded = http.encodeHeaderText('Lab \u{1F600}');
        expect(decodeURIComponent(encoded)).toBe('Lab \u{1F600}');
    });

    test.each([
        ['2026-12-16 18:10:00', '2026-12-16 18:10:00'],
        [1700000000000, '1700000000000'],
        ['2026-12-16T18:10:00.000Z', '2026-12-16T18:10:00.000Z'],
    ])('safeHeaderValue keeps printable ASCII %j', (input, expected) => {
        expect(http.safeHeaderValue(input)).toBe(expected);
    });

    test.each([
        ['x\r\ny', 'CRLF'],
        ['x\ny', 'LF'],
        ['x\0y', 'NUL'],
        ['x\u00FCy', 'non-ASCII'],
        ['x\u{1F600}y', 'emoji'],
        ['x\u0007y', 'control char'],
    ])('safeHeaderValue drops %j (%s)', (input) => {
        expect(http.safeHeaderValue(input)).toBe('');
    });

    test('safeHeaderValue drops non-string values', () => {
        expect(http.safeHeaderValue(undefined)).toBe('');
        expect(http.safeHeaderValue(null)).toBe('');
        expect(http.safeHeaderValue({})).toBe('');
        expect(http.safeHeaderValue(true)).toBe('');
    });
});

describe('fetchProject response headers from stored metadata', () => {
    test('baseline: valid metadata still sets both headers', async () => {
        const res = await projects.fetchProject(req(), PROJECT_ID, env({
            kvMeta: { name: 'Lab A', owner: OWNER, updatedAt: 123 },
        }));
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Project-Name')).toBe(encodeURIComponent('Lab A'));
        expect(res.headers.get('X-Project-Updated')).toBe('123');
    });

    test.each([
        ['CRLF', '2026-01-01\r\nX-Injected: 1'],
        ['LF', '2026-01-01\nX-Injected: 1'],
        ['NUL', '2026-01-01\u0000'],
        ['non-Latin-1', '2026-\u4e2d'],
        ['emoji', '2026-\u{1F600}'],
    ])('KV updatedAt with %s still answers 200', async (_label, updatedAt) => {
        const res = await projects.fetchProject(req(), PROJECT_ID, env({
            kvMeta: { name: 'Lab A', owner: OWNER, updatedAt },
        }));
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Project-Updated')).toBe('');
        expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(BLOB));
    });

    test('D1 updated_at with CRLF still answers 200', async () => {
        const res = await projects.fetchProject(req(), PROJECT_ID, env({
            d1Name: 'Lab A',
            d1UpdatedAt: '2026-01-01\r\nX-Injected: 1',
        }));
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Project-Updated')).toBe('');
    });

    test('KV name with a lone surrogate still answers 200', async () => {
        const res = await projects.fetchProject(req(), PROJECT_ID, env({
            kvMeta: { name: 'Lab \uD800', owner: OWNER, updatedAt: 123 },
        }));
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Project-Name')).not.toContain('\uFFFD');
        expect(decodeURIComponent(res.headers.get('X-Project-Name'))).toBe('Lab \uFFFD');
    });

    test('KV name with CRLF and emoji is percent-encoded, never raw', async () => {
        const name = 'Lab\r\nX-Injected: 1 \u{1F600}';
        const res = await projects.fetchProject(req(), PROJECT_ID, env({
            kvMeta: { name, owner: OWNER, updatedAt: 123 },
        }));
        expect(res.status).toBe(200);
        const header = res.headers.get('X-Project-Name');
        expect(header).not.toMatch(/[\r\n]/);
        expect(decodeURIComponent(header)).toBe(name);
    });
});
