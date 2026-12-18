'use strict';

// Method matrix for the self-hosted `/vendor/*` static asset route. The route used to
// reject anything except GET (HEAD got 405 + Allow: GET), even though HEAD is defined as
// GET without the body. It now accepts GET and HEAD; HEAD mirrors GET's status and
// headers (ETag, immutable/revalidate cache policy, conditional 304, 404) with an empty
// body, and other verbs answer 405 + Allow: GET, HEAD.

const fs = require('node:fs');
const path = require('node:path');

let lib;

beforeAll(async () => {
    lib = await import('../../server/src/lib/vendor-assets.js');
});

const CODE = 'window.Vendor = 1;\n';
const NAME = 'lib.js';
const FILES = { [NAME]: CODE };

function hashes() {
    return { [NAME]: lib.vendorHash(CODE) };
}

const METHODS = [
    ['GET', 200],
    ['HEAD', 200],
    ['POST', 405],
    ['PUT', 405],
    ['PATCH', 405],
    ['DELETE', 405],
    ['OPTIONS', 405],
    ['TRACE', 405],
];

function call(opts = {}) {
    return lib.serveVendorAsset(FILES, hashes(), NAME, opts);
}

function expectSecurityHeaders(res) {
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
}

describe('vendor asset method matrix', () => {
    test.each(METHODS)('%s → %i', async (method, status) => {
        const res = call({ version: lib.vendorHash(CODE), method });
        expect(res.status).toBe(status);
        expectSecurityHeaders(res);
        if (status === 405) {
            expect(res.headers.get('allow')).toBe('GET, HEAD');
            expect(res.headers.get('content-type')).toBe('application/json');
            expect(await res.json()).toEqual({ error: 'method not allowed' });
        } else {
            expect(res.headers.get('allow')).toBeFalsy();
            expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
            expect(res.headers.get('etag')).toBe(`"${lib.vendorHash(CODE)}"`);
            expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
            const body = await res.text();
            expect(body).toBe(method === 'HEAD' ? '' : CODE);
        }
    });

    test('HEAD without or with a stale ?v= mirrors GET revalidation headers with no body', async () => {
        for (const version of [null, 'deadbeefdeadbeef']) {
            const get = call({ version, method: 'GET' });
            const head = call({ version, method: 'HEAD' });
            for (const key of ['cache-control', 'etag', 'content-type']) {
                expect(head.headers.get(key)).toBe(get.headers.get(key));
            }
            expect(get.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
            expect(await get.text()).toBe(CODE);
            expect(await head.text()).toBe('');
        }
    });

    test('conditional If-None-Match answers 304 for both GET and HEAD with no body', async () => {
        const etag = `"${lib.vendorHash(CODE)}"`;
        for (const method of ['GET', 'HEAD']) {
            const res = call({ version: lib.vendorHash(CODE), ifNoneMatch: etag, method });
            expect(res.status).toBe(304);
            expect(res.headers.get('etag')).toBe(etag);
            expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
            expect(await res.text()).toBe('');
        }
    });

    test('unknown vendor files answer 404 with the same headers and an empty HEAD body', async () => {
        const get = lib.serveVendorAsset(FILES, hashes(), 'missing.js', { method: 'GET' });
        const head = lib.serveVendorAsset(FILES, hashes(), 'missing.js', { method: 'HEAD' });
        expect(get.status).toBe(404);
        expect(head.status).toBe(404);
        expect(head.headers.get('x-frame-options')).toBe(get.headers.get('x-frame-options'));
        expect(await get.text()).toBe('Not found.');
        expect(await head.text()).toBe('');
    });
});

describe('vendor route wiring', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../server/src/router.js'), 'utf8');

    test('router delegates the vendor branch to serveVendorAsset with the request method', () => {
        expect(src).toContain('serveVendorAsset(');
        expect(src).toContain('assets.vendorFiles,');
        expect(src).toContain('assets.vendorHashes,');
        const branch = src.slice(src.indexOf('if (pathname.startsWith("/vendor/"))'));
        expect(branch).toContain('method,');
        expect(branch).not.toContain('methodNotAllowed(["GET"])');
        expect(src).not.toMatch(/function\s+serveVendor\s*\(/);
    });
});
