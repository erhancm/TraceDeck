'use strict';

// A malformed percent-encoded id (e.g. /api/projects/%ZZ, /v/%E0%A4%A) used to reach
// decodeURIComponent in the Worker router, throw URIError, and land in the catch-all:
// 500 "internal error" plus a logged stack for what is just a bad id. Those routes now go
// through safeDecodePath() and answer the same 404 as an unknown id.
//
// server/src/router.js cannot be imported here (index.js pulls graph_viewer.html in as a text
// module), so the router half is guarded by source, following worker-response-headers.test.js.

const fs = require('fs');
const path = require('path');

let safeDecodePath;

beforeAll(async () => {
    ({ safeDecodePath } = await import('../../server/src/lib/url.js'));
});

describe('safeDecodePath', () => {
    test('decodes a valid percent-encoded id', () => {
        expect(safeDecodePath('A'.repeat(43) + '%41')).toBe('A'.repeat(44));
        expect(safeDecodePath('caf%C3%A9')).toBe('café');
        expect(safeDecodePath('plain')).toBe('plain');
    });

    test.each([
        ['%ZZ', 'non-hex escape'],
        ['%E0%A4%A', 'truncated UTF-8 sequence'],
        ['%', 'lone percent'],
        ['abc%2', 'percent with one digit'],
        ['%ED%A0%80', 'UTF-8 surrogate'],
    ])('returns null for %s (%s)', (input) => {
        expect(safeDecodePath(input)).toBeNull();
    });

    test('returns null for non-string input', () => {
        expect(safeDecodePath(null)).toBeNull();
        expect(safeDecodePath(undefined)).toBeNull();
        expect(safeDecodePath(42)).toBeNull();
    });

    test('returns null for an oversized path segment', () => {
        expect(safeDecodePath('A'.repeat(257))).toBeNull();
        expect(safeDecodePath('A'.repeat(200) + '%41'.repeat(30))).toBeNull();
    });
});

describe('Worker router no longer decodes raw path segments', () => {
    const router = fs.readFileSync(path.resolve(__dirname, '../../server/src/router.js'), 'utf8');

    test('router.js has no bare decodeURIComponent call', () => {
        expect(router).not.toMatch(/decodeURIComponent\s*\(/);
    });

    test('each path-id route decodes through safeDecodePath and 404s on null', () => {
        const sites = [
            ['/v/', 'token'],
            ['/api/snapshots/', 'token'],
            ['/api/projects/', 'projectId'],
        ];
        for (const [prefix, name] of sites) {
            const at = router.indexOf(`pathname.slice("${prefix}".length)`);
            expect(at).toBeGreaterThan(-1);
            // The decode and its null-check must sit next to each other, before any handler call.
            const window = router.slice(at - 40, at + 400);
            expect(window).toContain(`safeDecodePath(pathname.slice("${prefix}".length))`);
            expect(window).toMatch(new RegExp(`${name} === null[^\\n]*404`));
        }
    });
});
