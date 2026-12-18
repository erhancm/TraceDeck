'use strict';

// The /v/:token page injects a small loader script that fetches the shared snapshot and
// hands it to the viewer. Its error path used to write `e.message` into
// `document.body.innerHTML`. A JSON.parse failure in V8 quotes the text it choked on, and
// that text comes straight from the shared snapshot, so a crafted link could inject markup
// (e.g. `<img onerror=...>`) into the app origin — where CSP allows inline handlers.
//
// The test runs the real injected script in a tiny DOM shim: any innerHTML assignment
// throws, so regression to string-built markup fails loudly, and textContent is checked to
// carry the markup-looking message verbatim.

const vm = require('node:vm');

let buildShareLoaderScript;
let injectShareLoader;

beforeAll(async () => {
    ({ buildShareLoaderScript, injectShareLoader } = await import('../../server/src/lib/share-loader.js'));
});

const HOSTILE = 'Unexpected token \'<\', "<img src=x onerror=alert(1)>" is not valid JSON';

function makeDocument() {
    const makeEl = (tag) => {
        const el = {
            tag,
            children: [],
            attrs: {},
            style: {},
            textContent: '',
            appendChild(child) { this.children.push(child); return child; },
            setAttribute(name, value) { this.attrs[name] = String(value); },
        };
        Object.defineProperty(el, 'innerHTML', {
            get() { return ''; },
            set() { throw new Error('loader assigned innerHTML'); },
        });
        return el;
    };
    const body = makeEl('body');
    return { body, createElement: makeEl };
}

function runLoader(scriptSource, { message, snapshot = { project: { graphs: {} } }, validate = (s) => s } = {}) {
    const script = scriptSource.replace(/^[\s\S]*?<script>/, '').replace(/<\/script>[\s\S]*$/, '');
    const document = makeDocument();
    const calls = { validate: [], load: [], globals: [] };
    const sandbox = {
        document,
        fetch: async () => ({
            status: 200,
            ok: true,
            headers: { get: () => '0' },
            arrayBuffer: async () => new ArrayBuffer(0),
        }),
        encodeURIComponent,
        console,
    };
    sandbox.window = {
        LabViewer: {
            enterViewOnlyMode() {},
            decodeSnapshotBlob: async () => {
                if (message !== undefined) throw new Error(message);
                return snapshot;
            },
            validateViewSnapshot(s) { calls.validate.push(s); return validate(s); },
            loadSnapshot(s) { calls.load.push(s); },
        },
    };
    vm.runInNewContext(script, sandbox);
    // The fetch chain settles over several microtask turns.
    return new Promise((resolve) => setTimeout(() => {
        document.body.calls = calls;
        document.body.window = sandbox.window;
        resolve(document.body);
    }, 10));
}

function flatten(el, out = []) {
    out.push(el);
    for (const c of el.children || []) flatten(c, out);
    return out;
}

test('parse-error text is rendered as text, never as markup', async () => {
    const body = await runLoader(buildShareLoaderScript('tok_abcdefghijklmnopqrstuvwx'), { message: HOSTILE });
    const nodes = flatten(body);
    expect(nodes.some((n) => n.tag === 'img')).toBe(false);
    const paragraph = nodes.find((n) => n.tag === 'p');
    expect(paragraph.textContent).toBe(HOSTILE);
    expect(nodes.find((n) => n.tag === 'h2').textContent).toBe('Link unavailable');
});

test('a missing message falls back to the generic text', async () => {
    const body = await runLoader(buildShareLoaderScript('tok_abcdefghijklmnopqrstuvwx'), { message: '' });
    const paragraph = flatten(body).find((n) => n.tag === 'p');
    expect(paragraph.textContent).toBe('Unknown error.');
});

test('the loader script never builds markup strings', () => {
    const script = buildShareLoaderScript('tok_abcdefghijklmnopqrstuvwx').replace(/\/\/[^\n]*/g, '');
    expect(script).not.toMatch(/innerHTML/);
    expect(script).not.toMatch(/insertAdjacentHTML|document\.write/);
});

test('injectShareLoader lands before the last closing body tag', () => {
    const html = '<html><body><template><body></body></template></body></html>';
    const out = injectShareLoader(html, 'tok_abcdefghijklmnopqrstuvwx');
    const injectedAt = out.indexOf('Read-only share loader');
    expect(injectedAt).toBeGreaterThan(out.indexOf('</template>'));
    expect(out.lastIndexOf('</body>')).toBeGreaterThan(injectedAt);
    expect(out.endsWith('</body></html>')).toBe(true);
});

test('a hostile token cannot break out of the injected string literal', () => {
    const token = '"></script><script>alert(1)</script>';
    const script = buildShareLoaderScript(token);
    const literal = script.split('var token = ')[1].split(';')[0];
    // The raw breakout sequence must not appear unescaped inside the script ...
    expect(literal).not.toContain('</script>');
    // ... while the decoded value still round-trips to the exact token.
    expect(JSON.parse(literal)).toBe(token);
});

test('a shared snapshot is validated before it is exposed or loaded', async () => {
    const snapshot = { version: 2, project: { name: 'Shared', graphs: {} } };
    const body = await runLoader(buildShareLoaderScript('tok_abcdefghijklmnopqrstuvwx'), { snapshot });
    expect(body.calls.validate).toEqual([snapshot]);
    expect(body.calls.load.length).toBe(1);
    expect(body.window.__SNAPSHOT__).toBe(snapshot);
});

test('a malformed shared snapshot shows the validation error and is not loaded', async () => {
    const snapshot = { version: 2, project: { name: 'Bad', graphs: { default: { traces: 'oops' } } } };
    const rejection = new Error('View "Main View" has malformed trace data (traces is not a list).');
    const body = await runLoader(buildShareLoaderScript('tok_abcdefghijklmnopqrstuvwx'), {
        snapshot,
        validate() { throw rejection; },
    });
    const nodes = flatten(body);
    expect(nodes.find((n) => n.tag === 'h2').textContent).toBe('Link unavailable');
    expect(nodes.find((n) => n.tag === 'p').textContent).toBe(rejection.message);
    expect(body.calls.load.length).toBe(0);
    expect(body.window.__SNAPSHOT__).toBe(undefined);
});

test('index.js has no inline HTML string for the share ERROR path', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    for (const rel of ['server/src/index.js', 'server/src/router.js']) {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
        expect(src).not.toMatch(/innerHTML/);
    }
});
