// End-to-end checks for the read-only snapshot boot paths: share links
// (window.__SNAPSHOT__ set by the server-injected loader) and the #view-local dev preview.
//
// Both snapshots are untrusted input. They must go through the same project shape checks
// as .lvproj import before loadSnapshot(); a malformed one shows a readable message
// instead of half-loading. Legacy version-1 snapshots must still open.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/view-snapshot-validation.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { launch } from './cdp.mjs';
import { injectShareLoader } from '../../server/src/lib/share-loader.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8873);
const CDP_PORT = Number(process.env.CDP_PORT || 9473);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json' };
const pages = new Map();
const blobs = new Map();
let failures = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (blobs.has(path)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Snapshot-Encrypted': '0' });
        res.end(blobs.get(path));
        return;
      }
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

function makeProject(name) {
  return {
    version: 2,
    project: {
      name,
      currentGraphId: 'default',
      graphs: {
        default: { id: 'default', name: 'Main View', traces: [], limits: {} },
      },
    },
    theme: 'dark',
  };
}

const shell = await readFile(join(repo, 'graph_viewer.html'), 'utf8');
const server = await startServer();
const browser = await launch({ port: CDP_PORT });

try {
  // 1. #view-local: a well-formed saved preview opens read-only.
  const good = makeProject('Local OK');
  const page = await browser.newPage('about:blank');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`localStorage.setItem('labviewer:devSnapshot', ${JSON.stringify(JSON.stringify(good))})`);
  await page.goto('about:blank', { waitMs: 100 });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html#view-local`, { waitMs: 1500 });
  await page.waitFor("!!window.__labProject && window.__labProject.project.name === 'Local OK'", { timeoutMs: 20000 });
  const okLocal = await page.eval(`({
    name: window.__labProject && window.__labProject.project ? window.__labProject.project.name : '',
    error: !!document.getElementById('view-snapshot-error'),
  })`);
  check('a valid #view-local snapshot opens with its project', okLocal.name === 'Local OK' && !okLocal.error, JSON.stringify(okLocal));

  // 2. #view-local: a malformed project is refused before loadSnapshot().
  const bad = makeProject('Bad Local');
  bad.project.graphs.default.traces = 'oops';
  await page.eval(`localStorage.setItem('labviewer:devSnapshot', ${JSON.stringify(JSON.stringify(bad))})`);
  await page.goto('about:blank', { waitMs: 100 });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html#view-local`, { waitMs: 1500 });
  await page.waitFor("!!document.getElementById('view-snapshot-error')", { timeoutMs: 20000 });
  const badLocal = await page.eval(`({
    message: (document.getElementById('view-snapshot-error') || {}).textContent || '',
    name: window.__labProject && window.__labProject.project ? window.__labProject.project.name : '',
  })`);
  check('a malformed #view-local snapshot is refused with a readable message',
    badLocal.message === 'This saved preview could not be opened: View "Main View" has malformed trace data (traces is not a list).'
      && badLocal.name !== 'Bad Local',
    JSON.stringify(badLocal));

  // 3. #view-local: invalid JSON in localStorage is reported clearly.
  await page.eval(`localStorage.setItem('labviewer:devSnapshot', '{not json')`);
  await page.goto('about:blank', { waitMs: 100 });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html#view-local`, { waitMs: 1500 });
  await page.waitFor("!!document.getElementById('view-snapshot-error')", { timeoutMs: 20000 });
  const badJson = await page.eval(`(document.getElementById('view-snapshot-error') || {}).textContent || ''`);
  check('invalid #view-local JSON is reported clearly', badJson.includes('does not contain valid JSON data'), badJson);

  // 4. Share loader: a valid snapshot loads.
  const shareOk = makeProject('Share OK');
  blobs.set('/api/snapshots/tok_good', gzipSync(Buffer.from(JSON.stringify(shareOk))));
  pages.set('/__share-ok__.html', injectShareLoader(shell, 'tok_good'));
  const sharePage = await browser.newPage('about:blank');
  await sharePage.goto(`http://127.0.0.1:${HTTP_PORT}/__share-ok__.html`, { waitMs: 1500 });
  await sharePage.waitFor("!!window.__labProject && window.__labProject.project.name === 'Share OK'", { timeoutMs: 20000 });
  const okShare = await sharePage.eval(`({
    name: window.__labProject && window.__labProject.project ? window.__labProject.project.name : '',
    unavailable: !!Array.from(document.querySelectorAll('h2')).find(el => el.textContent === 'Link unavailable'),
    snapshot: !!window.__SNAPSHOT__,
  })`);
  check('a valid shared snapshot opens with its project', okShare.name === 'Share OK' && !okShare.unavailable && okShare.snapshot, JSON.stringify(okShare));

  // 5. Share loader: a malformed snapshot shows Link unavailable and never loads.
  const shareBad = JSON.parse(JSON.stringify(makeProject('Bad Share')));
  shareBad.project.graphs.default.traces = 'oops';
  blobs.set('/api/snapshots/tok_bad', gzipSync(Buffer.from(JSON.stringify(shareBad))));
  pages.set('/__share-bad__.html', injectShareLoader(shell, 'tok_bad'));
  const badSharePage = await browser.newPage('about:blank');
  await badSharePage.goto(`http://127.0.0.1:${HTTP_PORT}/__share-bad__.html`, { waitMs: 1500 });
  await badSharePage.waitFor("!!Array.from(document.querySelectorAll('h2')).find(el => el.textContent === 'Link unavailable')", { timeoutMs: 20000 });
  const badShare = await badSharePage.eval(`(() => {
    const p = Array.from(document.querySelectorAll('p')).find(el => el.closest('div') && el.textContent.includes('malformed'));
    return {
      message: p ? p.textContent : '',
      snapshot: typeof window.__SNAPSHOT__,
      name: window.__labProject && window.__labProject.project ? window.__labProject.project.name : '',
    };
  })()`);
  check('a malformed shared snapshot is refused with a readable message',
    badShare.message === 'View "Main View" has malformed trace data (traces is not a list).'
      && badShare.snapshot === 'undefined'
      && badShare.name !== 'Bad Share',
    JSON.stringify(badShare));

  // 6. Share loader: a legacy version-1 snapshot still opens (old links keep working).
  const legacy = {
    version: 1,
    traces: [{ id: 'tr-1', label: 'Legacy emission', freqs: [30, 100], amps: [42, 33] }],
    limits: [],
    markers: [],
    zoomWindows: [],
    doc: { eut: 'Legacy EUT' },
    theme: 'dark',
  };
  blobs.set('/api/snapshots/tok_legacy', gzipSync(Buffer.from(JSON.stringify(legacy))));
  pages.set('/__share-legacy__.html', injectShareLoader(shell, 'tok_legacy'));
  const legacyPage = await browser.newPage('about:blank');
  await legacyPage.goto(`http://127.0.0.1:${HTTP_PORT}/__share-legacy__.html`, { waitMs: 1500 });
  await legacyPage.waitFor("!!window.__SNAPSHOT__", { timeoutMs: 20000 });
  const legacyState = await legacyPage.eval(`({
    hasSnapshot: !!window.__SNAPSHOT__,
    unavailable: !!Array.from(document.querySelectorAll('h2')).find(el => el.textContent === 'Link unavailable'),
    traces: window.__labProject && window.__labProject.project ? Object.values(window.__labProject.project.graphs)[0].traces.length : -1,
  })`);
  check('a legacy version-1 shared snapshot still opens',
    legacyState.hasSnapshot && !legacyState.unavailable && legacyState.traces >= 1,
    JSON.stringify(legacyState));
} finally {
  await browser.close();
  server.close();
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('PASS view-snapshot-validation');
