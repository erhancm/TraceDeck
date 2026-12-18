'use strict';

// Route method matrix for the two HTML document routes: the editor ("/", "/graph_viewer.html")
// and the read-only share viewer ("/v/:token"). Both used to ignore request.method and
// answered 200 with the full app shell for POST, PUT, DELETE, ... — minting a fresh CSP
// nonce for every method. They are now GET/HEAD only; anything else is a 405 with an
// Allow header, and HEAD returns the same headers/status without a body.

const fs = require('node:fs');
const path = require('node:path');

let htmlRoutes;

beforeAll(async () => {
    htmlRoutes = await import('../../server/src/html-routes.js');
});

const HTML = '<html><body>\n<script>\nwindow.ok = 1;\n</script>\n</body></html>';
const TOKEN = 'A'.repeat(43);
const ALLOWED = 'GET, HEAD';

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

function expectSecurityHeaders(res) {
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
}

describe('editor route method matrix', () => {
    test.each(METHODS)('%s → %i', async (method, status) => {
        const res = htmlRoutes.serveEditor(HTML, method);
        expect(res.status).toBe(status);
        expectSecurityHeaders(res);
        if (status === 405) {
            expect(res.headers.get('allow')).toBe(ALLOWED);
            expect(res.headers.get('content-type')).toBe('application/json');
            expect(await res.json()).toEqual({ error: 'method not allowed' });
        } else {
            expect(res.headers.get('allow')).toBeFalsy();
            expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
            expect(res.headers.get('cache-control')).toBe('no-cache');
            const body = await res.text();
            if (method === 'HEAD') expect(body).toBe('');
            else expect(body).toContain('<script nonce="');
        }
    });
});

describe('share viewer route method matrix', () => {
    test.each(METHODS)('%s → %i', async (method, status) => {
        const res = htmlRoutes.serveViewer(HTML, TOKEN, method);
        expect(res.status).toBe(status);
        expectSecurityHeaders(res);
        if (status === 405) {
            expect(res.headers.get('allow')).toBe(ALLOWED);
            expect(await res.json()).toEqual({ error: 'method not allowed' });
        } else {
            expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
            expect(res.headers.get('cache-control')).toBe('no-cache');
            const body = await res.text();
            if (method === 'HEAD') expect(body).toBe('');
            else {
                expect(body).toContain(TOKEN);
                expect(body).toContain('<script nonce="');
            }
        }
    });

    test('invalid token stays 404 for GET/HEAD and 405 for other methods', async () => {
        const get = htmlRoutes.serveViewer(HTML, 'bad token!', 'GET');
        expect(get.status).toBe(404);
        const head = htmlRoutes.serveViewer(HTML, 'bad token!', 'HEAD');
        expect(head.status).toBe(404);
        const post = htmlRoutes.serveViewer(HTML, 'bad token!', 'POST');
        expect(post.status).toBe(405);
        expect(post.headers.get('allow')).toBe(ALLOWED);
    });
});

describe('router wiring', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../server/src/router.js'), 'utf8');

    test('editor and share branches delegate to html-routes, not a local 200 Response', () => {
        const importLine = (src.match(/import\s*\{([^}]*)\}\s*from\s*"\.\/html-routes\.js"/) || [])[1] || '';
        for (const name of ['guardReadMethod', 'serveEditor', 'serveViewer']) {
            expect(importLine).toContain(name);
        }
        // Both HTML routes pass the request method through so the guard and HEAD handling apply.
        expect(src).toContain('serveEditor(assets.viewerHtml, method)');
        expect(src).toContain('serveViewer(assets.viewerHtml, token, method)');
        // The old private HTML handlers built unconditional 200 responses and must stay gone.
        expect(src).not.toMatch(/function\s+serveEditor\s*\(/);
        expect(src).not.toMatch(/function\s+serveViewer\s*\(/);
    });

    test('share route rejects non-read methods before the per-IP rate limit', () => {
        const share = src.slice(src.indexOf('if (pathname.startsWith("/v/"))'));
        const guard = share.indexOf('guardReadMethod(method)');
        const rl = share.indexOf('checkRateLimit(');
        expect(guard).toBeGreaterThan(-1);
        expect(rl).toBeGreaterThan(-1);
        expect(guard).toBeLessThan(rl);
    });
});
