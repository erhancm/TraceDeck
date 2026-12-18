// End-to-end checks for the offline HTML export boot path.
//
// The exported file carries a gzip/base64 snapshot in window.__TD_HTML_EXPORT__.
// bootSharedView() must validate that snapshot with the same project shape checks as
// .lvproj import, and show a readable message instead of half-loading a malformed one.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/offline-export-validation.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { launch } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8871);
const CDP_PORT = Number(process.env.CDP_PORT || 9471);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json' };
const pages = new Map();
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (pages.has(path)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(pages.get(path));
        return;
      }
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

function wrapSnapshot(shell, packed) {
  const boot = '<script>window.__TD_HTML_EXPORT__ = { snapshot: ' + JSON.stringify(packed) + ' }<\/script>';
  return shell.replace('<!-- TD:HTML-EXPORT-BOOT -->', () => '<!-- TD:HTML-EXPORT-BOOT -->\n' + boot);
}

function gzipBase64(json) {
  return gzipSync(Buffer.from(json)).toString('base64');
}

function makeProject(name) {
  return {
    type: 'project',
    version: 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    theme: 'dark',
    project: {
      name,
      currentGraphId: 'default',
      graphs: {
        default: { id: 'default', name: 'Main View', traces: [], limits: {} },
      },
    },
  };
}

const shell = await readFile(join(repo, 'graph_viewer.html'), 'utf8');
const server = await startServer();
const browser = await launch({ port: CDP_PORT });

try {
  // 1. A well-formed export still opens with its project name and offline banner.
  pages.set('/__export-ok__.html', wrapSnapshot(shell, gzipBase64(JSON.stringify(makeProject('Offline OK')))));
  const okPage = await browser.newPage('about:blank');
  await okPage.goto(`http://127.0.0.1:${HTTP_PORT}/__export-ok__.html`, { waitMs: 1500 });
  await okPage.waitFor("!!window.__labProject && window.__labProject.project.name === 'Offline OK'", { timeoutMs: 20000 });
  const okState = await okPage.eval(`({
    title: document.title,
    banner: (document.getElementById('view-only-banner') || {}).textContent || '',
    exportClass: document.body.classList.contains('td-html-export'),
    errorText: Array.from(document.body.children).some(el => el.tagName === 'DIV' && el.textContent.startsWith('This offline export could not be opened')),
  })`);
  check('a valid offline export opens with its project and offline banner',
    okState.title === 'Offline OK — TraceDeck'
      && okState.banner.includes('Offline interactive export')
      && okState.exportClass
      && !okState.errorText,
    JSON.stringify(okState));

  // 2. A snapshot whose project fails the .lvproj shape checks is refused before loadSnapshot().
  const bad = makeProject('Bad Export');
  bad.project.graphs.default.traces = 'oops';
  pages.set('/__export-bad__.html', wrapSnapshot(shell, gzipBase64(JSON.stringify(bad))));
  const badPage = await browser.newPage('about:blank');
  await badPage.goto(`http://127.0.0.1:${HTTP_PORT}/__export-bad__.html`, { waitMs: 1500 });
  await badPage.waitFor("Array.from(document.body.children).some(el => el.tagName === 'DIV' && el.textContent.startsWith('This offline export could not be opened'))", { timeoutMs: 20000 });
  const badState = await badPage.eval(`(() => {
    const box = Array.from(document.body.children).find(el => el.tagName === 'DIV' && el.textContent.startsWith('This offline export could not be opened'));
    return {
      message: box ? box.textContent : '',
      projectName: window.__labProject && window.__labProject.project ? window.__labProject.project.name : '',
      hasDecompressHint: box ? box.textContent.includes('DecompressionStream support is required') : false,
    };
  })()`);
  check('a malformed embedded project is rejected with the shape-check message',
    badState.message === 'This offline export could not be opened: View "Main View" has malformed trace data (traces is not a list).'
      && !badState.hasDecompressHint
      && badState.projectName !== 'Bad Export',
    JSON.stringify(badState));

  // 3. Gzipped non-JSON is reported as such rather than as "Unexpected token".
  pages.set('/__export-notjson__.html', wrapSnapshot(shell, gzipBase64('{not json')));
  const jsonPage = await browser.newPage('about:blank');
  await jsonPage.goto(`http://127.0.0.1:${HTTP_PORT}/__export-notjson__.html`, { waitMs: 1500 });
  await jsonPage.waitFor("Array.from(document.body.children).some(el => el.tagName === 'DIV' && el.textContent.startsWith('This offline export could not be opened'))", { timeoutMs: 20000 });
  const jsonState = await jsonPage.eval(`({
    message: (Array.from(document.body.children).find(el => el.tagName === 'DIV' && el.textContent.startsWith('This offline export could not be opened')) || {}).textContent || '',
  })`);
  check('invalid snapshot JSON is reported clearly',
    jsonState.message.includes('does not contain valid JSON data'), JSON.stringify(jsonState));
} finally {
  await browser.close();
  server.close();
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('PASS offline-export-validation');
