'use strict';

// v1 share-link failure injection and concurrency edges through handleV1() (item 153).
//
// The success matrix (item 149) drives a healthy snapshot create → read → revoke.
// This file exercises what happens when KV/R2 misbehave mid-request and when requests
// race:
//  - capability GET/HEAD when KV or R2 reads fail (fail closed as 404, never 500)
//  - expired-record cleanup ordering (KV row kept until the blob delete succeeds)
//  - revoke when the KV lookup/delete fails (no false {ok:true}) and R2 delete fails
//  - concurrent revoke vs read, and two concurrent revokes

let handleV1;
const crypto = require('node:crypto');

beforeAll(async () => {
    ({ handleV1 } = await import('../../server/src/router.js'));
});

const OWNER = 'owner@example.com';
const OTHER = 'someone-else@example.com';
const TOKEN = 'T'.repeat(43);
const KEY = crypto.createHash('sha256').update(TOKEN).digest('hex');
const BLOB = new Uint8Array([1, 2, 3, 4]);
const ORIGIN = 'https://share.example.com';


function makeEnv({ meta = { owner: OWNER, expiresAt: Date.now() + 86400000 }, blob = true } = {}) {
    const kv = new Map();
    const r2 = new Map();
    if (meta !== null) kv.set(KEY, typeof meta === 'string' ? meta : JSON.stringify(meta));
    if (blob) r2.set(KEY, BLOB);
    const hooks = {
        failKvGet: null,
        failKvDelete: null,
        failR2Get: null,
        failR2Delete: null,
        gateR2Get: null,
        gateR2Delete: null,
        kvDeletes: 0,
        r2Deletes: 0,
        r2Gets: 0,
    };
    const env = {
        DEV_AUTH_MODE: 'shim',
        DEV_AUTH_SHIM_ALLOW_REMOTE: '1',
        SNAP_KV: {
            get: async (key) => {
                if (hooks.failKvGet && hooks.failKvGet(key)) throw new Error('injected KV get failure');
                return kv.has(key) ? kv.get(key) : null;
            },
            put: async () => { throw new Error('unexpected KV put'); },
            delete: async (key) => {
                hooks.kvDeletes += 1;
                if (hooks.failKvDelete && hooks.failKvDelete(key)) throw new Error('injected KV delete failure');
                kv.delete(key);
            },
        },
        SNAP_R2: {
            get: async (key) => {
                hooks.r2Gets += 1;
                if (hooks.gateR2Get) await hooks.gateR2Get();
                if (hooks.failR2Get && hooks.failR2Get(key)) throw new Error('injected R2 get failure');
                return r2.has(key) ? { body: r2.get(key) } : null;
            },
            delete: async (key) => {
                hooks.r2Deletes += 1;
                if (hooks.gateR2Delete) await hooks.gateR2Delete();
                if (hooks.failR2Delete && hooks.failR2Delete(key)) throw new Error('injected R2 delete failure');
                r2.delete(key);
            },
        },
    };
    return { env, kv, r2, hooks };
}

function req(method = 'GET', { as = null } = {}) {
    const headers = {};
    if (as) headers['x-dev-user'] = as;
    return new Request(ORIGIN + '/api/snapshots/' + TOKEN, { method, headers });
}

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

function silenceLogs() {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    return { restore: () => { error.mockRestore(); warn.mockRestore(); } };
}

describe('snapshot capability read — storage failures fail closed', () => {
    test('KV read failure answers 404, not 500, and never touches R2', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failKvGet = () => true;
        const res = await handleV1(req('GET'), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'not found' });
        expect(hooks.r2Gets).toBe(0);
        expect(kv.has(KEY)).toBe(true);
        expect(r2.has(KEY)).toBe(true);
    });

    test('HEAD on a KV read failure mirrors the 404 with no body', async () => {
        const { env, hooks } = makeEnv();
        hooks.failKvGet = () => true;
        const res = await handleV1(req('HEAD'), env);
        expect(res.status).toBe(404);
        expect(await res.text()).toBe('');
    });

    test('R2 read failure answers 404 and leaves the record intact for retry', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failR2Get = () => true;
        const res = await handleV1(req('GET'), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'not found' });
        expect(kv.has(KEY)).toBe(true);
        expect(r2.has(KEY)).toBe(true);

        hooks.failR2Get = null;
        const retry = await handleV1(req('GET'), env);
        expect(retry.status).toBe(200);
        expect(new Uint8Array(await retry.arrayBuffer())).toEqual(BLOB);
    });

    test('missing blob and malformed metadata both answer the same 404', async () => {
        const missing = makeEnv({ blob: false });
        const res1 = await handleV1(req('GET'), missing.env);
        expect(res1.status).toBe(404);
        expect(missing.hooks.r2Gets).toBe(1);

        const corrupt = makeEnv({ meta: '{not json' });
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const res2 = await handleV1(req('GET'), corrupt.env);
        expect(res2.status).toBe(404);
        expect(corrupt.hooks.r2Gets).toBe(0);
        warn.mockRestore();
    });
});

describe('expired-record cleanup ordering', () => {
    const expired = () => ({ owner: OWNER, expiresAt: Date.now() - 1000 });

    test('healthy expired record: 410 and both stores cleared', async () => {
        const { env, kv, r2 } = makeEnv({ meta: expired() });
        const res = await handleV1(req('GET'), env);
        expect(res.status).toBe(410);
        await expect(res.json()).resolves.toEqual({ error: 'expired' });
        expect(kv.has(KEY)).toBe(false);
        expect(r2.has(KEY)).toBe(false);
    });

    test('R2 delete failure keeps the KV row so the next read can retry cleanup', async () => {
        const { env, kv, r2, hooks } = makeEnv({ meta: expired() });
        hooks.failR2Delete = () => true;

        const first = await handleV1(req('GET'), env);
        expect(first.status).toBe(410);
        expect(r2.has(KEY)).toBe(true);
        expect(kv.has(KEY)).toBe(true);

        hooks.failR2Delete = null;
        const second = await handleV1(req('GET'), env);
        expect(second.status).toBe(410);
        expect(r2.has(KEY)).toBe(false);
        expect(kv.has(KEY)).toBe(false);
    });

    test('KV delete failure after blob removal is retried by the next read', async () => {
        const { env, kv, r2, hooks } = makeEnv({ meta: expired() });
        hooks.failKvDelete = () => true;

        const first = await handleV1(req('GET'), env);
        expect(first.status).toBe(410);
        expect(r2.has(KEY)).toBe(false);
        expect(kv.has(KEY)).toBe(true);

        hooks.failKvDelete = null;
        const second = await handleV1(req('GET'), env);
        expect(second.status).toBe(410);
        expect(kv.has(KEY)).toBe(false);
    });

    test('expired record is never served even when cleanup fails', async () => {
        const { env, hooks } = makeEnv({ meta: expired() });
        hooks.failR2Delete = () => true;
        hooks.failKvDelete = () => true;
        const res = await handleV1(req('GET'), env);
        expect(res.status).toBe(410);
        expect(await res.json()).toEqual({ error: 'expired' });
    });
});

describe('snapshot revoke — storage failures', () => {
    test('KV lookup failure fails closed with 404 and deletes nothing', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failKvGet = () => true;
        const res = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(res.status).toBe(404);
        await expect(res.json()).resolves.toEqual({ error: 'not found' });
        expect(hooks.kvDeletes).toBe(0);
        expect(hooks.r2Deletes).toBe(0);
        expect(kv.has(KEY)).toBe(true);
        expect(r2.has(KEY)).toBe(true);
    });

    test('KV delete failure surfaces 500 instead of false {ok:true}; retry finishes', async () => {
        const logs = silenceLogs();
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failKvDelete = () => true;

        const res = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(res.status).toBe(500);
        await expect(res.json()).resolves.toEqual({ error: 'internal error' });
        expect(kv.has(KEY)).toBe(true);

        hooks.failKvDelete = null;
        const retry = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(retry.status).toBe(200);
        await expect(retry.json()).resolves.toEqual({ ok: true });
        expect(kv.has(KEY)).toBe(false);
        expect(r2.has(KEY)).toBe(false);
        logs.restore();
    });

    test('R2 delete failure still revokes the link: KV row removed, GET answers 404', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failR2Delete = () => true;

        const res = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(res.status).toBe(200);
        expect(kv.has(KEY)).toBe(false);
        expect(r2.has(KEY)).toBe(true); // unreachable orphan; KV is the authority

        const got = await handleV1(req('GET'), env);
        expect(got.status).toBe(404);
    });

    test('a non-owner cannot use a storage failure to revoke or probe the link', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        hooks.failR2Delete = () => true;
        hooks.failKvDelete = () => true;
        const res = await handleV1(req('DELETE', { as: OTHER }), env);
        expect(res.status).toBe(403);
        expect(kv.has(KEY)).toBe(true);
        expect(r2.has(KEY)).toBe(true);
    });
});

describe('snapshot revoke concurrency', () => {
    test('read paused on R2 while revoke completes answers 404 instead of serving revoked data', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        const entered = deferred();
        const release = deferred();
        hooks.gateR2Get = async () => { entered.resolve(); await release.promise; };

        const readPromise = handleV1(req('GET'), env);
        await entered.promise;

        const revoke = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(revoke.status).toBe(200);
        expect(kv.has(KEY)).toBe(false);

        release.resolve();
        const read = await readPromise;
        expect(read.status).toBe(404);
        await expect(read.json()).resolves.toEqual({ error: 'not found' });
        expect(r2.has(KEY)).toBe(false);
    });

    test('two concurrent revokes both succeed and leave storage empty', async () => {
        const { env, kv, r2, hooks } = makeEnv();
        const entered = deferred();
        const release = deferred();
        let first = true;
        hooks.gateR2Delete = async () => {
            if (!first) return;
            first = false;
            entered.resolve();
            await release.promise;
        };

        const one = handleV1(req('DELETE', { as: OWNER }), env);
        await entered.promise;
        const two = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(two.status).toBe(200);
        release.resolve();
        const resOne = await one;
        expect(resOne.status).toBe(200);
        await expect(resOne.json()).resolves.toEqual({ ok: true });
        expect(kv.has(KEY)).toBe(false);
        expect(r2.has(KEY)).toBe(false);
    });

    test('revoke after an expired read cleanup is a clean 404', async () => {
        const { env } = makeEnv({ meta: { owner: OWNER, expiresAt: Date.now() - 1000 } });
        const read = await handleV1(req('GET'), env);
        expect(read.status).toBe(410);
        const revoke = await handleV1(req('DELETE', { as: OWNER }), env);
        expect(revoke.status).toBe(404);
    });
});
