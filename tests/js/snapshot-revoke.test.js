'use strict';

// DELETE /api/snapshots/:token used to check only that the caller was signed in, so any
// team member holding a share link (they get forwarded in chat mail) could revoke a
// colleague's link. Creating a link records `owner` in the KV metadata; revoking must now
// match it. Reading the blob stays a pure capability (public GET by token). The route
// also carries the per-IP throttle every auth route needs (see the throttle block below).
//
// The handler lives in server/src/snapshots.js so it can be exercised here; index.js
// pulls the viewer HTML through a `with { type: "text" }` import that Node cannot load.

let snapshots;

beforeAll(async () => {
    snapshots = await import('../../server/src/snapshots.js');
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const TOKEN = 'B'.repeat(43);

// In-memory KV/R2 so a test can assert nothing was deleted on a rejected request.
// Metadata reads use the sha256 key (64 hex chars); rate-limit counters use `rl:` keys.
function env({ meta = { owner: OWNER, expiresAt: Date.now() + 86400000 }, rawMeta = null, perMin = null } = {}) {
    const store = new Map();
    if (rawMeta !== null) store.set('kv', rawMeta);
    else if (meta) store.set('kv', JSON.stringify(meta));
    store.set('r2', new Uint8Array([1, 2, 3]));
    return {
        DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        RATE_LIMIT_PER_MIN: perMin || '0',
        store,
        SNAP_KV: {
            get: async (key) => {
                if (key.startsWith('rl:')) return store.has(key) ? store.get(key) : null;
                return key.length === 64 && store.has('kv') ? store.get('kv') : null;
            },
            put: async (key, value) => { store.set(key, value); },
            delete: async (key) => {
                if (key.startsWith('rl:')) store.delete(key);
                else if (key.length === 64) store.delete('kv');
            },
        },
        SNAP_R2: {
            delete: async (key) => { if (key.length === 64) store.delete('r2'); },
        },
    };
}

function req({ as = OWNER, ip = '203.0.113.7' } = {}) {
    const headers = { 'cf-connecting-ip': ip };
    if (as) headers['x-dev-user'] = as;
    return new Request('https://share.example.com/api/snapshots/' + TOKEN, { method: 'DELETE', headers });
}

describe('share-link revocation authz', () => {
    test('anonymous DELETE is rejected with 401 and deletes nothing', async () => {
        const e = env();
        const res = await snapshots.deleteSnapshot(req({ as: '' }), TOKEN, e);
        expect(res.status).toBe(401);
        expect(e.store.has('kv')).toBe(true);
        expect(e.store.has('r2')).toBe(true);
    });

    test("another signed-in user cannot revoke the owner's link", async () => {
        const e = env();
        const res = await snapshots.deleteSnapshot(req({ as: OTHER }), TOKEN, e);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'forbidden' });
        expect(e.store.has('kv')).toBe(true);
        expect(e.store.has('r2')).toBe(true);
    });

    test('the owner can revoke and both stores are cleared', async () => {
        const e = env();
        const res = await snapshots.deleteSnapshot(req(), TOKEN, e);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
        expect(e.store.has('kv')).toBe(false);
        expect(e.store.has('r2')).toBe(false);
    });

    test('a record with no owner fails closed (403, nothing deleted)', async () => {
        const e = env({ meta: { expiresAt: Date.now() + 1000 } });
        const res = await snapshots.deleteSnapshot(req(), TOKEN, e);
        expect(res.status).toBe(403);
        expect(e.store.has('r2')).toBe(true);
    });

    test('an unknown token answers 404', async () => {
        const e = env({ meta: null });
        const res = await snapshots.deleteSnapshot(req(), TOKEN, e);
        expect(res.status).toBe(404);
    });

    test('a malformed token answers 404 without touching storage', async () => {
        const e = env();
        const res = await snapshots.deleteSnapshot(req(), 'short', e);
        expect(res.status).toBe(404);
        expect(e.store.has('kv')).toBe(true);
    });

    test('JSON responses carry the security headers', async () => {
        const res = await snapshots.deleteSnapshot(req({ as: OTHER }), TOKEN, env());
        expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
        expect(res.headers.get('x-frame-options')).toBe('DENY');
    });
});

// Revocation verifies an Access JWT like every other auth route; it was missing the
// per-IP throttle. The limiter runs before verifyAccess (same as /api/me) with its own
// bucket, so junk tokens cannot force RSA/JWKS work and revokes do not spend uploads.
describe('share-link revocation throttle', () => {
    test('over-budget request is refused with 429 and deletes nothing', async () => {
        const e = env({ perMin: '1' });
        // A rejected (non-owner) call spends this IP's single request.
        expect((await snapshots.deleteSnapshot(req({ as: OTHER }), TOKEN, e)).status).toBe(403);
        const blocked = await snapshots.deleteSnapshot(req(), TOKEN, e);
        expect(blocked.status).toBe(429);
        const body = await blocked.json();
        expect(body.error).toBe('rate limited');
        expect(body.retryAfter).toBeGreaterThan(0);
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(e.store.has('kv')).toBe(true);
        expect(e.store.has('r2')).toBe(true);
    });

    test('authenticated caller within budget is served; the next one is refused', async () => {
        const e = env({ perMin: '1' });
        expect((await snapshots.deleteSnapshot(req(), TOKEN, e)).status).toBe(200);
        const blocked = await snapshots.deleteSnapshot(req(), TOKEN, e);
        expect(blocked.status).toBe(429);
    });

    test('an anonymous caller cannot spend the budget before the auth check', async () => {
        const e = env({ perMin: '1' });
        expect((await snapshots.deleteSnapshot(req({ as: '' }), TOKEN, e)).status).toBe(401);
        const blocked = await snapshots.deleteSnapshot(req({ as: '' }), TOKEN, e);
        expect(blocked.status).toBe(429);
    });

    test('budgets are per client IP', async () => {
        const e = env({ perMin: '1' });
        // IP1 spends its single request on a rejected (non-owner) call.
        expect((await snapshots.deleteSnapshot(req({ as: OTHER, ip: '198.51.100.1' }), TOKEN, e)).status).toBe(403);
        expect((await snapshots.deleteSnapshot(req({ ip: '198.51.100.1' }), TOKEN, e)).status).toBe(429);
        // A different client IP still has its own budget and revokes the link.
        expect((await snapshots.deleteSnapshot(req({ ip: '198.51.100.2' }), TOKEN, e)).status).toBe(200);
    });
});
