'use strict';

// Security invariant: every route that verifies a Cloudflare Access JWT must spend its
// per-IP throttle BEFORE verifyAccess(). Verifying a token imports an RSA key, and an
// unknown `kid` can trigger a JWKS refresh; checking auth first would let an anonymous
// caller use the route as a CPU/egress amplifier. Item 124 added this ordering to
// /api/me, DELETE /api/snapshots/:token and GET /api/v2/limits, but the v1 project
// routes, POST /api/snapshots and all other v2 routes still checked auth first.
//
// Proof pattern: with a 1-per-minute budget, an anonymous caller's first request gets
// 401 (and spends the bucket). If the throttle ran after auth, a second anonymous call
// would still be 401; with throttle-first it must be 429.

let projects, createSnapshot, handleV2;

beforeAll(async () => {
    projects = await import('../../server/src/projects.js');
    ({ createSnapshot } = await import('../../server/src/create-snapshot.js'));
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

const ID = 'A'.repeat(43);

function env() {
    const store = new Map();
    return {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        RATE_LIMIT_PER_MIN: '1',
        MAX_SNAPSHOT_BYTES: '1000',
        SNAP_KV: {
            get: async (key) => (store.has(key) ? store.get(key) : null),
            put: async (key, value) => { store.set(key, value); },
            delete: async (key) => { store.delete(key); },
        },
        SNAP_R2: { get: async () => null, put: async () => {}, delete: async () => {} },
        PROJECT_DB: null,
    };
}

function req(path, { method = 'GET' } = {}) {
    return new Request('https://share.example.com' + path, { method });
}

function expectThrottledBeforeAuth(call, label) {
    test(label + ' throttles before auth', async () => {
        const e = env();
        const first = await call(e);
        expect(first.status).toBe(401);
        const second = await call(e);
        expect(second.status).toBe(429);
        expect(second.headers.get('retry-after')).toMatch(/^\d+$/);
        expect(second.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
        const body = await second.json();
        expect(body.error).toBe('rate limited');
        expect(body.retryAfter).toBeGreaterThan(0);
    });
}

describe('v1 project routes throttle before Access verification', () => {
    expectThrottledBeforeAuth(
        (e) => projects.createProject(req('/api/projects', { method: 'POST' }), e),
        'POST /api/projects'
    );
    expectThrottledBeforeAuth(
        (e) => projects.fetchProject(req('/api/projects/' + ID), ID, e),
        'GET /api/projects/:id'
    );
    expectThrottledBeforeAuth(
        (e) => projects.listProjects(req('/api/projects'), e),
        'GET /api/projects'
    );
    expectThrottledBeforeAuth(
        (e) => projects.deleteProject(req('/api/projects/' + ID, { method: 'DELETE' }), ID, e),
        'DELETE /api/projects/:id'
    );
});

describe('POST /api/snapshots throttles before Access verification', () => {
    expectThrottledBeforeAuth(
        (e) => createSnapshot(req('/api/snapshots', { method: 'POST' }), e),
        'POST /api/snapshots'
    );
});

describe('v2 routes throttle before Access verification', () => {
    const routes = [
        ['GET /api/v2/limits', 'GET', '/api/v2/limits'],
        ['GET /api/v2/folders', 'GET', '/api/v2/folders'],
        ['POST /api/v2/folders', 'POST', '/api/v2/folders'],
        ['PATCH /api/v2/folders/:id', 'PATCH', '/api/v2/folders/' + ID],
        ['DELETE /api/v2/folders/:id', 'DELETE', '/api/v2/folders/' + ID],
        ['GET /api/v2/projects', 'GET', '/api/v2/projects'],
        ['POST /api/v2/projects', 'POST', '/api/v2/projects'],
        ['GET /api/v2/projects/:id', 'GET', '/api/v2/projects/' + ID],
        ['DELETE /api/v2/projects/:id', 'DELETE', '/api/v2/projects/' + ID],
        ['PATCH /api/v2/projects/:id/move', 'PATCH', '/api/v2/projects/' + ID + '/move'],
        ['PATCH /api/v2/projects/:id/rename', 'PATCH', '/api/v2/projects/' + ID + '/rename'],
    ];
    for (const [label, method, path] of routes) {
        expectThrottledBeforeAuth(
            (e) => handleV2(req(path, { method }), e),
            label
        );
    }
});
