'use strict';

// v1 router glue rejection matrix (item 148).
//
// The v1 router used to live inline in index.js, which imports the bundled HTML through
// `with { type: "text" }` and therefore cannot be imported by Node tests. Extracting the
// dispatch into router.js makes the glue itself testable: unknown paths, API/HTML method
// guards, throttle ordering, malformed-id short-circuits and the top-level catch are all
// exercised here through handleV1(). Every rejection must carry the shared security
// headers, no internal detail, and HEAD must mirror GET with an empty body.

const {
    expectSharedHeaders, expectJsonError, expectHeadMatchesGet,
} = require('./helpers/rejection-assertions.js');

let handleV1, vendorHash;

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
    ({ vendorHash } = await import('../../server/src/lib/vendor-assets.js'));
    HAMMER_HASH = vendorHash(HAMMER);
});

const VIEWER = '<!doctype html>\n<script>\nwindow.T=1;\n</script>\n<style>\nbody{}\n</style>\n';
const HAMMER = 'window.Hammer = { v: 1 };';
let HAMMER_HASH;
const TOKEN = 'T'.repeat(43);

function makeAssets() {
    return {
        viewerHtml: VIEWER,
        vendorFiles: { 'hammer.min.js': HAMMER },
        vendorHashes: { 'hammer.min.js': HAMMER_HASH },
    };
}

function req(path, method = 'GET', extraHeaders = {}) {
    return new Request('https://share.example.com' + path, {
        method,
        headers: extraHeaders,
    });
}

// Any read of env throws: method guards and malformed-id answers must not reach a
// handler, auth, throttle or storage access.
function untouchedEnv() {
    return new Proxy({}, {
        get(_target, prop) {
            throw new Error('env.' + String(prop) + ' touched ACCESS_AUD');
        },
    });
}

function rateEnv(limit = '1') {
    const kv = new Map();
    return {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        RATE_LIMIT_PER_MIN: limit,
        SNAP_KV: {
            get: async (key) => (kv.has(key) ? kv.get(key) : null),
            put: async (key, value) => { kv.set(key, value); },
            delete: async (key) => { kv.delete(key); },
        },
        SNAP_R2: { get: async () => null, put: async () => {}, delete: async () => {} },
        PROJECT_DB: null,
    };
}

// 200 responses override Cache-Control (no-cache for HTML, immutable for vendor), so
// only the invariant security headers are shared with the rejection helper.
function expectSuccessHeaders(res) {
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
}

function expectPlain(res, status, bodyText) {
    expect(res.status).toBe(status);
    expectSharedHeaders(res);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    return res.text().then((text) => {
        expect(text).toBe(bodyText);
        expect(text).not.toMatch(/ACCESS_AUD|JWKS|stack| at /i);
    });
}

describe('unknown paths answer generic 404 without touching env', () => {
    const paths = [
        '/nope', '/api', '/api/nope', '/api/v2x', '/api/v2/nope', '/vendor', '/v',
    ];

    test.each(paths)('GET %s → JSON 404', async (path) => {
        const res = await handleV1(req(path), untouchedEnv(), makeAssets());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test.each(paths)('HEAD %s → empty 404 with GET headers', async (path) => {
        const get = await handleV1(req(path, 'GET'), untouchedEnv(), makeAssets());
        const head = await handleV1(req(path, 'HEAD'), untouchedEnv(), makeAssets());
        expect(head.status).toBe(404);
        expectSharedHeaders(head);
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });

    test('POST unknown path → JSON 404', async () => {
        const res = await handleV1(req('/api/nope', 'POST'), untouchedEnv(), makeAssets());
        await expectJsonError(res, 404, { error: 'not found' });
    });
});

describe('method guards answer 405 + Allow before env access', () => {
    const apiRoutes = [
        ['POST', '/api/me', 'GET, HEAD'],
        ['OPTIONS', '/api/me', 'GET, HEAD'],
        ['GET', '/api/snapshots', 'POST'],
        ['PUT', '/api/snapshots/' + TOKEN, 'GET, HEAD, DELETE'],
        ['PUT', '/api/projects', 'GET, HEAD, POST'],
        ['PATCH', '/api/projects/' + TOKEN, 'GET, HEAD, DELETE'],
        ['POST', '/api/v2/limits', 'GET, HEAD'],
        ['PUT', '/api/v2/folders', 'GET, HEAD, POST'],
        ['PUT', '/api/v2/folders/' + TOKEN, 'PATCH, DELETE'],
        ['PUT', '/api/v2/projects', 'GET, HEAD, POST'],
        ['POST', '/api/v2/projects/' + TOKEN, 'GET, HEAD, DELETE'],
        ['GET', '/api/v2/projects/' + TOKEN + '/move', 'PATCH'],
        ['GET', '/api/v2/projects/' + TOKEN + '/rename', 'PATCH'],
    ];

    test.each(apiRoutes)('%s %s → 405 Allow: %s', async (method, path, allow) => {
        const res = await handleV1(req(path, method), untouchedEnv(), makeAssets());
        await expectJsonError(res, 405, { error: 'method not allowed' });
        expect(res.headers.get('allow')).toBe(allow);
    });

    test('HEAD on POST-only collection is 405 with an empty body', async () => {
        const get = await handleV1(req('/api/snapshots', 'GET'), untouchedEnv(), makeAssets());
        const head = await handleV1(req('/api/snapshots', 'HEAD'), untouchedEnv(), makeAssets());
        expect(head.status).toBe(405);
        expect(head.headers.get('allow')).toBe('POST');
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });

    const readRoutes = [
        ['POST', '/', 'GET, HEAD'],
        ['PUT', '/graph_viewer.html', 'GET, HEAD'],
        ['DELETE', '/v/' + TOKEN, 'GET, HEAD'],
        ['POST', '/vendor/hammer.min.js', 'GET, HEAD'],
    ];

    test.each(readRoutes)('%s %s → 405 Allow: %s', async (method, path, allow) => {
        const res = await handleV1(req(path, method), untouchedEnv(), makeAssets());
        await expectJsonError(res, 405, { error: 'method not allowed' });
        expect(res.headers.get('allow')).toBe(allow);
    });
});

describe('malformed and oversized path segments fail before env access', () => {
    test('GET /v/%E0%A4%A → plain-text 404 before throttle', async () => {
        const res = await handleV1(req('/v/%E0%A4%A'), untouchedEnv(), makeAssets());
        await expectPlain(res, 404, 'Invalid link.');
    });

    test('HEAD /v/%E0%A4%A → empty 404 with GET headers', async () => {
        const get = await handleV1(req('/v/%E0%A4%A'), untouchedEnv(), makeAssets());
        const head = await handleV1(req('/v/%E0%A4%A', 'HEAD'), untouchedEnv(), makeAssets());
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });

    test('empty and oversized share tokens → 404 before throttle', async () => {
        await expectPlain(
            await handleV1(req('/v/'), untouchedEnv(), makeAssets()), 404, 'Invalid link.'
        );
        await expectPlain(
            await handleV1(req('/v/' + 'A'.repeat(257)), untouchedEnv(), makeAssets()),
            404, 'Invalid link.'
        );
    });

    const jsonSites = [
        ['/api/snapshots/%E0%A4%A', 'GET'],
        ['/api/snapshots/%E0%A4%A', 'DELETE'],
        ['/api/projects/%E0%A4%A', 'GET'],
        ['/api/projects/%E0%A4%A', 'DELETE'],
        ['/api/projects/' + 'A'.repeat(257), 'GET'],
        ['/api/snapshots/' + 'A'.repeat(257), 'GET'],
    ];

    test.each(jsonSites)('%s %s → generic JSON 404', async (path, method) => {
        const res = await handleV1(req(path, method), untouchedEnv(), makeAssets());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('HEAD malformed id → empty 404 with matching headers', async () => {
        for (const path of ['/api/projects/%E0%A4%A', '/api/snapshots/%E0%A4%A']) {
            const get = await handleV1(req(path), untouchedEnv(), makeAssets());
            const head = await handleV1(req(path, 'HEAD'), untouchedEnv(), makeAssets());
            expect(head.status).toBe(404);
            expect(await head.text()).toBe('');
            expectHeadMatchesGet(get, head);
        }
    });
});

describe('top-level catch answers generic 500 and strips every HEAD body', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => errorSpy.mockRestore());

    test('API handler exception → 500 JSON with no internal detail', async () => {
        const res = await handleV1(req('/api/me'), untouchedEnv(), makeAssets());
        const body = await expectJsonError(res, 500, { error: 'internal error' });
        expect(Object.keys(body)).toEqual(['error']);
        expect(errorSpy).toHaveBeenCalled();
    });

    test('HEAD API handler exception → 500 with empty body and GET headers', async () => {
        const get = await handleV1(req('/api/me'), untouchedEnv(), makeAssets());
        const head = await handleV1(req('/api/me', 'HEAD'), untouchedEnv(), makeAssets());
        expect(head.status).toBe(500);
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });

    test('non-API handler exception → generic 500 (GET) and empty 500 (HEAD)', async () => {
        const badAssets = {
            get viewerHtml() { throw new Error('boom ACCESS_AUD secret'); },
            vendorFiles: {},
            vendorHashes: {},
        };
        const get = await handleV1(req('/'), untouchedEnv(), badAssets);
        await expectJsonError(get, 500, { error: 'internal error' });
        const head = await handleV1(req('/', 'HEAD'), untouchedEnv(), badAssets);
        expect(head.status).toBe(500);
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });
});

describe('share viewer and vendor route wiring', () => {
    test('GET / serves nonce-tagged viewer; HEAD mirrors headers with no body', async () => {
        const get = await handleV1(req('/'), untouchedEnv(), makeAssets());
        expect(get.status).toBe(200);
        expectSuccessHeaders(get);
        expect(get.headers.get('cache-control')).toBe('no-cache');
        expect(get.headers.get('content-type')).toBe('text/html; charset=utf-8');
        const html = await get.text();
        expect(html).toContain('<script nonce="');
        expect(html).toContain('<style nonce="');
        const head = await handleV1(req('/', 'HEAD'), untouchedEnv(), makeAssets());
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        // HTML responses carry a fresh CSP nonce per request, so compare the stable headers.
        for (const key of ['content-type', 'cache-control', 'x-frame-options', 'referrer-policy']) {
            expect(head.headers.get(key)).toBe(get.headers.get(key));
        }
    });

    test('GET /v/:token serves the share shell; invalid token format is refused', async () => {
        const ok = await handleV1(req('/v/' + TOKEN), {}, makeAssets());
        expect(ok.status).toBe(200);
        expect(await ok.text()).toContain('var token =');
        const bad = await handleV1(req('/v/short'), {}, makeAssets());
        await expectPlain(bad, 404, 'Invalid link.');
    });

    test('viewer throttle answers plain-text 429 before rendering, HEAD matches', async () => {
        const env = {
            RATE_LIMIT_PER_MIN: '1',
            SNAP_KV: { get: async () => '1', put: async () => {} },
        };
        const get = await handleV1(req('/v/' + TOKEN), env, makeAssets());
        expect(get.status).toBe(429);
        expectSharedHeaders(get);
        expect(get.headers.get('retry-after')).toMatch(/^\d+$/);
        await expectPlain(get, 429, 'Too many requests.');
        const head = await handleV1(req('/v/' + TOKEN, 'HEAD'), env, makeAssets());
        expect(head.status).toBe(429);
        expect(await head.text()).toBe('');
        expectHeadMatchesGet(get, head);
    });

    test('vendor version hash controls immutable caching, unknown is plain-text 404', async () => {
        const env = untouchedEnv();
        const ok = await handleV1(
            req('/vendor/hammer.min.js?v=' + HAMMER_HASH), env, makeAssets()
        );
        expect(ok.status).toBe(200);
        expectSuccessHeaders(ok);
        expect(ok.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(ok.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(ok.headers.get('etag')).toBe('"' + HAMMER_HASH + '"');
        expect(await ok.text()).toBe(HAMMER);

        const stale = await handleV1(req('/vendor/hammer.min.js'), env, makeAssets());
        expect(stale.status).toBe(200);
        expect(stale.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');

        await expectPlain(
            await handleV1(req('/vendor/missing.js'), env, makeAssets()),
            404, 'Not found.'
        );
    });
});

describe('throttle ordering through the router', () => {
    const routes = [
        ['GET /api/me', '/api/me', 'GET', 401],
        ['POST /api/snapshots', '/api/snapshots', 'POST', 401],
        ['GET /api/snapshots/:token', '/api/snapshots/' + TOKEN, 'GET', 404],
        ['GET /api/projects', '/api/projects', 'GET', 401],
        ['DELETE /api/projects/:id', '/api/projects/' + TOKEN, 'DELETE', 401],
    ];

    test.each(routes)('%s throttles before auth/storage (401/404 then 429)', async (label, path, method, firstStatus) => {
        const env = rateEnv('1');
        const first = await handleV1(req(path, method), env, makeAssets());
        await expectJsonError(first, firstStatus);
        const second = await handleV1(req(path, method), env, makeAssets());
        const body = await expectJsonError(second, 429, { error: 'rate limited' });
        expect(body.retryAfter).toBeGreaterThan(0);
        expect(second.headers.get('retry-after')).toBe(String(body.retryAfter));
    });
});
