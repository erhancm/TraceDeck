'use strict';

// State-changing endpoints (create/rename/delete project or share link) must not be
// triggerable from another site. Auth accepts the Cloudflare Access cookie
// (`CF_Authorization`), which browsers send automatically on cross-site requests, so
// without an Origin check a malicious page could submit a form/fetch to the API using
// the visitor's session (CSRF). verifyAccess now rejects unsafe methods whose Origin
// header exists and differs from the request's own origin.

let access;

beforeAll(async () => {
    access = await import('../../server/src/access.js');
});

function shimEnv() {
    return { DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1', ACCESS_ALLOWED_EMAILS: '' };
}

function req(method, origin, { user = 'owner@example.com', site } = {}) {
    const headers = {};
    if (origin !== undefined) headers.origin = origin;
    if (site !== undefined) headers['sec-fetch-site'] = site;
    if (user) headers['x-dev-user'] = user;
    return new Request('https://share.example.com/api/projects', { method, headers });
}

describe('cross-origin write guard', () => {
    test('rejects a cross-origin POST even with valid credentials', async () => {
        const res = await access.verifyAccess(req('POST', 'https://evil.example'), shimEnv());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(403);
        expect(res.error).toMatch(/cross-origin/i);
    });

    test('rejects cross-origin PUT/PATCH/DELETE', async () => {
        for (const method of ['PUT', 'PATCH', 'DELETE']) {
            const res = await access.verifyAccess(req(method, 'https://evil.example'), shimEnv());
            expect(res.status).toBe(403);
        }
    });

    test('allows same-origin POST/DELETE', async () => {
        for (const method of ['POST', 'DELETE']) {
            const res = await access.verifyAccess(req(method, 'https://share.example.com'), shimEnv());
            expect(res).toEqual({ ok: true, email: 'owner@example.com' });
        }
    });

    test('allows a POST with no Origin header (non-browser client)', async () => {
        const res = await access.verifyAccess(req('POST', undefined), shimEnv());
        expect(res.ok).toBe(true);
    });

    test('rejects the opaque "null" origin from sandboxed frames', async () => {
        const res = await access.verifyAccess(req('POST', 'null'), shimEnv());
        expect(res.status).toBe(403);
    });

    test('rejects a lookalike or malformed origin', async () => {
        for (const origin of ['https://share.example.com.evil.test', 'not a url', 'http://share.example.com']) {
            const res = await access.verifyAccess(req('POST', origin), shimEnv());
            expect(res.status).toBe(403);
        }
    });

    test('does not block GET/HEAD/OPTIONS reads from another origin', async () => {
        for (const method of ['GET', 'HEAD', 'OPTIONS']) {
            const res = await access.verifyAccess(req(method, 'https://other.example'), shimEnv());
            expect(res.ok).toBe(true);
        }
    });

    test('rejects a cross-site write labeled only by Sec-Fetch-Site (Origin missing or stripped)', async () => {
        for (const site of ['cross-site', 'same-site']) {
            const res = await access.verifyAccess(req('POST', undefined, { site }), shimEnv());
            expect(res.ok).toBe(false);
            expect(res.status).toBe(403);
            expect(res.error).toMatch(/cross-origin/i);
        }
    });

    test('rejects an unrecognised Sec-Fetch-Site value', async () => {
        const res = await access.verifyAccess(req('DELETE', undefined, { site: 'evil' }), shimEnv());
        expect(res.status).toBe(403);
    });

    test('allows same-origin and user-initiated writes with no Origin header', async () => {
        for (const site of ['same-origin', 'none']) {
            const res = await access.verifyAccess(req('POST', undefined, { site }), shimEnv());
            expect(res).toEqual({ ok: true, email: 'owner@example.com' });
        }
    });

    test('Sec-Fetch-Site does not block safe methods from a cross-site page', async () => {
        const res = await access.verifyAccess(req('GET', 'https://other.example', { site: 'cross-site' }), shimEnv());
        expect(res.ok).toBe(true);
    });

    test('cross-origin rejection happens before auth (no authenticated side effect)', async () => {
        const res = await access.verifyAccess(req('POST', 'https://evil.example', { user: '' }), shimEnv());
        expect(res.status).toBe(403);
    });

    test('same-origin request with no credentials is still 401', async () => {
        const res = await access.verifyAccess(
            req('POST', 'https://share.example.com', { user: '' }),
            shimEnv()
        );
        expect(res.status).toBe(401);
    });
});
