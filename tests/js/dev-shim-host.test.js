'use strict';

// The local dev login shim (DEV_AUTH_MODE=shim) trusts an x-dev-user header without
// verifying anything. It must only do that for loopback requests, so a shim env var
// accidentally left on the public worker cannot become a header-only login bypass.
// Non-loopback hosts need the explicit DEV_AUTH_SHIM_ALLOW_REMOTE=1 opt-in (tests).

let access;

beforeAll(async () => {
    access = await import('../../server/src/access.js');
});

function req(url, { user = 'owner@example.com', header = 'x-dev-user' } = {}) {
    const headers = user ? { [header]: user } : {};
    return new Request(url + '/api/projects', { headers });
}

const shim = { DEV_AUTH_MODE: 'shim', ACCESS_ALLOWED_EMAILS: '' };

describe('dev shim host restriction', () => {
    test.each([
        ['http://localhost:8788'],
        ['http://127.0.0.1:8788'],
        ['http://127.4.5.6:8788'],
        ['http://[::1]:8788'],
    ])('allows the shim on loopback %s without opt-in', async (base) => {
        const res = await access.verifyAccess(req(base), shim);
        expect(res).toEqual({ ok: true, email: 'owner@example.com' });
    });

    test('rejects the shim on a public hostname without opt-in', async () => {
        const res = await access.verifyAccess(req('https://trace.example.com'), shim);
        expect(res.ok).toBe(false);
        expect(res.status).toBe(403);
        expect(res.error).toMatch(/non-loopback/i);
    });

    test('rejects the shim on a non-loopback host even for the CF email header', async () => {
        const res = await access.verifyAccess(
            req('https://trace.example.com', { header: 'cf-access-authenticated-user-email' }),
            shim
        );
        expect(res.status).toBe(403);
    });

    test('only the explicit value "1" opts in (not "true"/"yes")', async () => {
        for (const value of ['true', 'yes', '0', '']) {
            const res = await access.verifyAccess(req('https://trace.example.com'), {
                ...shim,
                DEV_AUTH_SHIM_ALLOW_REMOTE: value,
            });
            expect(res.status).toBe(403);
        }
        const allowed = await access.verifyAccess(req('https://trace.example.com'), {
            ...shim,
            DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        });
        expect(allowed).toEqual({ ok: true, email: 'owner@example.com' });
    });

    test('isLoopbackHost accepts only real loopback names', () => {
        for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.255.255.255', '::1', '[::1]']) {
            expect(access.isLoopbackHost(h)).toBe(true);
        }
        for (const h of ['localhost.evil.test', 'localhost.', '127.0.0.256', '127.1', '::2', '0.0.0.0', '']) {
            expect(access.isLoopbackHost(h)).toBe(false);
        }
    });
});
