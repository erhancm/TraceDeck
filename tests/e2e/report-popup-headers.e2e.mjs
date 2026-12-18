// End-to-end check that the cross-origin isolation headers do not break the printable
// report popup. The viewer is served with the Worker's real securityHeaders() set
// (COOP/CORP same-origin) and the report is opened through the app's own Print button in
// Chromium; the popup is an about:blank window written by its opener, so any COOP
// severing shows up here as an unreadable document or missing pages/charts.
//
//   CHROME_PATH=<chromium> node tests/e2e/report-popup-headers.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { buildCsp, generateNonce, applyCspNonce, securityHeaders } from '../../server/src/lib/http.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8813);
const CDP_PORT = Number(process.env.CDP_PORT || 9413);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
    if (!file.startsWith(repo)) { res.writeHead(403, securityHeaders()).end(); return; }
    try {
      const body = await readFile(file);
      const type = TYPES[extname(file)] || 'application/octet-stream';
      // Same treatment as the Worker's HTML routes: a fresh nonce per response, the
      // viewer's inline script tags tagged with it, and a nonce policy on the response.
      if (type.startsWith('text/html')) {
        const nonce = generateNonce();
        const html = applyCspNonce(body.toString('utf8'), nonce);
        res.writeHead(200, securityHeaders({
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': buildCsp(nonce),
        }));
        res.end(html);
      } else {
        res.writeHead(200, securityHeaders({ 'Content-Type': type, 'Cache-Control': 'no-store' }));
        res.end(body);
      }
    } catch {
      res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain' })).end('not found');
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

const server = await startServer();
let browser;
try {
  const base = `http://127.0.0.1:${HTTP_PORT}`;
  const html = await fetch(`${base}/graph_viewer.html`);
  check('viewer HTML is served with COOP same-origin',
    html.headers.get('cross-origin-opener-policy') === 'same-origin',
    String(html.headers.get('cross-origin-opener-policy')));
  check('viewer HTML is served with CORP same-origin',
    html.headers.get('cross-origin-resource-policy') === 'same-origin',
    String(html.headers.get('cross-origin-resource-policy')));
  check('viewer HTML still carries the existing header set',
    html.headers.get('x-frame-options') === 'DENY'
      && (html.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));
  const vendor = await fetch(`${base}/vendor/chart.umd.min.js`);
  check('vendor scripts are served with CORP same-origin',
    vendor.status === 200 && vendor.headers.get('cross-origin-resource-policy') === 'same-origin',
    String(vendor.status));

  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1400,950'] });
  const page = await browser.newPage();
  await page.goto(`${base}/graph_viewer.html`, { waitMs: 1400 });
  await page.eval('localStorage.clear()');
  await page.goto(`${base}/graph_viewer.html`, { waitMs: 1400 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Report popup demo', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Small Load' });
    const test = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'Test 1', standard: 'CISPR 11',
      rangeMin: 30, rangeMax: 1000,
    });
    const g = LDV.createGraphShape('g1', 'H1', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.testId = test.id;
    g.viewKind = 'horizontal';
    const freqs = [];
    const amps = [];
    for (let i = 0; i <= 300; i++) {
      freqs.push(30 * Math.pow(1000 / 30, i / 300));
      amps.push(30 + 5 * Math.sin(i / 15));
    }
    g.traces = [{ id: 'g1-t', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
    p.graphs.g1 = g;
    p.currentGraphId = 'g1';
    LDV.addRun(p, test.id, { views: { horizontal: 'g1' }, date: '2026-10-26T10:11:08.000Z' });
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    return test.id;
  })()`);
  await sleep(400);

  // Capture the real popup reference without redirecting window.open.
  await page.eval(`(() => {
    window.__reportWin = null;
    const orig = window.open;
    window.open = function () {
      const w = orig.apply(this, arguments);
      window.__reportWin = w;
      return w;
    };
  })()`);
  await page.eval('document.getElementById("btn-print-all").click()');
  await page.waitFor(`(() => {
    const w = window.__reportWin;
    if (!w || w.closed) return false;
    const btn = w.document.getElementById('report-print');
    return !!btn && btn.disabled === false && w.document.querySelectorAll('.a4-page').length > 0;
  })()`, { timeoutMs: 25000 });

  const result = await page.eval(`(() => {
    const w = window.__reportWin;
    let openerLinked = false;
    let readable = false;
    try { readable = !!w.document && w.document.querySelectorAll('.a4-page').length > 0; } catch {}
    try { openerLinked = w.opener === window; } catch {}
    return {
      readable,
      openerLinked,
      title: (() => { try { return w.document.title; } catch { return ''; } })(),
      pages: readable ? w.document.querySelectorAll('.a4-page').length : 0,
      charts: readable ? [...w.document.querySelectorAll('canvas')].filter(c => !!w.Chart.getChart(c)).length : 0,
      styled: readable ? (() => {
        const page = w.document.querySelector('.a4-page');
        return !!page && getComputedStyle(page).backgroundColor === 'rgb(255, 255, 255)'
          && w.document.querySelector('style[nonce]') !== null;
      })() : false,
      error: readable ? (w.document.querySelector('.report-error') || {}).textContent || '' : 'unreadable',
    };
  })()`);
  check('the Print button opens a popup the opener can still read', result.readable,
    JSON.stringify({ pages: result.pages, error: result.error }));
  check('COOP keeps the opener relationship for the about:blank report popup', result.openerLinked);
  check('the report has pages, a title and drawn charts',
    result.pages > 0 && result.title === 'EMC Compliance Evaluation Report' && result.charts > 0,
    JSON.stringify({ pages: result.pages, title: result.title, charts: result.charts }));
  check('the popup report stylesheet carries the inherited nonce and applies',
    result.styled === true, String(result.styled));
  check('no report error banner is shown', result.error === '', result.error);
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  await new Promise((ok) => server.close(ok));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
