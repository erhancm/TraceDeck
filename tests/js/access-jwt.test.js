'use strict';

// Cloudflare Access JWT verification (server/src/access.js) is the only gate in front of
// every write/read of private projects. These tests sign real RS256 tokens against a
// throwaway key and check that the verifier fails CLOSED on missing/incorrect claims:
// a signed token without `exp` used to be accepted forever, and a token minted for a
// different Access team (wrong `iss`) was accepted as long as its `aud` matched.

const { webcrypto } = require('crypto');

const subtle = webcrypto.subtle;
const TEAM = 'team.cloudflareaccess.com';
const ISSUER = 'https://' + TEAM;
const AUD = 'aud-tag-123';

let verifyAccess;

beforeAll(async () => {
    ({ verifyAccess } = await import('../../server/src/access.js'));
});

function b64url(buf) {
    return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function newKey(kid = 'k1') {
    const pair = await subtle.generateKey(
        { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        true,
        ['sign', 'verify']
    );
    const jwk = await subtle.exportKey('jwk', pair.publicKey);
    return { privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' } };
}

async function sign(header, payload, privateKey) {
    const h = b64url(JSON.stringify(header));
    const p = b64url(JSON.stringify(payload));
    const sig = await subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(h + '.' + p));
    return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

function env() {
    return { DEV_AUTH_MODE: 'access', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: '' };
}

function requestWith(token) {
    return new Request('https://share.example.com/api/projects', {
        headers: { 'cf-access-jwt-assertion': token },
    });
}

let key;
let otherKey;
let jwksFor;
let fetchCalls;

beforeAll(async () => {
    key = await newKey('k1');
    otherKey = await newKey('k2');
    jwksFor = () => [key.jwk];
    fetchCalls = [];
    // The verifier is the only caller that fetches the team's JWKS; serve the test key.
    jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
        fetchCalls.push(String(url));
        const body = JSON.stringify({ keys: jwksFor(String(url)) });
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': String(Buffer.byteLength(body)) }),
            text: async () => body,
        };
    });
});

beforeEach(() => {
    jwksFor = () => [key.jwk];
    fetchCalls = [];
});

afterAll(() => {
    jest.restoreAllMocks();
});

function nowSec() {
    return Math.floor(Date.now() / 1000);
}

describe('Cloudflare Access JWT verification', () => {
    test('accepts a valid token and returns its email', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1', typ: 'JWT' }, {
            aud: AUD, iss: ISSUER, exp: nowSec() + 600, iat: nowSec(), email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res).toEqual({ ok: true, email: 'owner@example.com' });
    });

    test('rejects a signed token that has no exp claim (fail closed)', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, iat: nowSec(), email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('rejects a token issued by a different Access team (iss mismatch)', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: 'https://evil.cloudflareaccess.com', iat: nowSec(), exp: nowSec() + 600, email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('rejects an expired token', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, iat: nowSec() - 600, exp: nowSec() - 60, email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('rejects a token whose header alg is not RS256', async () => {
        const token = await sign({ alg: 'HS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, iat: nowSec(), exp: nowSec() + 600, email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('rejects a token signed by a key that is not in the team JWKS', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k2' }, {
            aud: AUD, iss: ISSUER, iat: nowSec(), exp: nowSec() + 600, email: 'owner@example.com',
        }, otherKey.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('rejects a token whose audience does not match', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: 'someone-elses-app', iss: ISSUER, iat: nowSec(), exp: nowSec() + 600, email: 'owner@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
    });

    test('allowlist still blocks a valid token from another member', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, iat: nowSec(), exp: nowSec() + 600, email: 'other@example.com',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), { ...env(), ACCESS_ALLOWED_EMAILS: 'owner@example.com' });
        expect(res.ok).toBe(false);
        expect(res.status).toBe(403);
    });

    test('rejects a service-token JWT that has no email claim', async () => {
        // Shape from Cloudflare's docs: service tokens carry common_name and an
        // empty sub, never identity_nonce or email.
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, exp: nowSec() + 600, iat: nowSec(),
            type: 'app', common_name: 'e367826f93b8d71185e03fe518aff3b4.access', sub: '',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(403);
        expect(res.error).toMatch(/no email/i);
    });

    test('does not fall back to identity_nonce or sub as the owner id', async () => {
        const token = await sign({ alg: 'RS256', kid: 'k1' }, {
            aud: AUD, iss: ISSUER, exp: nowSec() + 600, iat: nowSec(),
            identity_nonce: '6ei69kawdKzMIAPF', sub: '7335d417-61da-459d-899c-0a01c76a2f94',
        }, key.privateKey);
        const res = await verifyAccess(requestWith(token), env());
        expect(res.ok).toBe(false);
        expect(res.status).toBe(403);
    });
});

describe('Access JWT strictness and JWKS handling', () => {
    function teamEnv(team) {
        return { ...env(), ACCESS_TEAM_DOMAIN: team };
    }

    function claims(team, extra = {}) {
        const t = nowSec();
        return { aud: AUD, iss: 'https://' + team, iat: t, exp: t + 600, email: 'owner@example.com', ...extra };
    }

    // Run fn with Date.now() pinned (lets the JWKS refresh cooldown elapse).
    async function atTime(ms, fn) {
        const spy = jest.spyOn(Date, 'now').mockReturnValue(ms);
        try {
            return await fn();
        } finally {
            spy.mockRestore();
        }
    }

    test('rejects a token whose header has no kid without fetching keys', async () => {
        const team = 'nokid.cloudflareaccess.com';
        const token = await sign({ alg: 'RS256' }, claims(team), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.ok).toBe(false);
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/key id/i);
        expect(res.error).toBe('invalid Access token');
        expect(fetchCalls).toEqual([]);
    });

    test('rejects a non-string kid', async () => {
        const team = 'badkid.cloudflareaccess.com';
        for (const kid of [123, { x: 1 }, ['k1'], true]) {
            const token = await sign({ alg: 'RS256', kid }, claims(team), key.privateKey);
            const res = await verifyAccess(requestWith(token), teamEnv(team));
            expect(res.status).toBe(401);
            expect(res.detail).toMatch(/key id/i);
            expect(res.error).toBe('invalid Access token');
        }
    });

    test('a token with no kid never matches a JWKS entry that also has no kid', async () => {
        const team = 'kidless.cloudflareaccess.com';
        const { kid: _drop, ...kidlessJwk } = key.jwk;
        jwksFor = () => [kidlessJwk];
        const token = await sign({ alg: 'RS256' }, claims(team), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/key id/i);
        expect(res.error).toBe('invalid Access token');
    });

    test('rejects a token with no iat claim', async () => {
        const team = 'noiat.cloudflareaccess.com';
        const payload = claims(team);
        delete payload.iat;
        const token = await sign({ alg: 'RS256', kid: 'k1' }, payload, key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/issued-at/i);
        expect(res.error).toBe('invalid Access token');
    });

    test('rejects a token issued in the future beyond clock skew', async () => {
        const team = 'future.cloudflareaccess.com';
        const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team, { iat: nowSec() + 300 }), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/future/i);
        expect(res.error).toBe('invalid Access token');
    });

    test('tolerates a small clock skew on iat', async () => {
        const team = 'skew.cloudflareaccess.com';
        const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team, { iat: nowSec() + 30 }), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res).toEqual({ ok: true, email: 'owner@example.com' });
    });

    test('rejects a token valid for longer than an Access session can last', async () => {
        const team = 'longlived.cloudflareaccess.com';
        const t = nowSec();
        const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team, { iat: t, exp: t + 40 * 24 * 3600 }), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/lifetime/i);
        expect(res.error).toBe('invalid Access token');
    });

    test('rejects a token whose expiry is not after its issue time', async () => {
        const team = 'badlifetime.cloudflareaccess.com';
        const t = nowSec();
        const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team, { iat: t, exp: t }), key.privateKey);
        const res = await verifyAccess(requestWith(token), teamEnv(team));
        expect(res.status).toBe(401);
        expect(res.detail).toMatch(/precedes/i);
        expect(res.error).toBe('invalid Access token');
    });

    test('refreshes the JWKS on an unknown kid so a key rotation is picked up', async () => {
        const team = 'rotation.cloudflareaccess.com';
        jwksFor = () => [key.jwk];
        const first = await sign({ alg: 'RS256', kid: 'k1' }, claims(team), key.privateKey);
        const started = Date.now();
        expect(await verifyAccess(requestWith(first), teamEnv(team))).toEqual({ ok: true, email: 'owner@example.com' });
        expect(fetchCalls).toEqual([`https://${team}/cdn-cgi/access/certs`]);

        const rotated = await newKey('k9');
        jwksFor = () => [key.jwk, rotated.jwk];
        const second = await sign({ alg: 'RS256', kid: 'k9' }, claims(team), rotated.privateKey);
        const afterRotation = await atTime(started + 60 * 1000, () =>
            verifyAccess(requestWith(second), teamEnv(team))
        );
        expect(afterRotation).toEqual({ ok: true, email: 'owner@example.com' });
        expect(fetchCalls).toHaveLength(2);
    });

    test('does not refetch the JWKS repeatedly within the refresh cooldown', async () => {
        const team = 'cooldown.cloudflareaccess.com';
        const started = Date.now();
        const bad1 = await sign({ alg: 'RS256', kid: 'nope-1' }, claims(team), key.privateKey);
        const r1 = await verifyAccess(requestWith(bad1), teamEnv(team));
        expect(r1.status).toBe(401);
        expect(fetchCalls).toHaveLength(1);

        const bad2 = await sign({ alg: 'RS256', kid: 'nope-2' }, claims(team), key.privateKey);
        const r2 = await verifyAccess(requestWith(bad2), teamEnv(team));
        expect(r2.status).toBe(401);
        expect(fetchCalls).toHaveLength(1);

        const bad3 = await sign({ alg: 'RS256', kid: 'nope-3' }, claims(team), key.privateKey);
        const r3 = await atTime(started + 60 * 1000, () => verifyAccess(requestWith(bad3), teamEnv(team)));
        expect(r3.status).toBe(401);
        expect(fetchCalls).toHaveLength(2);
    });

    test('JWKS cache is keyed by team domain, not shared across domains', async () => {
        const teamA = 'a.cloudflareaccess.com';
        const teamB = 'b.cloudflareaccess.com';
        const keyB = await newKey('k1'); // same kid as key, different key material
        jwksFor = (url) => (url.includes(teamA) ? [key.jwk] : [keyB.jwk]);

        const tokenA = await sign({ alg: 'RS256', kid: 'k1' }, claims(teamA), key.privateKey);
        expect(await verifyAccess(requestWith(tokenA), teamEnv(teamA))).toEqual({ ok: true, email: 'owner@example.com' });

        const tokenB = await sign({ alg: 'RS256', kid: 'k1' }, claims(teamB), keyB.privateKey);
        const resB = await verifyAccess(requestWith(tokenB), teamEnv(teamB));
        expect(resB).toEqual({ ok: true, email: 'owner@example.com' });
        expect(fetchCalls).toContain(`https://${teamB}/cdn-cgi/access/certs`);
    });

    test('times out a stalled JWKS fetch instead of hanging the auth request', async () => {
        const team = 'stalled.cloudflareaccess.com';
        let seenSignal;
        const saved = global.fetch.getMockImplementation();
        global.fetch.mockImplementation((url, init) => {
            fetchCalls.push(String(url));
            seenSignal = init && init.signal;
            return new Promise((_, reject) => {
                seenSignal.addEventListener('abort', () => reject(new Error('fetch aborted')));
            });
        });
        jest.useFakeTimers();
        try {
            const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team), key.privateKey);
            const pending = verifyAccess(requestWith(token), teamEnv(team));
            await jest.advanceTimersByTimeAsync(6000);
            const res = await pending;
            expect(res.status).toBe(401);
            expect(res.detail).toMatch(/timed out/i);
            expect(res.error).toBe('invalid Access token');
            expect(seenSignal).toBeInstanceOf(AbortSignal);
            expect(seenSignal.aborted).toBe(true);
        } finally {
            jest.useRealTimers();
            global.fetch.mockImplementation(saved);
        }
    });

    test('rejects a JWKS response whose declared length is oversized', async () => {
        const team = 'huge-declared.cloudflareaccess.com';
        const saved = global.fetch.getMockImplementation();
        global.fetch.mockImplementation(async (url) => {
            fetchCalls.push(String(url));
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': String(50 * 1024 * 1024) }),
                text: async () => {
                    throw new Error('body should not be read');
                },
            };
        });
        try {
            const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team), key.privateKey);
            const res = await verifyAccess(requestWith(token), teamEnv(team));
            expect(res.status).toBe(401);
            expect(res.error).toBe('invalid Access token');
            expect(res.detail).toMatch(/too large/i);
        } finally {
            global.fetch.mockImplementation(saved);
        }
    });

    test('rejects an oversized JWKS body when no length is declared', async () => {
        const team = 'huge-body.cloudflareaccess.com';
        const saved = global.fetch.getMockImplementation();
        global.fetch.mockImplementation(async (url) => {
            fetchCalls.push(String(url));
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                text: async () => 'x'.repeat(200 * 1024),
            };
        });
        try {
            const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team), key.privateKey);
            const res = await verifyAccess(requestWith(token), teamEnv(team));
            expect(res.status).toBe(401);
            expect(res.error).toBe('invalid Access token');
            expect(res.detail).toMatch(/too large/i);
        } finally {
            global.fetch.mockImplementation(saved);
        }
    });

    test('rejects a JWKS response without a keys array instead of caching it', async () => {
        const team = 'bad-shape.cloudflareaccess.com';
        const saved = global.fetch.getMockImplementation();
        global.fetch.mockImplementation(async (url) => {
            fetchCalls.push(String(url));
            const body = JSON.stringify({ nope: true });
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': String(Buffer.byteLength(body)) }),
                text: async () => body,
            };
        });
        try {
            const token = await sign({ alg: 'RS256', kid: 'k1' }, claims(team), key.privateKey);
            const first = await verifyAccess(requestWith(token), teamEnv(team));
            expect(first.status).toBe(401);
            expect(first.error).toBe('invalid Access token');
            expect(first.detail).toMatch(/keys array/i);
            // A malformed response must not be cached: the next attempt refetches.
            const second = await verifyAccess(requestWith(token), teamEnv(team));
            expect(second.status).toBe(401);
            expect(fetchCalls.filter((u) => u.includes(team))).toHaveLength(2);
        } finally {
            global.fetch.mockImplementation(saved);
        }
    });
});


describe('Access JWT size bound', () => {
  test('rejects an oversized token before any crypto work', async () => {
    const huge = 'a'.repeat(9000);
    const res = await verifyAccess(requestWith(huge), env());
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(res.error).toBe('invalid Access token');
    expect(res.detail).toMatch(/too large/i);
  });
});
