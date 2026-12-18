'use strict';

// Structural guard for the owner predicate in the v2 API modules
// (server/src/v2.js router + server/src/v2/*.js handlers).
//
// Every folder/project SQL statement in the v2 API is supposed to filter on the caller's
// `owner` in SQL (not after fetching), because a filter added to one branch of a handler
// does not protect its siblings: listProjects alone has three different list queries, and
// deleteFolder touches folders at two levels. Behavioural tests cover the statements that
// exist today; this guard fails when a new or edited statement drops `owner`, which is
// exactly the regression a reviewer would otherwise have to notice by eye.
//
// The only statements allowed to omit `owner = ?` are by-id lookups whose result is then
// compared against the caller's email in JavaScript. They are listed explicitly below and
// the list is checked for staleness, so an exception cannot outlive the code it covered.
const fs = require('node:fs');
const path = require('node:path');

// The router only dispatches; the statements live in the v2/ handler modules.
// Scan the router and every module together so a statement cannot dodge the guard
// by moving to another file.
const V2_DIR = path.join(__dirname, '..', '..', 'server', 'src', 'v2');
const v2 = [
    path.join(__dirname, '..', '..', 'server', 'src', 'v2.js'),
    ...fs.readdirSync(V2_DIR).sort().map(f => path.join(V2_DIR, f)),
].map(f => fs.readFileSync(f, 'utf8')).join('\n');

// By-id probes followed by `existing.owner !== auth.email` / `meta.owner !== auth.email`.
const OWNER_PROBES = [
    'SELECT owner FROM projects WHERE id = ?',
    'SELECT id, owner FROM projects WHERE id = ?',
    'SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?',
];

/**
 * Every SQL string literal in the file, whitespace-normalised. Scanned character by
 * character so an apostrophe in a comment ("caller's") cannot shift quote pairing.
 */
function stringLiterals(source) {
    const out = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i);
            i = nl === -1 ? source.length : nl;
            continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end === -1 ? source.length : end + 2;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            let j = i + 1;
            let buf = '';
            while (j < source.length) {
                if (source[j] === '\\') { buf += source[j + 1] ?? ''; j += 2; continue; }
                if (source[j] === ch) break;
                buf += source[j];
                j++;
            }
            out.push(buf.replace(/\s+/g, ' ').trim());
            i = j + 1;
            continue;
        }
        i++;
    }
    return out;
}

function sqlLiterals(source) {
    return stringLiterals(source).filter(text =>
        /\b(SELECT|UPDATE|DELETE FROM|INSERT INTO)\b/.test(text) && /\b(projects|folders)\b/.test(text)
    );
}

function identifiesRows(text) {
    return /\b(projects|folders)\b/.test(text);
}

describe('v2 SQL statements are owner-scoped in the query, not after it', () => {
    const statements = sqlLiterals(v2);

    test('the guard actually finds the statements it is meant to check', () => {
        // If the literal scanner broke, the checks below would pass over an empty list.
        expect(statements.length).toBeGreaterThanOrEqual(19);
        expect(statements.some(s => s.includes('FROM projects WHERE folder_id IS NULL'))).toBe(true);
        expect(statements.some(s => s.includes('FROM folders WHERE owner = ?'))).toBe(true);
    });

    test('every SELECT on projects or folders filters by owner = ? (or is a listed by-id probe)', () => {
        const offenders = statements
            .filter(s => /^SELECT\b|^WITH\b/.test(s) && identifiesRows(s))
            .filter(s => !s.includes('owner = ?') && !OWNER_PROBES.includes(s));
        expect(offenders).toEqual([]);
    });

    test('every UPDATE, DELETE and INSERT on projects or folders carries the owner', () => {
        const offenders = statements
            .filter(s => /^(UPDATE|DELETE FROM|INSERT INTO)\b/.test(s))
            .filter(s => !s.includes('owner'));
        expect(offenders).toEqual([]);
    });

    test('INSERT statements write the owner column explicitly', () => {
        const inserts = statements.filter(s => /^INSERT INTO\b/.test(s));
        expect(inserts.length).toBeGreaterThanOrEqual(2);
        for (const insert of inserts) {
            expect(insert).toMatch(/\(\s*[^)]*\bowner\b[^)]*\)/);
        }
    });

    test('the by-id probe allowlist has no stale entries', () => {
        // Every listed probe must still exist verbatim; otherwise the exception should be
        // deleted so it cannot silently permit a future query that matches it.
        const stale = OWNER_PROBES.filter(p => !statements.includes(p));
        expect(stale).toEqual([]);
    });

    test('listFolders filters the folder query by owner rather than trimming in JavaScript', () => {
        const start = v2.indexOf('async function listFolders');
        const body = v2.slice(start, v2.indexOf('\n}\n', start));
        expect(body).toMatch(/FROM folders WHERE owner = \?/);
    });
});
