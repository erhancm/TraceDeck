'use strict';

// Read-route and non-JSON rejection matrix (item 145).
//
// Mirrors the write matrix from item 144 for the public read surface: GET /api/me,
// project list/download, GET /api/snapshots/:token, the HTML share viewer (/v/:token)
// and /vendor/*. Every rejection must carry the shared security-header set, a bounded
// body with no internal detail, and the shared 429 contract. The non-JSON routes answer
// plain text; GET and HEAD must expose the same headers (Content-Type included) with an
// empty body for HEAD.

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

let http, me, projects, snapshots, htmlRoutes, vendor;

beforeAll(async () => {
    http = await import('../../server/src/lib/http.js');
    me = await import('../../server/src/me.js');
    projects = await import('../../server/src/projects.js');
    snapshots = await import('../../server/src/snapshots.js');
    htmlRoutes = await import('../../server/src/html-routes.js');
    vendor = await import('../../server/src/lib/vendor-assets.js');
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const TOKEN = 'T'.repeat(43);
const PROJECT_ID = 'P'.repeat(43);
const snapshotHash = (token) => createHash('sha256').update(token).digest('hex');
const projectHash = (id) => 'proj:' + createHash('sha256').update(id).digest('hex');

const {
    INTERNAL_DETAIL, expectSharedHeaders, expectJsonError, expectHeadMatchesGet,
} = require('./helpers/rejection-assertions.js');

function makeEnv({ kv = [], r2 = [], db = null, extra = {} } = {}) {
    const kvMap = new Map(kv);
    const r2Map = new Map(r2);
    const deletes = [];
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        SNAP_KV: {
            get: async (k) => (kvMap.has(k) ? kvMap.get(k) : null),
            put: async (k, v) => { kvMap.set(k, v); },
            delete: async (k) => { deletes.push('kv:' + k); kvMap.delete(k); },
        },
        SNAP_R2: {
            get: async (k) => (r2Map.has(k) ? { body: r2Map.get(k) } : null),
            put: async (k, v) => { r2Map.set(k, v); },
            delete: async (k) => { deletes.push('r2:' + k); r2Map.delete(k); },
        },
        deletes,
        ...extra,
    };
    if (db) env.PROJECT_DB = db;
    return env;
}

function req(pathname, { method = 'GET', user = OWNER, headers = {} } = {}) {
    const h = new Headers(headers);
    if (user) h.set('x-dev-user', user);
    return new Request('https://share.example.com' + pathname, { method, headers: h });
}

function expectPlain(res, status, body) {
    expect(res.status).toBe(status);
    expectSharedHeaders(res);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    return res.text().then((text) => {
        expect(text).toBe(body);
        expect(text).not.toMatch(INTERNAL_DETAIL);
    });
}

// ─── plain-text helpers ────────────────────────────────────────────────────────

describe('plain-text response helpers', () => {
    test('text() sets explicit charset and shared headers; HEAD mirrors it with no body', async () => {
        const get = http.text('Not found.', 404);
        const head = http.text('Not found.', 404, {}, 'HEAD');
        await expectPlain(get, 404, 'Not found.');
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });

    test('textRateLimited uses the same retryAfter rounding and header as rateLimited', async () => {
        const json429 = http.rateLimited(12.2);
        const text429 = http.textRateLimited(12.2);
        expect(json429.headers.get('retry-after')).toBe('13');
        expect(text429.headers.get('retry-after')).toBe('13');
        await expectPlain(text429, 429, 'Too many requests.');
        expect(http.retryAfterSeconds(-5)).toBe(60);
        expect(http.retryAfterSeconds('x')).toBe(60);
        expect(http.textRateLimited(0).headers.get('retry-after')).toBe('60');
    });

    test('textRateLimited HEAD carries headers including Retry-After and an empty body', async () => {
        const get = http.textRateLimited(5);
        const head = http.textRateLimited(5, 'HEAD');
        await expectPlain(get, 429, 'Too many requests.');
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });
});

// ─── GET /api/me ───────────────────────────────────────────────────────────────

describe('GET /api/me read rejections and success', () => {
    test('200 success is JSON with shared headers and no-store', async () => {
        const res = await me.handleMe(req('/api/me'), makeEnv());
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(await res.json()).toEqual({ authenticated: true, email: OWNER });
    });

    test('401 anonymous body has no internal detail', async () => {
        const res = await me.handleMe(req('/api/me', { user: '' }), makeEnv());
        const body = await expectJsonError(res, 401);
        expect(body.authenticated).toBe(false);
    });

    test('403 disallowed email stays generic', async () => {
        const env = makeEnv({ extra: { ACCESS_ALLOWED_EMAILS: OWNER } });
        const res = await me.handleMe(req('/api/me', { user: OTHER }), env);
        await expectJsonError(res, 403, { error: 'email not allowed' });
    });

    test('500 misconfiguration does not name env vars to the caller', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const env = { DEV_AUTH_MODE: '', SNAP_KV: makeEnv().SNAP_KV };
            const r = new Request('https://share.example.com/api/me', {
                headers: { 'cf-access-jwt-assertion': 'not-a-real-token' },
            });
            const res = await me.handleMe(r, env);
            await expectJsonError(res, 500, { error: 'internal error' });
            expect(spy).toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });

    test('429 uses the shared JSON shape and Retry-After', async () => {
        const env = makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } });
        expect((await me.handleMe(req('/api/me'), env)).status).toBe(200);
        const res = await me.handleMe(req('/api/me'), env);
        await expectJsonError(res, 429);
    });
});

// ─── project list / download (v1) ─────────────────────────────────────────────

describe('project list read rejections and success', () => {
    test('401 anonymous', async () => {
        const res = await projects.listProjects(req('/api/projects', { user: '' }), makeEnv());
        await expectJsonError(res, 401);
    });

    test('429 uses the shared JSON shape and Retry-After', async () => {
        const env = makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } });
        expect((await projects.listProjects(req('/api/projects'), env)).status).toBe(200);
        const res = await projects.listProjects(req('/api/projects'), env);
        await expectJsonError(res, 429);
    });

    test('oversized id list is a bounded 400', async () => {
        const res = await projects.listProjects(
            req('/api/projects', { headers: { 'x-project-ids': 'A'.repeat(8193) } }),
            makeEnv(),
        );
        await expectJsonError(res, 400, { error: 'too many project ids' });
    });

    test('200 empty list is JSON with shared headers', async () => {
        const res = await projects.listProjects(req('/api/projects'), makeEnv());
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(await res.json()).toEqual([]);
    });
});

describe('project download read rejections and success', () => {
    const r2Key = 'projects/' + PROJECT_ID;
    const blob = new TextEncoder().encode('PK\x03\x04project-bytes');
    const readyEnv = () => makeEnv({
        kv: [[projectHash(PROJECT_ID), JSON.stringify({ name: 'Lab & Test <1>', size: blob.length, owner: OWNER, updatedAt: 1700000000000 })]],
        r2: [[r2Key, blob]],
    });

    test('401 anonymous', async () => {
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID, { user: '' }), PROJECT_ID, readyEnv());
        await expectJsonError(res, 401);
    });

    test('malformed id is a generic 404', async () => {
        const res = await projects.fetchProject(req('/api/projects/bad id'), 'bad id', readyEnv());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('unknown id is a generic 404', async () => {
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, makeEnv());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('foreign-owned project answers 404 like an unknown id', async () => {
        const res = await projects.fetchProject(
            req('/api/projects/' + PROJECT_ID, { user: OTHER }),
            PROJECT_ID,
            readyEnv(),
        );
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('429 uses the shared JSON shape and Retry-After', async () => {
        const env = makeEnv({ extra: { RATE_LIMIT_PER_MIN: '1' } });
        await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, env);
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, env);
        await expectJsonError(res, 429);
    });

    test('200 download carries octet-stream, no-store and safe metadata headers', async () => {
        const res = await projects.fetchProject(req('/api/projects/' + PROJECT_ID), PROJECT_ID, readyEnv());
        expect(res.status).toBe(200);
        expectSharedHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(res.headers.get('content-encoding')).toBe('identity');
        expect(res.headers.get('x-project-name')).toBe(encodeURIComponent('Lab & Test <1>'));
        expect(res.headers.get('x-project-updated')).toBe('1700000000000');
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(blob);
    });
});

// ─── GET /api/snapshots/:token ───────────────────────────────────────────────

describe('shared snapshot read rejections and success', () => {
    const hash = snapshotHash(TOKEN);
    const blob = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]);

    test('malformed token is a generic 404', async () => {
        const res = await snapshots.fetchSnapshot('not a token!', makeEnv());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('unknown token is a generic 404', async () => {
        const res = await snapshots.fetchSnapshot(TOKEN, makeEnv());
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('corrupt KV metadata is 404 (not 500)', async () => {
        const res = await snapshots.fetchSnapshot(TOKEN, makeEnv({ kv: [[hash, '{broken']] }));
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('expired snapshot is 410 with generic body and cleaned up', async () => {
        const env = makeEnv({
            kv: [[hash, JSON.stringify({ expiresAt: Date.now() - 1000, size: blob.length })]],
            r2: [[hash, blob]],
        });
        const res = await snapshots.fetchSnapshot(TOKEN, env);
        await expectJsonError(res, 410, { error: 'expired' });
        expect(env.deletes.sort()).toEqual(['kv:' + hash, 'r2:' + hash].sort());
    });

    test('missing R2 blob is 404 even when metadata exists', async () => {
        const env = makeEnv({
            kv: [[hash, JSON.stringify({ expiresAt: Date.now() + 60000, size: blob.length })]],
        });
        const res = await snapshots.fetchSnapshot(TOKEN, env);
        await expectJsonError(res, 404, { error: 'not found' });
    });

    test('readSnapshot 429 uses shared JSON shape and Retry-After', async () => {
        const env = makeEnv({
            kv: [[hash, JSON.stringify({ expiresAt: Date.now() + 60000, size: blob.length })]],
            r2: [[hash, blob]],
            extra: { RATE_LIMIT_PER_MIN: '1' },
        });
        expect((await snapshots.readSnapshot(req('/api/snapshots/' + TOKEN), TOKEN, env)).status).toBe(200);
        const res = await snapshots.readSnapshot(req('/api/snapshots/' + TOKEN), TOKEN, env);
        await expectJsonError(res, 429);
    });

    test('200 returns the gzip blob with octet-stream, no-store and encryption flag', async () => {
        for (const [hasPassword, flag] of [[true, '1'], [false, '0']]) {
            const env = makeEnv({
                kv: [[hash, JSON.stringify({ expiresAt: Date.now() + 60000, size: blob.length, hasPassword })]],
                r2: [[hash, blob]],
            });
            const res = await snapshots.fetchSnapshot(TOKEN, env);
            expect(res.status).toBe(200);
            expectSharedHeaders(res);
            expect(res.headers.get('content-type')).toBe('application/octet-stream');
            expect(res.headers.get('content-encoding')).toBe('identity');
            expect(res.headers.get('x-snapshot-encrypted')).toBe(flag);
            expect(new Uint8Array(await res.arrayBuffer())).toEqual(blob);
        }
    });
});

// ─── /v/:token viewer (plain text errors) ────────────────────────────────────

describe('share viewer plain-text errors', () => {
    const HTML = '<html><body></body></html>';

    test('invalid token 404 is plain text; HEAD mirrors headers with empty body', async () => {
        const get = htmlRoutes.serveViewer(HTML, 'bad token!', 'GET');
        const head = htmlRoutes.serveViewer(HTML, 'bad token!', 'HEAD');
        await expectPlain(get, 404, 'Invalid link.');
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });

    test('viewer 429 helper is plain text and HEAD mirrors headers', async () => {
        const get = http.textRateLimited(30);
        const head = http.textRateLimited(30, 'HEAD');
        await expectPlain(get, 429, 'Too many requests.');
        expect(get.headers.get('retry-after')).toBe('30');
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });

    test('viewer 405 stays JSON method-not-allowed with Allow', async () => {
        const res = htmlRoutes.serveViewer(HTML, TOKEN, 'POST');
        await expectJsonError(res, 405, { error: 'method not allowed' });
        expect(res.headers.get('allow')).toBe('GET, HEAD');
    });
});

// ─── /vendor/* plain-text 404 and header parity ──────────────────────────────

describe('vendor asset read responses', () => {
    const CODE = 'window.Vendor = 1;\n';
    const FILES = { 'lib.js': CODE };
    const hashes = () => ({ 'lib.js': vendor.vendorHash(CODE) });

    test('unknown file 404 GET/HEAD share headers and Content-Type', async () => {
        const get = vendor.serveVendorAsset(FILES, hashes(), 'missing.js', { method: 'GET' });
        const head = vendor.serveVendorAsset(FILES, hashes(), 'missing.js', { method: 'HEAD' });
        await expectPlain(get, 404, 'Not found.');
        expectHeadMatchesGet(get, head);
        expect(await head.text()).toBe('');
    });

    test('200 GET/HEAD keep the immutable cache and ETag headers', async () => {
        const h = hashes();
        const get = vendor.serveVendorAsset(FILES, h, 'lib.js', { method: 'GET', version: h['lib.js'] });
        const head = vendor.serveVendorAsset(FILES, h, 'lib.js', { method: 'HEAD', version: h['lib.js'] });
        expect(get.status).toBe(200);
        for (const key of ['content-type', 'etag', 'cache-control', 'content-security-policy', 'x-frame-options']) {
            expect(head.headers.get(key)).toBe(get.headers.get(key));
        }
        expect(await get.text()).toBe(CODE);
        expect(await head.text()).toBe('');
    });
});

// ─── router wiring ────────────────────────────────────────────────────────────

describe('router wiring for non-JSON errors', () => {
    const indexSrc = fs.readFileSync(path.resolve(__dirname, '../../server/src/router.js'), 'utf8');
    const vendorSrc = fs.readFileSync(path.resolve(__dirname, '../../server/src/lib/vendor-assets.js'), 'utf8');
    const htmlSrc = fs.readFileSync(path.resolve(__dirname, '../../server/src/html-routes.js'), 'utf8');

    test('viewer route uses shared plain-text helpers, never inline Responses', () => {
        const branch = indexSrc.slice(indexSrc.indexOf('pathname.startsWith("/v/")'));
        expect(branch).toContain('text("Invalid link.", 404, {}, method)');
        expect(branch).toContain('textRateLimited(rl.retryAfter, method)');
        expect(branch.slice(0, branch.indexOf('serveViewer'))).not.toContain('new Response(');
    });

    test('share snapshot GET delegates to the testable readSnapshot module', () => {
        expect(indexSrc).toContain('readSnapshot(request, token, env)');
        expect(indexSrc).not.toMatch(/async function fetchSnapshot/);
    });

    test('vendor 404 and html invalid-token use text(), not bare Response bodies', () => {
        expect(vendorSrc).toContain('text("Not found.", 404, {}, method)');
        expect(htmlSrc).toContain('text("Invalid link.", 404, {}, method)');
        expect(vendorSrc).not.toContain('new Response(head ? null');
        expect(htmlSrc).not.toContain('new Response(isHead(method) ? null');
    });
});
