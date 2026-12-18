'use strict';

// Vendor scripts are self-hosted and were cached for a year as `immutable` under a bare
// `/vendor/<file>.js` URL that never changes. A library upgrade (including a security
// fix) would leave browsers on the old bytes until the cache expired. The viewer shell
// now tags each script URL with a content hash and only a matching `?v=` stays immutable;
// stale or unversioned URLs revalidate via ETag.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(ROOT, 'graph_viewer.html'), 'utf8');
// The Worker's viewer/vendor imports live in bundled-assets.js (shared with the demo Worker).
const indexSrc = fs.readFileSync(path.join(ROOT, 'server/src/bundled-assets.js'), 'utf8');
const routerSrc = fs.readFileSync(path.join(ROOT, 'server/src/router.js'), 'utf8');
const htmlRoutesSrc = fs.readFileSync(path.join(ROOT, 'server/src/html-routes.js'), 'utf8');

let lib;
beforeAll(async () => {
  lib = await import('../../server/src/lib/vendor-assets.js');
});

const VENDORS = [
  'hammer.min.js',
  'chart.umd.min.js',
  'chartjs-plugin-zoom.min.js',
  'chartjs-plugin-annotation.min.js',
  'papaparse.min.js',
];

function realHashes() {
  const out = {};
  for (const name of VENDORS) {
    out[name] = lib.vendorHash(fs.readFileSync(path.join(ROOT, 'vendor', name), 'utf8'));
  }
  return out;
}

describe('vendor content hashes', () => {
  test('same content hashes the same, changed content changes the hash', () => {
    const a = lib.vendorHash('console.log(1);');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(lib.vendorHash('console.log(1);')).toBe(a);
    expect(lib.vendorHash('console.log(2);')).not.toBe(a);
  });

  test('each shipped vendor file has a distinct hash', () => {
    const hashes = realHashes();
    expect(new Set(Object.values(hashes)).size).toBe(VENDORS.length);
  });
});

describe('versioning the viewer shell', () => {
  test('every vendor script tag in graph_viewer.html gets its content hash', () => {
    const hashes = realHashes();
    const versioned = lib.versionVendorHtml(html, hashes);
    for (const name of VENDORS) {
      expect(versioned).toContain(`<script src="/vendor/${name}?v=${hashes[name]}"></script>`);
    }
    // The export inliner matches <script src="/vendor/...">, and its chart-id regex must
    // not be defeated by the query string.
    const tags = Array.from(versioned.matchAll(/<script src="(\/vendor\/[^"]+)"><\/script>/g)).map((m) => m[1]);
    expect(tags).toHaveLength(VENDORS.length);
    for (const src of tags) expect(src).toMatch(/^\/vendor\/[^?]+\?v=[0-9a-f]{16}$/);
    expect(html).toContain("const srcPath = src.split('?')[0];");
    expect(html).toMatch(/chart\(\?:\\\.umd\)\?\(\?:\\\.min\)\?\\\.js\$\/\.test\(srcPath\)/);
  });

  test('versioning is idempotent and leaves unknown vendor names alone', () => {
    const hashes = realHashes();
    const once = lib.versionVendorHtml(html, hashes);
    const twice = lib.versionVendorHtml(once, hashes);
    expect(twice).toBe(once);
    const untouched = `<script src="/vendor/unknown.js"></script>`;
    expect(lib.versionVendorHtml(untouched, hashes)).toBe(untouched);
  });
});

describe('vendor response cache policy', () => {
  const code = 'window.X = 1;';
  let hash;

  beforeAll(() => {
    hash = lib.vendorHash(code);
  });

  test('a request with the current ?v= is immutable and carries an ETag', async () => {
    const res = lib.vendorResponse(code, hash, { version: hash });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('etag')).toBe(`"${hash}"`);
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(await res.text()).toBe(code);
  });

  test('missing or stale ?v= must revalidate instead of pinning old bytes', async () => {
    for (const version of [null, 'deadbeefdeadbeef']) {
      const res = lib.vendorResponse(code, hash, { version });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
      expect(res.headers.get('etag')).toBe(`"${hash}"`);
    }
  });

  test('a matching If-None-Match answers 304 with no body', async () => {
    const res = lib.vendorResponse(code, hash, { version: hash, ifNoneMatch: `"${hash}"` });
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('etag')).toBe(`"${hash}"`);
  });

  test('a different If-None-Match still returns the body', async () => {
    const res = lib.vendorResponse(code, hash, { version: hash, ifNoneMatch: '"other"' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(code);
  });
});

describe('worker wiring', () => {
  test('both editor and share shells serve the versioned HTML', () => {
    expect(indexSrc).toContain('const VERSIONED_VIEWER_HTML = versionVendorHtml(VIEWER_HTML, VENDOR_HASHES);');
    expect(routerSrc).toContain('serveEditor(assets.viewerHtml, method)');
    expect(routerSrc).toContain('serveViewer(assets.viewerHtml, token, method)');
    expect(htmlRoutesSrc).toContain('applyCspNonce(injectShareLoader(html, token), nonce)');
    expect(htmlRoutesSrc).toContain('applyCspNonce(html, nonce)');
    expect(routerSrc).toContain('serveVendorAsset(');
  });
});
