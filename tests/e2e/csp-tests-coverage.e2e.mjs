// End-to-end check that the Tests/Coverage flow and the /v/:token share-loader error page
// still work under the Worker's real strict style CSP (item 113).
//
// Item 112 removed every inline style attribute from the viewer and set
// `style-src-attr 'none'`, but the existing Tests/Coverage e2e tests serve the viewer with
// no CSP at all and the share e2e tests only run against a deployed worker. This test
// serves both documents with the real buildCsp()/applyCspNonce() headers and listens for
// `securitypolicyviolation` events, so a blocked style or script shows up here instead of
// in production.
//
//   CHROME_PATH=<chromium> node tests/e2e/csp-tests-coverage.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { buildCsp, generateNonce, applyCspNonce, securityHeaders } from '../../server/src/lib/http.js';
import { injectShareLoader } from '../../server/src/lib/share-loader.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8815);
const CDP_PORT = Number(process.env.CDP_PORT || 9415);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? ' — ' + JSON.stringify(detail) : ''}`);
  if (!ok) failures++;
}

// Snapshot payload for the share-loader probes. The first token answers 404; the second
// answers 200 with a valid gzip stream that is not JSON, so JSON.parse throws a message
// quoting the hostile text inside it (the classic snapshot-injection path).
const MALFORMED = gzipSync(Buffer.from('<img src=x onerror="window.__tdShareXss=1">not-json'));

function startServer() {
  const server = createServer(async (req, res) => {
    if (req.url === '/__probe') {
      res.writeHead(200, securityHeaders({ 'Content-Type': 'text/plain' }));
      res.end('ok');
      return;
    }
    if (req.url === '/api/snapshots/gone') {
      res.writeHead(404, securityHeaders({ 'Content-Type': 'text/plain' }));
      res.end('not found');
      return;
    }
    if (req.url === '/api/snapshots/malformed') {
      res.writeHead(200, securityHeaders({ 'Content-Type': 'application/octet-stream' }));
      res.end(MALFORMED);
      return;
    }
    if (req.url === '/v/gone' || req.url === '/v/malformed') {
      const token = req.url.slice(3);
      // applyCspNonce needs the same nonce as the header; build it once.
      const nonce = generateNonce();
      const body = applyCspNonce(injectShareLoader(VERSIONED(), token), nonce);
      res.writeHead(200, securityHeaders({
        'Content-Type': TYPES['.html'],
        'Cache-Control': 'no-store',
        'Content-Security-Policy': buildCsp(nonce),
      }));
      res.end(body);
      return;
    }
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403, securityHeaders()).end(); return; }
      const raw = await readFile(file);
      const type = TYPES[extname(file)] || 'application/octet-stream';
      if (type.startsWith('text/html')) {
        const nonce = generateNonce();
        const body = applyCspNonce(raw.toString('utf8'), nonce);
        res.writeHead(200, securityHeaders({
          'Content-Type': type,
          'Cache-Control': 'no-store',
          'Content-Security-Policy': buildCsp(nonce),
        }));
        res.end(body);
      } else {
        res.writeHead(200, securityHeaders({ 'Content-Type': type, 'Cache-Control': 'no-store' }));
        res.end(raw);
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

let cachedViewer = null;
function VERSIONED() {
  return cachedViewer;
}

const INSTALL_VIOLATION_HOOK = `(() => {
  window.__tdCspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__tdCspViolations.push({
      directive: e.violatedDirective,
      effective: e.effectiveDirective,
      blocked: e.blockedURI,
      sample: (e.sample || '').slice(0, 120),
    });
  });
  return true;
})()`;

async function main() {
  cachedViewer = await readFile(join(repo, 'graph_viewer.html'), 'utf8');
  const server = await startServer();
  let browser;
  try {
    const base = `http://127.0.0.1:${HTTP_PORT}`;
    browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });

    // ---------- 1. Viewer: add a test, add a run, open Tests/Coverage under strict CSP ----------
    const page = await browser.newPage();
    await page.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
    });
    await page.goto(`${base}/graph_viewer.html`, { waitMs: 1800 });
    const cspMeta = await page.eval(`document.querySelector('meta[http-equiv="Content-Security-Policy"]') ? 'meta' : 'header'`);
    check('viewer is loaded with the header CSP (no meta policy overriding it)', cspMeta === 'header', cspMeta);
    await page.eval('localStorage.clear()');
    await page.eval(INSTALL_VIOLATION_HOOK);
    await page.goto(`${base}/graph_viewer.html`, { waitMs: 1600 });
    await page.eval(INSTALL_VIOLATION_HOOK);
    const booted = await page.eval(`typeof LDV === 'object' && typeof tgOpenCoverage === 'function'`);
    check('viewer boots under the strict style CSP', booted);

    // Add a test and a run through the real dialog controls.
    await page.click('#tg-add-test');
    await page.fill('#tg-add-eut-name', 'iCombi Pro');
    await page.fill('#tg-add-mode-name', 'Cooking');
    await page.fill('#tg-add-name', 'CISPR 11');
    await page.click('#tg-add-next');
    await page.click('#tg-add-create');
    await page.waitFor('Object.keys(projectState.project.tests).length === 1', { timeoutMs: 10000 });
    await page.click('#tg-runs-open');
    await page.click('#tg-runs-add');
    await page.click('#tg-run-create');
    await page.waitFor('Object.keys(projectState.project.runs).length === 1', { timeoutMs: 10000 });
    await sleep(300);

    const testsCard = await page.eval(`(() => {
      const card = document.getElementById('tg-tests-card');
      if (!card) return null;
      const test = Object.values(projectState.project.tests)[0];
      const row = card.querySelector('.tg-test-row');
      return {
        tests: Object.keys(projectState.project.tests).length,
        rowText: row ? row.innerText.replace(/\\n/g, ' ').trim() : '',
        rowDisplay: row ? getComputedStyle(row).display : '',
        name: test.name,
      };
    })()`);
    check('adding a test through the dialog works under strict CSP',
      !!testsCard && testsCard.rowText.includes('CISPR 11') && testsCard.rowDisplay !== 'inline' && testsCard.rowDisplay !== 'none',
      testsCard);

    // Open the Coverage overview through the card's real button and inspect computed
    // styles, not just DOM, so a blocked inline style shows up as a layout failure.
    await page.click('#tg-coverage-open');
    await sleep(500);
    const coverage = await page.eval(`(() => {
      const card = document.getElementById('tg-coverage-card');
      const matrix = document.getElementById('tg-matrix');
      const cards = [...document.querySelectorAll('#tg-coverage-card .tg-stat')];
      const track = document.querySelector('#tg-coverage-card .tg-cov-track');
      return {
        open: !!card && !card.hidden && getComputedStyle(card).display !== 'none',
        cards: cards.length,
        cardPad: cards[0] ? getComputedStyle(cards[0]).paddingTop : '',
        cardBg: cards[0] ? getComputedStyle(cards[0]).backgroundColor : '',
        hasMatrix: !!matrix,
        trackBg: track ? getComputedStyle(track).backgroundColor : '',
        bodyBg: getComputedStyle(document.body).backgroundColor,
      };
    })()`);
    check('the Coverage overview opens through its button under strict CSP', coverage.open, coverage);
    check('the Coverage summary cards keep their class-driven styling', coverage.cards >= 5 && coverage.cardPad !== '0px' && coverage.cardBg !== 'rgba(0, 0, 0, 0)', coverage);
    check('the Coverage matrix renders', coverage.hasMatrix, coverage);

    // Coverage fill bars get their width from CSSOM (data-pct -> style.width).
    const fill = await page.eval(`(() => {
      const bar = document.querySelector('#tg-coverage-card .tg-cov-fill[data-pct]');
      if (!bar) return { count: 0 };
      const rect = bar.getBoundingClientRect();
      return { count: 1, pct: bar.dataset.pct, width: rect.width, styleWidth: bar.style.width };
    })()`);
    check('a coverage fill bar gets its width through CSSOM',
      fill.count === 0 || (fill.styleWidth !== '' && fill.styleWidth === fill.pct + '%'), fill);

    let violations = await page.eval('window.__tdCspViolations || []');
    check('no CSP violations while adding a test, a run and opening Coverage', violations.length === 0, violations);

    await page.click('#tg-coverage-back');
    await sleep(300);
    const afterClose = await page.eval(`(() => {
      const card = document.getElementById('tg-coverage-card');
      return { hidden: card.hidden || getComputedStyle(card).display === 'none', errors: (window.__tdCspViolations || []).length };
    })()`);
    check('going back closes Coverage without CSP violations', afterClose.hidden && afterClose.errors === 0, afterClose);

    // ---------- 2. Share loader error pages under the same strict CSP ----------
    const gotoShare = async (token) => {
      const p = await browser.newPage();
      await p.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1000, height: 700, deviceScaleFactor: 1, mobile: false,
      });
      await p.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTALL_VIOLATION_HOOK });
      await p.goto(`${base}/v/${token}`, { waitMs: 1600 });
      return p;
    };

    const gone = await gotoShare('gone');
    const goneState = await gone.eval(`(() => {
      const h2 = document.querySelector('h2');
      const wrap = h2 ? h2.parentElement : null;
      return {
        text: document.body.innerText.replace(/\\s+/g, ' ').trim(),
        h2: h2 ? h2.textContent : '',
        pad: wrap ? getComputedStyle(wrap).paddingLeft : '',
        color: wrap ? getComputedStyle(wrap).color : '',
        violations: window.__tdCspViolations || [],
        scriptsRan: window.__tdCspLoaderRan === true || !!wrap,
      };
    })()`);
    check('the share-loader script runs under the response nonce', goneState.h2 === 'Link unavailable', goneState);
    check('a revoked link shows the plain "invalid or expired" message',
      /This link is invalid or has expired\./.test(goneState.text), goneState.text);
    check('the share-loader error page keeps its CSSOM-driven layout under style-src-attr none',
      goneState.pad === '48px' && goneState.color === 'rgb(51, 65, 85)', goneState);
    check('the share-loader error page raises no CSP violations', goneState.violations.length === 0, goneState.violations);

    const bad = await gotoShare('malformed');
    await sleep(600);
    const badState = await bad.eval(`(() => ({
      text: document.body.innerText.replace(/\\s+/g, ' ').trim(),
      wrapChildren: [...document.body.children].map(el => el.tagName),
      images: document.querySelectorAll('body img, body iframe').length,
      xss: window.__tdShareXss === 1,
      violations: window.__tdCspViolations || [],
    }))()`);
    check('a malformed snapshot shows an error message that quotes the bytes as text',
      /Link unavailable/.test(badState.text) && badState.text.includes('<img'), badState.text.slice(0, 240));
    check('bytes from the malformed snapshot are never parsed as markup',
      badState.wrapChildren.join(',') === 'DIV' && badState.images === 0 && badState.xss === false, badState);
    check('the malformed-snapshot error page raises no CSP violations',
      badState.violations.length === 0, badState.violations);

    await gone.close();
    await bad.close();
    await page.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((r) => server.close(r));
  }
  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('all checks passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
