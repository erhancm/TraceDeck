'use strict';

jest.mock('../../server/src/access.js', () => ({
    verifyAccess: async () => ({ ok: true, email: 'owner@example.com' }),
}));

let handleV2;
beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
});

const fs = require('fs');
const path = require('path');

test('v2 router bounds path-segment ids to 64 chars', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../server/src/v2.js'), 'utf8');
    expect(src).toContain('[A-Za-z0-9_-]{1,64}');
    expect(src).not.toMatch(/\[A-Za-z0-9_-\]\+/);
});

describe('v2 listProjects folder query param', () => {
    test('invalid folder id answers 404', async () => {
        const req = new Request('https://share.example.com/api/v2/projects?folder=' + 'A'.repeat(200), {
            headers: { 'x-dev-user': 'owner@example.com' },
        });
        const env = { DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1', SNAP_KV: { get: async () => null, put: async () => {}, delete: async () => {} }, SNAP_R2: { get: async () => null, put: async () => {}, delete: async () => {} }, PROJECT_DB: { prepare() { throw new Error('db should not be touched'); } } };
        const res = await handleV2(req, env);
        expect(res.status).toBe(404);
    });

    test('valid folder id reaches the handler', async () => {
        const req = new Request('https://share.example.com/api/v2/projects?folder=' + 'A'.repeat(43), {
            headers: { 'x-dev-user': 'owner@example.com' },
        });
        const env = { DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1', SNAP_KV: { get: async () => null, put: async () => {}, delete: async () => {} }, SNAP_R2: { get: async () => null, put: async () => {}, delete: async () => {} }, PROJECT_DB: { prepare() { throw new Error('db touched'); } } };
        const res = await handleV2(req, env);
        expect(res.status).toBe(500);
    });
});
