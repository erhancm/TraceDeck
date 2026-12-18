'use strict';

// API route method matrix (v1 + v2). A known /api/* path called with an unsupported
// method used to fall through to the catch-all and answer 404, indistinguishable from a
// nonexistent endpoint (e.g. POST /api/me, PUT /api/projects, POST /api/v2/limits).
// Now every known path answers 405 with the RFC 9110 Allow header; unknown paths stay
// 404. The guard runs before auth/throttle/body work, so wrong verbs never reach handlers.

const fs = require('node:fs');
const path = require('node:path');

jest.mock('../../server/src/access.js', () => ({
    verifyAccess: async () => ({ ok: true, email: 'owner@example.com' }),
}));

let apiMethods;
let handleV2;

beforeAll(async () => {
    apiMethods = await import('../../server/src/lib/api-methods.js');
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

const ID = 'A'.repeat(43);

const ROUTES = [
    ['/api/me', ['GET', 'HEAD']],
    ['/api/snapshots', ['POST']],
    ['/api/snapshots/' + ID, ['GET', 'HEAD', 'DELETE']],
    ['/api/projects', ['GET', 'HEAD', 'POST']],
    ['/api/projects/' + ID, ['GET', 'HEAD', 'DELETE']],
    ['/api/v2/limits', ['GET', 'HEAD']],
    ['/api/v2/folders', ['GET', 'HEAD', 'POST']],
    ['/api/v2/folders/f1', ['PATCH', 'DELETE']],
    ['/api/v2/projects', ['GET', 'HEAD', 'POST']],
    ['/api/v2/projects/p-1', ['GET', 'HEAD', 'DELETE']],
    ['/api/v2/projects/p-1/move', ['PATCH']],
    ['/api/v2/projects/p-1/rename', ['PATCH']],
];

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

const UNKNOWN_PATHS = [
    '/api',
    '/api/',
    '/api/nope',
    '/api/me/extra',
    '/api/snapshotsX',
    '/api/projectsX',
    '/api/v2',
    '/api/v2/nope',
    '/api/v2/limits/extra',
    '/api/v2/folders/f1/move',
    '/api/v2/projects/p-1/copy',
    '/api/v2/projects/p-1/move/extra',
    '/api/v2/projects/a/b',
];

function expectMethodNotAllowed(res, allow) {
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe(allow.join(', '));
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
}

describe('API route method table', () => {
    test.each(ROUTES)('%s implements its method set and 405s the rest', async (pathname, allow) => {
        expect(apiMethods.allowedApiMethods(pathname)).toEqual(allow);

        for (const method of METHODS) {
            const res = apiMethods.guardApiMethod(pathname, method);
            if (allow.includes(method)) {
                expect({ method, res }).toEqual({ method, res: null });
            } else {
                expectMethodNotAllowed(res, allow);
                expect(await res.json()).toEqual({ error: 'method not allowed' });
            }
        }
    });

    test.each(UNKNOWN_PATHS)('unknown path %s stays 404 for every method', (pathname) => {
        expect(apiMethods.allowedApiMethods(pathname)).toBeNull();
        for (const method of METHODS) {
            expect(apiMethods.guardApiMethod(pathname, method)).toBeNull();
        }
    });
});

describe('v2 router end-to-end method matrix', () => {
    const V2 = [
        ['/api/v2/limits', 'POST', ['GET', 'HEAD']],
        ['/api/v2/folders', 'DELETE', ['GET', 'HEAD', 'POST']],
        ['/api/v2/folders/f1', 'GET', ['PATCH', 'DELETE']],
        ['/api/v2/projects', 'PUT', ['GET', 'HEAD', 'POST']],
        ['/api/v2/projects/p-1', 'PATCH', ['GET', 'HEAD', 'DELETE']],
        ['/api/v2/projects/p-1/move', 'POST', ['PATCH']],
        ['/api/v2/projects/p-1/rename', 'DELETE', ['PATCH']],
    ];

    function request(pathname, method) {
        return new Request('https://share.example.com' + pathname, {
            method,
            headers: { 'x-dev-user': 'owner@example.com' },
        });
    }

    test.each(V2)('%s %s → 405 with Allow %j', async (pathname, method, allow) => {
        const res = await handleV2(request(pathname, method), {});
        expectMethodNotAllowed(res, allow);
        expect(await res.json()).toEqual({ error: 'method not allowed' });
    });

    test('unknown v2 paths stay 404 for supported and unsupported methods', async () => {
        for (const method of ['GET', 'POST', 'PUT']) {
            const res = await handleV2(request('/api/v2/nope', method), {});
            expect(res.status).toBe(404);
            expect(res.headers.get('allow')).toBeFalsy();
        }
    });

    // HEAD must mirror GET exactly: same status and headers, zero body bytes.
    function v2Env() {
        const db = {
            prepare(sql) {
                return {
                    bind() {
                        return {
                            first: async () => (
                                sql.includes('SELECT pending, committed') && sql.includes('FROM projects WHERE id = ? AND owner = ?')
                                    ? { pending: 0, committed: 1, blob_key: null }
                                    : (sql.includes('SELECT owner FROM projects') || sql.includes('SELECT owner, blob_key') ||
                                       sql.includes('SELECT id FROM projects WHERE id = ? AND owner = ?')
                                        ? { id: 'p-1', owner: 'owner@example.com' }
                                        : null)
                            ),
                            all: async () => ({ results: [] }),
                        };
                    },
                };
            },
        };
        const blob = new Uint8Array([1, 2, 3, 4]);
        return {
            DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
            MAX_SNAPSHOT_BYTES: '1000',
            MAX_OWNER_STORAGE_BYTES: '2000',
            PROJECT_DB: db,
            SNAP_R2: { get: async () => ({ body: blob }) },
        };
    }

    function headersObject(res) {
        return Object.fromEntries([...res.headers].sort(([a], [b]) => a.localeCompare(b)));
    }

    test.each([
        ['/api/v2/limits'],
        ['/api/v2/folders'],
        ['/api/v2/projects'],
        ['/api/v2/projects/p-1'],
    ])('HEAD %s returns GET status and headers with an empty body', async (pathname) => {
        const get = await handleV2(request(pathname, 'GET'), v2Env());
        const head = await handleV2(request(pathname, 'HEAD'), v2Env());
        expect(get.status).toBe(200);
        expect(head.status).toBe(get.status);
        expect(head.headers.get('allow')).toBeFalsy();
        expect(headersObject(head)).toEqual(headersObject(get));
        expect(await head.text()).toBe('');
    });

    test('HEAD on a non-GET v2 route is 405 with Allow and an empty body', async () => {
        const res = await handleV2(request('/api/v2/folders/f1', 'HEAD'), {});
        expectMethodNotAllowedBodyless(res, ['PATCH', 'DELETE']);
        expect(await res.text()).toBe('');
    });
});

function expectMethodNotAllowedBodyless(res, allow) {
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe(allow.join(', '));
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
}

describe('router wiring guard', () => {
    const router = fs.readFileSync(path.resolve(__dirname, '../../server/src/router.js'), 'utf8');
    const v2 = fs.readFileSync(path.resolve(__dirname, '../../server/src/v2.js'), 'utf8');
    const http = fs.readFileSync(path.resolve(__dirname, '../../server/src/lib/http.js'), 'utf8');

    test('v1 router checks the shared API method policy before every route branch', () => {
        const call = router.indexOf('guardApiMethod(pathname, method)');
        const check = router.indexOf('if (apiDenied) return apiDenied;');
        const firstRoute = router.indexOf('if (pathname === "/"');
        expect(call).toBeGreaterThan(-1);
        expect(check).toBeGreaterThan(call);
        expect(check).toBeLessThan(firstRoute);
        expect(router).toMatch(/import\s*\{\s*guardApiMethod\s*\}\s*from\s*"\.\/lib\/api-methods\.js"/);
    });

    test('both routers build 405s through the shared helper, never a bare json() copy', () => {
        expect(http).toMatch(/export function methodNotAllowed/);
        for (const [name, src] of [['index.js', router], ['v2.js', v2]]) {
            expect({ name, raw: /json\(\{\s*error:\s*["']method not allowed["']\s*\}\s*,\s*405/.test(src) })
                .toEqual({ name, raw: false });
            expect(src).toContain('methodNotAllowed(');
        }
    });

    test('both routers dispatch HEAD as GET and strip the API response body', () => {
        expect(router).toMatch(/const apiMethod = method === "HEAD" \? "GET" : method;/);
        expect(v2).toMatch(/const method = requestMethod === "HEAD" \? "GET" : requestMethod;/);
        expect(router).toContain('return method === "HEAD" ? withoutBody(res) : res;');
        expect(v2).toContain('method === "HEAD" ? withoutBody(res) : res');
        expect(http).toMatch(/export function withoutBody\(response\)/);
    });
});
