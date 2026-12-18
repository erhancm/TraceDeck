'use strict';

// CSP `script-src` no longer carries 'unsafe-inline'.
//
// Before, every response shipped `script-src 'self' 'unsafe-inline'`, so a script injected
// into the viewer HTML (e.g. through an escaping mistake) would run with the app's full
// origin. Now HTML responses get a fresh 128-bit nonce per response, the viewer's inline
// <script> tags (and the share loader injected on /v/:token) are tagged with it, and the
// policy allows only 'self' + that nonce. Inline event-handler attributes cannot carry a
// nonce, so they were removed from graph_viewer.html in the same change; this test keeps
// them out.

const fs = require('node:fs');
const path = require('node:path');

let http;

beforeAll(async () => {
    http = await import('../../server/src/lib/http.js');
});

const ROOT = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(ROOT, 'graph_viewer.html'), 'utf8');

test('default CSP allows only self scripts: no unsafe-inline, no unsafe-eval', () => {
    const csp = http.CSP;
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-eval/);
    // Styles: <style> blocks need the response nonce, and inline style attributes are
    // refused outright — the viewer sets dynamic styles through CSSOM properties.
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toMatch(/style-src[^;]*unsafe-inline/);
    expect(csp).toContain("style-src-elem 'self'");
    expect(csp).not.toMatch(/style-src-elem[^;]*unsafe-inline/);
    expect(csp).toContain("style-src-attr 'none'");
    expect(http.buildCsp()).toBe(csp);
});

test('document CSP adds the per-response nonce to script-src', () => {
    const nonce = http.generateNonce();
    const csp = http.buildCsp(nonce);
    expect(csp).toContain(`script-src 'self' 'nonce-${nonce}'`);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain(`style-src-elem 'self' 'nonce-${nonce}'`);
    expect(csp).toContain(`style-src 'self' 'nonce-${nonce}'`);
    expect(csp).not.toMatch(/style-src-elem[^;]*unsafe-inline/);
    expect(csp).toContain("style-src-attr 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
});

test('generateNonce returns 24-char base64 (128 random bits) and differs per call', () => {
    const a = http.generateNonce();
    const b = http.generateNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(b).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(a).not.toBe(b);
});

test('a nonce with quote/space characters is rejected, not echoed into HTML or a header', () => {
    expect(() => http.buildCsp('n" onload="x')).toThrow(TypeError);
    expect(() => http.applyCspNonce('<script>\n', 'bad nonce')).toThrow(TypeError);
    expect(() => http.applyCspNonce('<script>\n', '')).toThrow(TypeError);
});

test('applyCspNonce tags exactly the viewer inline script tags and leaves string literals alone', () => {
    const nonce = http.generateNonce();
    const out = http.applyCspNonce(html, nonce);
    const standalone = html.match(/^[ \t]*<script>[ \t]*$/gm) || [];
    expect(standalone.length).toBe(5);
    expect(out.split(`<script nonce="${nonce}">`).length - 1).toBe(standalone.length);
    expect(out).not.toMatch(/^[ \t]*<script>[ \t]*$/m);
    // Vendor <script src> tags are allowed by 'self' and must not be rewritten: the HTML
    // export matches them exactly to inline the libraries.
    expect(out.match(/<script src="\/vendor\/[^"]+">/g)).toEqual(html.match(/<script src="\/vendor\/[^"]+">/g));
    // The bundle builds "<script>" tags at runtime (report popup / HTML export); those
    // string literals must not pick up a nonce from the regex.
    // The bundle may spell the string literal with single, double or template quotes.
    const literalScript = (s) => (s.match(/["'`]<script>["'`]/g) || []).length;
    expect(literalScript(out)).toBe(literalScript(html));
    expect(literalScript(html)).toBeGreaterThan(0);
});

test('applyCspNonce tags the static <style> blocks and leaves bundled style strings alone', () => {
    const nonce = http.generateNonce();
    const out = http.applyCspNonce(html, nonce);
    const standalone = html.match(/^[ \t]*<style(\s+id="[A-Za-z0-9_-]+")?>[ \t]*$/gm) || [];
    expect(standalone.length).toBe(2);
    expect(out.match(new RegExp(`<style(?: id="[A-Za-z0-9_-]+")? nonce="${nonce.replace(/[+/=]/g, '\\$&')}">`, 'g')) || []).toHaveLength(2);
    // The bundle builds a <style> tag from a JS string literal for the report popup; the
    // line-anchored regex must not rewrite it.
    const standaloneLine = /^[ \t]*<style(\s+id="[A-Za-z0-9_-]+")?>[ \t]*$/;
    const literalStyle = (s) => s.split('\n')
        .filter((line) => !standaloneLine.test(line))
        .join('\n')
        .match(/<style>/g) || [];
    expect(literalStyle(out).length).toBe(literalStyle(html).length);
    expect(literalStyle(html).length).toBeGreaterThan(0);
});

test('the share loader is injected as a standalone inline script and gets the nonce too', async () => {
    const { injectShareLoader } = await import('../../server/src/lib/share-loader.js');
    const nonce = http.generateNonce();
    const out = http.applyCspNonce(injectShareLoader(html, 'tok_abcdefghijklmnopqrstuvwx'), nonce);
    // 5 viewer scripts + the injected loader
    expect(out.split(`<script nonce="${nonce}">`).length - 1).toBe(6);
});

test('graph_viewer.html has no inline event-handler attributes or javascript: URLs', () => {
    expect(html).not.toMatch(/\son(?:click|mouseover|mouseout|change|input|keydown|keyup|mousedown|mouseup|submit|focus|blur|load|error|dblclick|contextmenu)\s*=/);
    expect(html).not.toMatch(/javascript:/i);
});

test('the viewer carries no inline style attributes in markup or JS templates', () => {
    // CSP style-src-attr is 'none': static shell styles (item 111) and runtime template
    // styles (item 112) are CSS classes or CSSOM properties, so any style attribute here
    // would be silently dropped by the browser.
    expect(html).not.toMatch(/\sstyle=["']/);
});

test('both HTML routes issue a nonce policy and tag the served HTML', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server/src/router.js'), 'utf8');
    const htmlRoutes = fs.readFileSync(path.join(ROOT, 'server/src/html-routes.js'), 'utf8');
    // The router hands the same versioned shell to both HTML handlers.
    expect(src).toContain('serveEditor(assets.viewerHtml, method)');
    expect(src).toContain('serveViewer(assets.viewerHtml, token, method)');
    expect(htmlRoutes).toMatch(/serveEditor[\s\S]*?generateNonce\(\)[\s\S]*?applyCspNonce\(/);
    expect(htmlRoutes).toMatch(/serveViewer[\s\S]*?generateNonce\(\)[\s\S]*?applyCspNonce\(/);
    expect(htmlRoutes.match(/"Content-Security-Policy": buildCsp\(nonce\)/g) || []).toHaveLength(1);
});
