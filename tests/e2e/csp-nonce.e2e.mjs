// End-to-end check for the nonce-only CSP (item 106).
//
// The viewer shell is served with the Worker's real header set and a per-response nonce.
// Verifies: the app boots (its five nonce-tagged inline scripts ran), a script element or
// onclick attribute injected without the nonce is refused by the browser, and a control
// whose inline handler was converted to addEventListener (the zoom-window × button) still
// works.
//
//   CHROME_PATH=<chromium> node tests/e2e/csp-nonce.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';
import { buildCsp, generateNonce, applyCspNonce, securityHeaders } from '../../server/src/lib/http.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8814);
const CDP_PORT = Number(process.env.CDP_PORT || 9414);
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

function startServer() {
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
    if (!file.startsWith(repo)) { res.writeHead(403, securityHeaders()).end(); return; }
    try {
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

async function main() {
  const server = await startServer();
  let browser;
  try {
    const base = `http://127.0.0.1:${HTTP_PORT}`;
    const res = await fetch(`${base}/graph_viewer.html`);
    const csp = res.headers.get('content-security-policy') || '';
    const body = await res.text();
    const nonce = (csp.match(/'nonce-([^']+)'/) || [])[1];
    check('shell CSP uses a nonce and no unsafe-inline', !!nonce && !/script-src[^;]*unsafe-inline/.test(csp), csp);
    const tagged = nonce ? body.split(`<script nonce="${nonce}">`).length - 1 : 0;
    check('all five viewer inline scripts carry the response nonce', tagged === 5, tagged);
    check('style-src-elem carries the nonce and style attributes are refused',
      !!nonce && csp.includes(`style-src-elem 'self' 'nonce-${nonce}'`)
        && /style-src-attr\s+'none'/.test(csp), csp);
    const pp = res.headers.get('permissions-policy') || '';
    check('permissions-policy denies unused powerful features',
      ['camera=()', 'microphone=()', 'geolocation=()', 'serial=()', 'hid=()', 'bluetooth=()',
        'clipboard-read=()', 'fullscreen=()', 'picture-in-picture=()']
        .every((f) => pp.includes(f)) && !pp.includes('clipboard-write=()'), pp);
    const taggedStyles = nonce ? body.split(` nonce="${nonce}">`).length - 1 - tagged : 0;
    check('both static <style> blocks carry the response nonce', taggedStyles === 2, taggedStyles);
    check('the five vendor script tags stay plain', (body.match(/<script src="\/vendor\/[^"]+">/g) || []).length === 5);

    browser = await launch({ port: CDP_PORT });
    const page = await browser.newPage();
    await page.goto(`${base}/graph_viewer.html`, { waitMs: 1800 });
    const booted = await page.eval(`typeof LDV === 'object' && typeof LDV.normalizeProjectShape === 'function'`);
    check('the app booted (nonce-tagged inline scripts ran)', booted);

    await page.eval(`(() => {
      window.__tdInjected = 0;
      const s = document.createElement('script');
      s.textContent = 'window.__tdInjected = 1';
      document.body.appendChild(s);
      return true;
    })()`);
    await sleep(300);
    check('an injected inline script without the nonce is blocked', (await page.eval('window.__tdInjected')) === 0);

    await page.eval(`(() => {
      window.__tdHandler = 0;
      const d = document.createElement('div');
      d.innerHTML = '<button id="td-handler-check" onclick="window.__tdHandler=1">x</button>';
      document.body.appendChild(d);
      document.getElementById('td-handler-check').click();
      return true;
    })()`);
    await sleep(200);
    check('an injected onclick attribute is blocked', (await page.eval('window.__tdHandler')) === 0);

    // Styles: injected <style> markup without the nonce is refused, as are inline style
    // attributes; the app's own nonce-tagged CSS applies and CSSOM assignments still work.
    await page.eval(`(() => {
      window.__tdStyle = 0;
      const s = document.createElement('style');
      s.textContent = '#td-style-probe { background-color: rgb(1, 2, 3); }';
      document.head.appendChild(s);
      const p = document.createElement('div');
      p.id = 'td-style-probe';
      p.innerHTML = '<span id="td-style-attr" style="color: rgb(4, 5, 6)">x</span>';
      const q = document.createElement('span');
      q.id = 'td-cssom';
      q.textContent = 'x';
      q.style.color = 'rgb(7, 8, 9)';
      p.appendChild(q);
      document.body.appendChild(p);
      return true;
    })()`);
    await sleep(300);
    const styleProbe = await page.eval(`(() => ({
      injectedStyle: getComputedStyle(document.getElementById('td-style-probe')).backgroundColor,
      attrStyle: getComputedStyle(document.getElementById('td-style-attr')).color,
      cssomStyle: getComputedStyle(document.getElementById('td-cssom')).color,
      pageStyled: getComputedStyle(document.body).backgroundColor,
    }))()`);
    check('an injected <style> element without the nonce is blocked',
      styleProbe.injectedStyle !== 'rgb(1, 2, 3)', styleProbe.injectedStyle);
    check('an injected inline style attribute is blocked', styleProbe.attrStyle !== 'rgb(4, 5, 6)', styleProbe.attrStyle);
    check('a CSSOM style property assignment still applies', styleProbe.cssomStyle === 'rgb(7, 8, 9)', styleProbe.cssomStyle);
    check('the page\'s own nonce-tagged stylesheet still applies',
      styleProbe.pageStyled === 'rgb(248, 250, 252)', styleProbe.pageStyled);

    // Runtime-created style: capturing a zoom window writes the layout style element
    // through applyUiLayout(), which must set the response nonce on it.
    const runtimeStyle = await page.eval(`(() => {
      const el = document.createElement('div');
      el.className = 'card'; el.setAttribute('data-resize-key', 'td-runtime');
      document.body.appendChild(el);
      uiLayout.cards['td-runtime'] = 120;
      applyUiLayout();
      const rule = getComputedStyle(el).height;
      return { hasNonce: !!(document.getElementById('ldv-layout-restore') || {}).nonce, rule };
    })()`);
    check('a runtime-created <style> carries the page nonce and applies',
      runtimeStyle.hasNonce && runtimeStyle.rule === '120px', runtimeStyle);

    // Zoom-window row buttons used to be inline onclick; now addEventListener.
    await page.eval(`document.getElementById('btn-capture-window').click()`);
    await sleep(400);
    const rows = await page.eval(`document.querySelectorAll('#windows-table tbody [data-win-action="delete"]').length`);
    check('a captured zoom window renders its Focus/delete buttons', rows === 1, rows);
    if (rows === 1) {
      await page.click('#windows-table tbody [data-win-action="delete"]');
      await sleep(300);
      const after = await page.eval(`document.querySelectorAll('#windows-table tbody [data-win-action="delete"]').length`);
      check('the converted delete listener removes the zoom-window row', after === 0, after);
    }

    // The zoom-window row is styled by the class moved from its old inline style attribute.
    await page.eval(`document.getElementById('btn-capture-window').click()`);
    await sleep(300);
    const rowStyle = await page.eval(`(() => {
      const td = document.querySelector('#windows-table tbody td.tbl-mono');
      const btn = document.querySelector('#windows-table tbody .win-focus-btn');
      return td ? { font: getComputedStyle(td).fontFamily, btnPad: getComputedStyle(btn).padding } : null;
    })()`);
    check('the zoom-window table uses its CSS classes (not inline styles)',
      !!rowStyle && /monospace/i.test(rowStyle.font) && rowStyle.btnPad === '2px 8px', rowStyle);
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
