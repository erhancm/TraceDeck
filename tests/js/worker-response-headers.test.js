'use strict';

// Every Worker response must carry the security-header set, and a 500 must not echo the
// internal error message. The v2 D1 router (server/src/v2.js) used to build its own
// Response objects, so its JSON answers shipped without CSP / X-Frame-Options and its
// catch-all leaked `detail: err.message` (D1/R2 errors name tables and buckets).
//
// server/src/index.js cannot be imported here: it pulls the app HTML in via
// `with { type: "text" }`, which Node's ESM loader does not support. This test therefore
// exercises the shared helper plus the v2 router end-to-end, and guards by source that
// neither router re-introduces a private copy of the header/response code.

const fs = require('fs');
const path = require('path');

jest.mock('../../server/src/access.js', () => ({
    verifyAccess: async () => ({ ok: true, email: 'owner@example.com' }),
}));

let handleV2;
let http;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
    http = await import('../../server/src/lib/http.js');
});

const ROOT = path.resolve(__dirname, '../..');

function env(overrides = {}) {
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        MAX_OWNER_STORAGE_BYTES: '2000',
        SNAP_KV: { get: async () => null, put: async () => {}, delete: async () => {} },
        SNAP_R2: { get: async () => null, put: async () => {}, delete: async () => {} },
        PROJECT_DB: { prepare() { throw new Error('no db in header test'); } },
        ...overrides,
    };
}

const SECURITY_HEADERS = [
    'content-security-policy',
    'x-robots-tag',
    'x-content-type-options',
    'x-download-options',
    'x-dns-prefetch-control',
    'x-frame-options',
    'x-permitted-cross-domain-policies',
    'strict-transport-security',
    'referrer-policy',
    'permissions-policy',
    'cross-origin-opener-policy',
    'cross-origin-resource-policy',
];

function expectSecurityHeaders(res) {
    for (const name of SECURITY_HEADERS) {
        expect(res.headers.get(name)).toBeTruthy();
    }
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('x-download-options')).toBe('noopen');
    expect(res.headers.get('x-dns-prefetch-control')).toBe('off');
    expect(res.headers.get('x-permitted-cross-domain-policies')).toBe('none');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy')).toContain("object-src 'none'");
    // No response allows inline scripts: HTML documents get a per-response nonce added by
    // their route; JSON/blobs never run scripts at all.
    expect(res.headers.get('content-security-policy')).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('permissions-policy')).toContain('microphone=()');
    expect(res.headers.get('permissions-policy')).toContain('geolocation=()');
    // Same-origin isolation: no other site may hold this window or load these responses.
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    // COEP is not sent: nothing here needs cross-origin isolation, and it would force all
    // subresources to opt in.
    expect(res.headers.get('cross-origin-embedder-policy')).toBeFalsy();
}

function req(pathname, init = {}) {
    const headers = { 'x-dev-user': 'owner@example.com', ...(init.headers || {}) };
    return new Request('https://share.example.com' + pathname, { ...init, headers });
}

function serverSourceFiles() {
    const files = [];
    (function walk(dir) {
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            if (fs.statSync(full).isDirectory()) walk(full);
            else if (name.endsWith('.js')) files.push(full);
        }
    })(path.join(ROOT, 'server/src'));
    return files;
}

describe('worker security headers', () => {
    test('shared helper sets the full header set on JSON', async () => {
        const res = http.json({ ok: true });
        expectSecurityHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/json');
        expect(await res.json()).toEqual({ ok: true });
    });

    test('JSON replies are explicitly uncacheable', async () => {
        // Per-user API data with no cache directive may be stored by a shared proxy and
        // served to the next requester.
        const res = http.json({ ok: true });
        expect(res.headers.get('cache-control')).toBe('private, no-store');

        const v2 = await handleV2(req('/api/v2/limits'), env());
        expect(v2.headers.get('cache-control')).toBe('private, no-store');

        const notFound = await handleV2(req('/api/v2/nope'), env());
        expect(notFound.headers.get('cache-control')).toBe('private, no-store');

        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const failure = http.internalError(new Error('boom'));
        spy.mockRestore();
        expect(failure.headers.get('cache-control')).toBe('private, no-store');
    });

    test('a cacheable body can override the default directive', () => {
        // The viewer shell revalidates each load and pinned vendor scripts are immutable,
        // so the default must be an overridable fallback, not a hard rule.
        expect(http.DEFAULT_CACHE_CONTROL).toBe('private, no-store');
        const publicAsset = http.securityHeaders({ 'Cache-Control': 'public, max-age=31536000, immutable' });
        expect(publicAsset['Cache-Control']).toBe('public, max-age=31536000, immutable');
        const shell = http.securityHeaders({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        expect(shell['Cache-Control']).toBe('no-cache');
    });

    test('permissions policy disables unused device features but keeps clipboard-write', () => {
        const policy = http.json({ ok: true }).headers.get('permissions-policy');
        for (const feature of [
            'camera', 'microphone', 'geolocation', 'usb', 'payment', 'display-capture',
            'autoplay', 'bluetooth', 'clipboard-read', 'encrypted-media', 'fullscreen',
            'hid', 'idle-detection', 'local-fonts', 'picture-in-picture', 'serial',
            'speaker-selection', 'window-management',
        ]) {
            expect(policy).toContain(`${feature}=()`);
        }
        // The Copy buttons in the viewer call navigator.clipboard.writeText(); reading the
        // clipboard is not a feature the app uses and must stay denied.
        expect(policy).not.toContain('clipboard-write=()');
    });

    test('permissions policy has no wildcard and no deprecated token', () => {
        expect(http.PERMISSIONS_POLICY).not.toContain('*');
        expect(http.PERMISSIONS_POLICY).not.toContain('interest-cohort');
    });

    test('cross-origin policies are shared by every response helper', async () => {
        expect(http.CROSS_ORIGIN_POLICY).toEqual({
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Resource-Policy': 'same-origin',
        });
        const notFound = await handleV2(req('/api/v2/nope'), env());
        expect(notFound.headers.get('cross-origin-opener-policy')).toBe('same-origin');
        expect(notFound.headers.get('cross-origin-resource-policy')).toBe('same-origin');
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const failure = http.internalError(new Error('boom'));
        spy.mockRestore();
        expect(failure.status).toBe(500);
        expect(failure.headers.get('cross-origin-opener-policy')).toBe('same-origin');
        expect(failure.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    });

    test('search engines are kept out of capability links, the shell and vendor assets', async () => {
        // /v/<token> links are capabilities: indexing one would leak a confidential test
        // snapshot through search results. The HTTP header covers JSON/blob/HTML replies,
        // and the shell also carries an in-document meta directive.
        const { vendorResponse } = await import('../../server/src/lib/vendor-assets.js');
        const vendor = vendorResponse('console.log(1)', 'abc123');
        expect(vendor.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
        expect(http.json({ error: 'not found' }, 404).headers.get('x-robots-tag'))
            .toBe('noindex, nofollow, noarchive');
        const html = fs.readFileSync(path.join(ROOT, 'graph_viewer.html'), 'utf8');
        expect(html).toContain('<meta name="robots" content="noindex, nofollow, noarchive">');
    });

    test('v2 success response carries the security headers', async () => {
        const res = await handleV2(req('/api/v2/limits'), env());
        expect(res.status).toBe(200);
        expectSecurityHeaders(res);
        expect(await res.json()).toEqual({ maxSnapshotBytes: 1000, maxOwnerStorageBytes: 2000 });
    });

    test('v2 404 / 405 responses carry the security headers', async () => {
        const notFound = await handleV2(req('/api/v2/nope'), env());
        expect(notFound.status).toBe(404);
        expectSecurityHeaders(notFound);

        const badMethod = await handleV2(req('/api/v2/folders/f1', { method: 'PUT' }), env());
        expect(badMethod.status).toBe(405);
        expectSecurityHeaders(badMethod);
    });

    test('v2 500 hides the internal error message but still sends headers', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const boom = env({
            PROJECT_DB: { prepare() { throw new Error('no such table: secret_folders'); } },
        });
        const res = await handleV2(req('/api/v2/folders'), boom);
        expect(res.status).toBe(500);
        expectSecurityHeaders(res);
        const body = await res.json();
        expect(body).toEqual({ error: 'internal error' });
        expect(JSON.stringify(body)).not.toContain('secret_folders');
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    test('v2 project download carries the security headers', async () => {
        const blob = new Uint8Array([1, 2, 3]);
        const res = await handleV2(req('/api/v2/projects/p-123'), env({
            PROJECT_DB: {
                prepare() {
                    return { bind() { return { first: async () => ({ owner: 'owner@example.com' }) }; } };
                },
            },
            SNAP_R2: { get: async () => ({ body: blob }) },
        }));
        expect(res.status).toBe(200);
        expectSecurityHeaders(res);
        expect(res.headers.get('content-type')).toBe('application/octet-stream');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
    });

    test('routers do not define their own json()/securityHeaders()', () => {
        for (const rel of ['server/src/router.js', 'server/src/v2.js', 'server/src/projects.js']) {
            const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
            expect(src).not.toMatch(/function\s+securityHeaders\b/);
            expect(src).not.toMatch(/function\s+json\b/);
            expect(src).not.toMatch(/detail:\s*String\(err/);
            expect(src).toMatch(/from "\.\/lib\/http\.js"/);
        }
    });

    test('every raw Response in server/src goes through securityHeaders()', () => {
        // Walk the whole worker source tree, not a hand-picked list: raw responses are also
        // built in html-routes.js, snapshots.js, lib/vendor-assets.js and v2/projects.js.
        // A new module that constructs a Response must derive its headers from the shared
        // helper (directly or through a same-file wrapper) or it fails here.
        const files = serverSourceFiles();

        let checked = 0;
        for (const file of files) {
            const src = fs.readFileSync(file, 'utf8');
            const safeNames = new Set();
            for (const m of src.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*securityHeaders\s*\(/g)) {
                safeNames.add(m[1]);
            }
            for (const m of src.matchAll(/function\s+(\w+)\s*\([^)]*\)\s*\{\s*return\s+securityHeaders\s*\(/g)) {
                safeNames.add(m[1]);
            }
            let from = 0;
            for (;;) {
                const at = src.indexOf('new Response(', from);
                if (at === -1) break;
                checked++;
                const window = src.slice(at, at + 400);
                // withoutBody() copies the headers of an already-built response (it only
                // drops the body for HTTP HEAD), so it cannot bypass the security set.
                const direct = window.includes('securityHeaders(');
                const copied = window.includes('new Response(null, {') && window.includes('headers: response.headers');
                const viaName = [...safeNames].some((name) =>
                    new RegExp(`headers\\s*:\\s*${name}\\s*\\(`).test(window) ||
                    (name === 'headers' && /\bheaders\s*[,}]/.test(window)));
                expect({ file: path.relative(ROOT, file), honoured: direct || copied || viaName })
                    .toEqual({ file: path.relative(ROOT, file), honoured: true });
                from = at + 1;
            }
        }
        // Guard against the walk silently finding nothing (e.g. wrong root).
        expect(checked).toBeGreaterThanOrEqual(9);
    });

    test('server/src does not use Response.json/redirect/error shortcuts outside the helper', () => {
        // The guard above only walks `new Response(` calls. Response.json(), .redirect()
        // and .error() build responses elsewhere (and take no shared securityHeaders()),
        // so a future route using one would ship without CSP / frame blocking and still
        // pass the raw-Response check. Only lib/http.js may construct them, and only
        // with the shared header set.
        const off = [];
        for (const file of serverSourceFiles()) {
            const rel = path.relative(ROOT, file);
            if (rel === path.join('server/src/lib/http.js')) continue;
            const src = fs.readFileSync(file, 'utf8');
            for (const m of src.matchAll(/\bResponse\.(json|redirect|error)\s*\(/g)) {
                off.push(`${rel}: Response.${m[1]}`);
            }
        }
        expect(off).toEqual([]);
    });
});
