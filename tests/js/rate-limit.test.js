'use strict';

// The per-IP throttle that guards the upload routes (server/src/lib/ratelimit.js). It used to
// live inside the share-link create handler in index.js, so the v1 project route had no
// ceiling at all: a signed-in client could write R2 objects as fast as the edge accepted
// them. These checks pin the behaviour the routes now rely on.

let checkRateLimit;

beforeAll(async () => {
    ({ checkRateLimit } = await import('../../server/src/lib/ratelimit.js'));
});

function kvEnv({ perMin = '2', failGet = false, failPut = false } = {}) {
    const store = new Map();
    return {
        store,
        env: {
            RATE_LIMIT_PER_MIN: perMin,
            SNAP_KV: {
                get: async (key) => {
                    if (failGet) throw new Error('kv down');
                    return store.has(key) ? store.get(key) : null;
                },
                put: async (key, value) => {
                    if (failPut) throw new Error('kv down');
                    store.set(key, value);
                },
            },
        },
    };
}

function req(ip = '203.0.113.7') {
    return new Request('https://share.example.com/api/projects', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip },
    });
}

describe('per-IP rate limiter', () => {
    test('disabled when RATE_LIMIT_PER_MIN is unset or 0', async () => {
        const { env } = kvEnv({ perMin: '0' });
        for (let i = 0; i < 10; i++) {
            expect(await checkRateLimit(req(), env, 'project')).toEqual({ ok: true });
        }
    });

    test('allows up to the per-minute budget, then refuses with retryAfter', async () => {
        const { env } = kvEnv({ perMin: '2' });
        expect(await checkRateLimit(req(), env, 'project')).toEqual({ ok: true });
        expect(await checkRateLimit(req(), env, 'project')).toEqual({ ok: true });
        const blocked = await checkRateLimit(req(), env, 'project');
        expect(blocked.ok).toBe(false);
        expect(blocked.retryAfter).toBeGreaterThan(0);
        expect(blocked.retryAfter).toBeLessThanOrEqual(60);
    });

    test('budgets are per client IP', async () => {
        const { env } = kvEnv({ perMin: '1' });
        expect((await checkRateLimit(req('198.51.100.1'), env, 'project')).ok).toBe(true);
        expect((await checkRateLimit(req('198.51.100.1'), env, 'project')).ok).toBe(false);
        expect((await checkRateLimit(req('198.51.100.2'), env, 'project')).ok).toBe(true);
    });

    test('budgets are per scope, so a share upload cannot spend a project budget', async () => {
        const { env } = kvEnv({ perMin: '1' });
        expect((await checkRateLimit(req(), env, 'project')).ok).toBe(true);
        expect((await checkRateLimit(req(), env, 'project')).ok).toBe(false);
        expect((await checkRateLimit(req(), env, 'snap')).ok).toBe(true);
    });

    test('falls open when the counter store errors, and does not fail on a write error', async () => {
        const down = kvEnv({ perMin: '1', failGet: true });
        expect((await checkRateLimit(req(), down.env, 'project')).ok).toBe(true);
        const noWrite = kvEnv({ perMin: '1', failPut: true });
        expect((await checkRateLimit(req(), noWrite.env, 'project')).ok).toBe(true);
    });

    test('uses x-forwarded-for when cf-connecting-ip is absent, and a local bucket otherwise', async () => {
        const { env } = kvEnv({ perMin: '1' });
        const forwarded = new Request('https://share.example.com/api/projects', {
            method: 'POST',
            headers: { 'x-forwarded-for': '192.0.2.9, 10.0.0.1' },
        });
        expect((await checkRateLimit(forwarded, env, 'project')).ok).toBe(true);
        expect((await checkRateLimit(forwarded, env, 'project')).ok).toBe(false);
        const bare = new Request('https://share.example.com/api/projects', { method: 'POST' });
        expect((await checkRateLimit(bare, env, 'project')).ok).toBe(true);
        expect((await checkRateLimit(bare, env, 'project')).ok).toBe(false);
    });
});
