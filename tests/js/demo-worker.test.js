'use strict';

// The public demo Worker serves the viewer with no storage behind it. It must mark the
// shell as the demo (so the viewer opens the sample and locks Cloud Save / Share View),
// keep the production CSP, serve the sample project, and answer every API path with 404.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(ROOT, 'graph_viewer.html'), 'utf8');
const sample = fs.readFileSync(path.join(ROOT, 'samples/demo-project.lvproj'));

let demo;
let assets;
beforeAll(async () => {
  demo = await import('../../server/src/demo-router.js');
  assets = {
    demoHtml: demo.markDemoHtml(html),
    vendorFiles: { 'chart.umd.min.js': '/* chart */' },
    vendorHashes: { 'chart.umd.min.js': 'abc' },
    demoProject: sample.buffer.slice(sample.byteOffset, sample.byteOffset + sample.byteLength),
  };
});

const get = (p, method = 'GET') => demo.handleDemo(new Request('https://demo.example' + p, { method }), assets);

test('the demo marker lands in the document head, once', () => {
  const marked = demo.markDemoHtml(html);
  expect(marked.split(demo.DEMO_META).length - 1).toBe(1);
  const head = marked.slice(marked.indexOf('<head>'), marked.indexOf('</head>'));
  expect(head).toContain(demo.DEMO_META);
  expect(html).not.toContain(demo.DEMO_META);
});

test('the editor is served marked, with a nonce CSP', async () => {
  const res = await get('/');
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toContain(demo.DEMO_META);
  const csp = res.headers.get('Content-Security-Policy');
  const nonce = /'nonce-([^']+)'/.exec(csp)[1];
  expect(body).toContain(`<script nonce="${nonce}">`);
});

test('the sample project is served as gzip', async () => {
  const res = await get('/samples/demo-project.lvproj');
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Type')).toBe('application/gzip');
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect(bytes.length).toBe(sample.length);
  expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
});

test('API paths do not exist in the demo', async () => {
  for (const p of ['/api/v2/projects', '/api/v1/snapshots', '/v/abc', '/me']) {
    expect((await get(p)).status).toBe(404);
  }
  expect((await get('/api/v2/projects', 'POST')).status).toBe(405);
  expect((await get('/', 'POST')).status).toBe(405);
});

test('vendor libraries are served', async () => {
  const res = await get('/vendor/chart.umd.min.js?v=abc');
  expect(res.status).toBe(200);
});

test('the viewer locks the server-only controls in the demo build', () => {
  for (const id of ['btn-share', 'btn-cloud-save', 'btn-cloud-save-as', 'proj-tab-cloud', 'btn-proj-cloud-load']) {
    expect(html).toContain(`'${id}':`);
    expect(html).toContain(`id="${id}"`);
  }
  expect(html).toContain("fetch('/samples/demo-project.lvproj')");
});
