'use strict';

// TIL report-metadata chips used to escape only double quotes before writing the
// label into a text node (`<span title="...">${label}</span>`). Labels come from
// the imported .TIL file, so `<img src=x onerror=...>` in a field caption was
// parsed as markup in the app origin. The function below is extracted from
// graph_viewer.html and run against a DOM shim to check that label and value
// are HTML-escaped in both text and attribute positions.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', '..', 'graph_viewer.html'), 'utf8');

function extractFunction(source, name) {
    const start = source.indexOf('function ' + name + '(');
    if (start < 0) throw new Error('function not found: ' + name);
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error('unterminated function: ' + name);
}

function makeEl() {
    const el = {
        style: {},
        className: '',
        children: [],
        innerHTML: '',
        appendChild(child) { this.children.push(child); return child; },
        querySelector() { return null; },
    };
    return el;
}

test('TIL metadata chips escape markup in labels and values', () => {
    const section = makeEl();
    const container = makeEl();
    const shim = {
        document: {
            getElementById(id) {
                if (id === 'til-modal-meta-section') return section;
                if (id === 'til-modal-meta') return container;
                return null;
            },
            createElement() { return makeEl(); },
        },
        tilMetaCandidates: [{
            label: '<img src=x onerror=alert(1)>',
            value: '"><script>alert(2)</script>',
            targetKey: null,
        }],
        META_FIELD_DEFS: {},
        escHtml(s) {
            return String(s == null ? '' : s)
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        },
    };
    vm.runInNewContext(extractFunction(html, 'renderTILMetaSection'), shim);
    shim.renderTILMetaSection();

    expect(container.children).toHaveLength(1);
    const markup = container.children[0].innerHTML;
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('<script');
    expect(markup).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(markup).toContain('&quot;&gt;&lt;script&gt;');
});
