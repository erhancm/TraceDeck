'use strict';

// Structural guard for graph_viewer.html's main script.
//
// Top-level functions in the main <script> are declared at four-space indentation.
// Two declarations with the same name in one scope do not both run: the later
// definition silently wins for every call, so a thin LDV.* delegator can be
// shadowed by a stale inline copy (this happened to escHtml). Catch duplicates
// here instead of letting escaping behaviour drift from the tested module.
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'graph_viewer.html'), 'utf8');
const lines = html.split('\n');

function topLevelFunctionDecls() {
    const byName = new Map();
    lines.forEach((line, index) => {
        const match = /^    (?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(line);
        if (!match) return;
        if (!byName.has(match[1])) byName.set(match[1], []);
        byName.get(match[1]).push(index + 1);
    });
    return byName;
}

test('main script declares no top-level function twice', () => {
    const duplicates = [...topLevelFunctionDecls()]
        .filter(([, at]) => at.length > 1)
        .map(([name, at]) => `${name} at lines ${at.join(', ')}`);
    expect(duplicates).toEqual([]);
});

test('escHtml is the single LDV delegator', () => {
    const decls = lines.filter(line => /^    function escHtml\s*\(/.test(line));
    expect(decls).toHaveLength(1);
    expect(decls[0]).toContain('LDV.escHtml');
});
