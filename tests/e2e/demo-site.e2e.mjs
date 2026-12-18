// End-to-end check of the public demo build (server/src/demo.js).
//
// Serves the viewer through the demo Worker's own router (Node's Request/Response stand in
// for the Workers runtime) and checks what a first-time visitor gets: the synthetic sample
// project opens by itself, the server-only controls are locked with an explanation, the
// demo badge is shown, and the page runs under the production CSP without errors.
//
//   node tests/e2e/demo-site.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { vendorHash, versionVendorHtml } from '../../server/src/lib/vendor-assets.js';
import { handleDemo, markDemoHtml } from '../../server/src/demo-router.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8841);
const CDP_PORT = Number(process.env.CDP_PORT || 9441);

const vendorFiles = {};
const vendorHashes = {};
for (const name of readdirSync(join(repo, 'vendor'))) {
  vendorFiles[name] = await readFile(join(repo, 'vendor', name), 'utf8');
  vendorHashes[name] = vendorHash(vendorFiles[name]);
}
const sample = await readFile(join(repo, 'samples/demo-project.lvproj'));
const assets = {
  demoHtml: markDemoHtml(versionVendorHtml(await readFile(join(repo, 'graph_viewer.html'), 'utf8'), vendorHashes)),
  vendorFiles,
  vendorHashes,
  demoProject: sample.buffer.slice(sample.byteOffset, sample.byteOffset + sample.byteLength),
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const apiHits = [];
const server = createServer(async (req, res) => {
  if (req.url.startsWith('/api/')) apiHits.push(req.method + ' ' + req.url);
  const r = await handleDemo(new Request('http://127.0.0.1:' + HTTP_PORT + req.url, { method: req.method }), assets);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise((ok) => server.listen(HTTP_PORT, '127.0.0.1', ok));

const browser = await launch({ port: CDP_PORT });
try {
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/`, { waitMs: 500 });

  const loaded = await page.waitFor(`(document.getElementById('project-status')?.textContent || '').includes('demo project')`, { timeoutMs: 15000 }).then(() => true, () => false);
  check('sample project opens on first visit', loaded);
  const drawn = await page.waitFor(`Object.values(Chart.instances).some(c => c.data.datasets.some(d => (d.data || []).length > 100))`, { timeoutMs: 8000 }).then(() => true, () => false);
  const points = await page.eval(`Object.values(Chart.instances).map(c => c.data.datasets.map(d => (d.data || []).length).join('+')).join(' | ')`);
  check('sample traces are drawn', drawn, points);

  const locked = await page.eval(`['btn-share','btn-cloud-save','proj-tab-cloud'].map(id => document.getElementById(id)?.classList.contains('td-demo-locked'))`);
  check('server-only controls are locked', locked.every(Boolean), JSON.stringify(locked));
  check('demo badge is shown', await page.eval(`!!document.getElementById('td-demo-badge')`));

  await page.eval(`document.getElementById('btn-cloud-save').click()`);
  await sleep(200);
  const notice = await page.eval(`(() => { const n = document.getElementById('td-demo-notice'); return n && !n.hidden ? n.textContent : '' })()`);
  check('locked click explains why', /Cloud Save needs a TraceDeck server/.test(notice), notice.slice(0, 80));
  const dialogOpen = await page.eval(`[...document.querySelectorAll('[role=dialog]')].some(d => d.offsetParent !== null)`);
  check('no cloud dialog opened', !dialogOpen);

  // Reload: the sample comes back (nothing was saved), still without errors.
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/`, { waitMs: 500 });
  const again = await page.waitFor(`(document.getElementById('project-status')?.textContent || '').includes('demo project')`, { timeoutMs: 15000 }).then(() => true, () => false);
  check('sample opens again after reload', again);
  const redrawn = await page.waitFor(`Object.values(Chart.instances).some(c => c.data.datasets.some(d => (d.data || []).length > 100))`, { timeoutMs: 8000 }).then(() => true, () => false);
  check('traces are drawn after reload', redrawn, await page.eval(`Object.values(Chart.instances).map(c => c.data.datasets.map(d => (d.data || []).length).join('+')).join(' | ')`));

  const cspErrors = page.logs.concat(page.errors).map(String).filter((l) => /Content Security Policy|Refused to/i.test(l));
  check('no CSP violations', cspErrors.length === 0, cspErrors[0] || '');
  check('page threw no errors', page.errors.length === 0, String(page.errors[0] || '').slice(0, 160));
  console.log('api requests attempted:', apiHits.length ? apiHits.slice(0, 5).join(', ') : 'none');
  if (process.env.SHOT) await page.screenshot(process.env.SHOT);
} finally {
  await browser.close();
  server.close();
}
console.log(failures ? `${failures} check(s) failed` : 'all demo checks passed');
process.exit(failures ? 1 : 0);
