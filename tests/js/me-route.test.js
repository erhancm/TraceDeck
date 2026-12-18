'use strict';

// GET /api/me verifies the Access JWT, which imports an RSA key and can trigger a
// JWKS refetch on an unknown `kid`. It was the last route reaching verifyAccess()
// without the per-IP throttle every other auth route has (snap, view, snap-read,
// project, project-read, project-v2, project-v2-read). These checks pin the
// throttle on the route module and the router handoff.

const fs = require('node:fs');
const path = require('node:path');

let me;

beforeAll(async () => {
    me = await import('../../server/src/me.js');
});

function makeEnv(store = new Map(), extra = {}) {
    return {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        RATE_LIMIT_PER_MIN: '1',
        SNAP_KV: {
            get: async (key) => (store.has(key) ? store.get(key) : null),
            put: async (key, value) => { store.set(key, value); },
            delete: async () => {},
        },
        ...extra,
    };
}

function req({ ip = '203.0.113.7', user = 'owner@example.com' } = {}) {
    const headers = { 'cf-connecting-ip': ip };
    if (user) headers['x-dev-user'] = user;
    return new Request('https://share.example.com/api/me', { headers });
}

describe('GET /api/me access throttle', () => {
    test('authenticated caller gets the email within budget', async () => {
        const res = await me.handleMe(req(), makeEnv());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ authenticated: true, email: 'owner@example.com' });
        expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    });

    test('a second request in the same window is refused before JWT verification', async () => {
        const env = makeEnv();
        expect((await me.handleMe(req(), env)).status).toBe(200);
        const blocked = await me.handleMe(req(), env);
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(await blocked.json()).toEqual({ error: 'rate limited', retryAfter: expect.any(Number) });
        expect(blocked.headers.get('cache-control')).toBe('private, no-store');
    });

    test('the me bucket is per IP and separate from other scopes', async () => {
        const env = makeEnv();
        expect((await me.handleMe(req({ ip: '198.51.100.1' }), env)).status).toBe(200);
        expect((await me.handleMe(req({ ip: '198.51.100.1' }), env)).status).toBe(429);
        expect((await me.handleMe(req({ ip: '198.51.100.2' }), env)).status).toBe(200);
    });

    test('unauthenticated caller still gets the auth error while under budget', async () => {
        const res = await me.handleMe(req({ user: '' }), makeEnv());
        expect(res.status).toBe(401);
        expect((await res.json()).authenticated).toBe(false);
    });
});

describe('router uses the throttled handler', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server/src/router.js'), 'utf8');

    test('/api/me delegates to handleMe', () => {
        expect(src).toMatch(/pathname === "\/api\/me"[\s\S]{0,160}handleMe\(request, env\)/);
    });

    test('router does not verify Access directly for /api/me', () => {
        const block = src.slice(src.indexOf('pathname === "/api/me"'), src.indexOf('pathname === "/api/snapshots"'));
        expect(block).not.toMatch(/verifyAccess\(/);
    });
});
