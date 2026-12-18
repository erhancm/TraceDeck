'use strict';

// v2 JSON-body validation (server/src/v2.js).
//
// `request.json()` accepts any JSON value, including `null`. The four v2 handlers that
// read `body.name` / `body.folder_id` used to dereference that value unconditionally:
// a client sending `null` (or a string/number/array) produced a TypeError in the Worker,
// logged a stack and returned 500 instead of a plain 400. These tests drive the real
// router and require a clean 400 for every non-object JSON body.

let handleV2;
let MAX_JSON_BODY_BYTES;

beforeAll(async () => {
    ({ handleV2 } = await import('../../server/src/v2.js'));
    ({ MAX_JSON_BODY_BYTES } = await import('../../server/src/lib/json-body.js'));
});

const env = { DEV_AUTH_MODE: 'shim', DEV_AUTH_SHIM_ALLOW_REMOTE: '1' };

function req(method, path, rawBody, user = 'alice@example.com', extraHeaders = {}) {
    const headers = new Headers({
        'x-dev-user': user,
        'content-type': 'application/json',
        ...extraHeaders,
    });
    return new Request('https://example.test' + path, { method, headers, body: rawBody });
}

const ROUTES = [
    ['POST', '/api/v2/folders'],
    ['PATCH', '/api/v2/folders/fakeid123456789012'],
    ['PATCH', '/api/v2/projects/fakeid123456789012/move'],
    ['PATCH', '/api/v2/projects/fakeid123456789012/rename'],
];

const BAD_BODIES = [
    ['null', 'null'],
    ['array', '[]'],
    ['string', '"text"'],
    ['number', '42'],
    ['boolean', 'true'],
    ['malformed JSON', '{not json'],
];

describe('v2 mutation routes reject non-object JSON bodies with 400', () => {
    for (const [method, path] of ROUTES) {
        for (const [label, raw] of BAD_BODIES) {
            test(`${method} ${path} with ${label}`, async () => {
                const res = await handleV2(req(method, path, raw), env);
                expect(res.status).toBe(400);
                await expect(res.json()).resolves.toEqual({ error: 'invalid JSON' });
            });
        }
    }
});

describe('v2 mutation routes reject oversized JSON bodies with 413', () => {
    for (const [method, path] of ROUTES) {
        test(`${method} ${path} refuses a declared Content-Length over the cap`, async () => {
            const res = await handleV2(
                req(method, path, '{"name":"x"}', 'alice@example.com', {
                    'content-length': String(MAX_JSON_BODY_BYTES + 1),
                }),
                env,
            );
            expect(res.status).toBe(413);
            await expect(res.json()).resolves.toEqual({
                error: 'request body too large',
                maxBytes: MAX_JSON_BODY_BYTES,
            });
        });

        test(`${method} ${path} refuses an actual chunked body over the cap`, async () => {
            const res = await handleV2(req(method, path, 'x'.repeat(MAX_JSON_BODY_BYTES + 1)), env);
            expect(res.status).toBe(413);
            await expect(res.json()).resolves.toEqual({
                error: 'request body too large',
                maxBytes: MAX_JSON_BODY_BYTES,
            });
        });
    }
});
