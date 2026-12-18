'use strict';

// Shared assertions for the API rejection matrices (items 144-146).
//
// Every rejection must carry the shared security-header set, a bounded JSON body with no
// internal detail, and the shared 429 contract. HEAD must mirror GET status and headers.

const INTERNAL_DETAIL = /ACCESS_TEAM_DOMAIN|ACCESS_AUD|JWKS|TypeError|ReferenceError| at |stack|SQLITE|D1_ERROR|D1_|R2_|bucket|env\.|colleague|no such table|syntax error|SELECT .+ FROM|INSERT INTO|UPDATE .+ SET|DELETE FROM/i;

function expectSharedHeaders(res) {
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
    expect(res.headers.get('x-download-options')).toBe('noopen');
    expect(res.headers.get('x-permitted-cross-domain-policies')).toBe('none');
}

function expectJsonError(res, status, expected = {}) {
    expect(res.status).toBe(status);
    expectSharedHeaders(res);
    expect(res.headers.get('content-type')).toBe('application/json');
    return res.json().then((body) => {
        expect(typeof body.error).toBe('string');
        expect(body.error).not.toMatch(INTERNAL_DETAIL);
        expect(JSON.stringify(body)).not.toMatch(INTERNAL_DETAIL);
        expect(body).toMatchObject(expected);
        if (status === 429) {
            expect(body.error).toBe('rate limited');
            expect(Number.isInteger(body.retryAfter) && body.retryAfter > 0).toBe(true);
            expect(res.headers.get('retry-after')).toBe(String(body.retryAfter));
        }
        return body;
    });
}

function expectHeadMatchesGet(getRes, headRes) {
    expect(headRes.status).toBe(getRes.status);
    for (const key of [
        'content-type', 'cache-control', 'content-security-policy',
        'x-frame-options', 'x-content-type-options', 'referrer-policy',
        'x-robots-tag', 'retry-after', 'cross-origin-opener-policy',
        'cross-origin-resource-policy', 'permissions-policy',
        'x-download-options', 'x-permitted-cross-domain-policies',
        'strict-transport-security',
    ]) {
        expect(headRes.headers.get(key)).toBe(getRes.headers.get(key));
    }
}

module.exports = { INTERNAL_DETAIL, expectSharedHeaders, expectJsonError, expectHeadMatchesGet };
