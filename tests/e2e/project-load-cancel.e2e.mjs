// End-to-end check that a large project load can be abandoned without touching the open project.
//
// The load overlay used to be a locked "please wait" wall: a slow or stuck download from the
// Worker (or a huge project after it arrived) left the user with no way out but a reload, and
// the request kept running. Now the overlay has Cancel (and Escape) while the load is still
// reversible; the fetch/decompress is aborted, the editor stays exactly as it was, and the
// Cancel control disappears once restore starts because the project is being swapped in.
//
//   node tests/e2e/project-load-cancel.e2e.mjs
//   PORT=8847 CDP_PORT=9447 node tests/e2e/project-load-cancel.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8847);
const CDP_PORT = Number(process.env.CDP_PORT || 9447);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

const HELPERS = `
window.__e2e = {
  ready: () => typeof cloudOpenProject === 'function' && typeof createNewProject === 'function',
  header: () => (document.getElementById('project-name-display').textContent || '').trim(),
  active: () => document.getElementById('project-load-overlay').classList.contains('active'),
  cancelVisible: () => {
    const b = document.getElementById('project-load-cancel');
    return !!b && !b.hidden && getComputedStyle(b).display !== 'none' && !b.disabled;
  },
  stubHanging: () => {
    window.__loadSignals = [];
    LDV.loadProjectFromCloud = function (_id, _cfg, onStage, signal) {
      window.__loadSignals.push(signal || null);
      if (onStage) onStage('downloading');
      return new Promise((_resolve, reject) => {
        if (signal) signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
        // Never resolves on its own: only Cancel can end this load.
      });
    };
    return true;
  },
  stubSlowIgnoringSignal: () => {
    LDV.loadProjectFromCloud = function () {
      return new Promise((resolve) => setTimeout(() => resolve({ theme: 'dark' }), 600));
    };
    return true;
  },
  stubSuccess: () => {
    LDV.loadProjectFromCloud = function (_id, _cfg, onStage) {
      if (onStage) onStage('downloading');
      return new Promise((resolve) => setTimeout(() => {
        const project = JSON.parse(JSON.stringify(projectState.project));
        project.name = 'Loaded Cloud';
        resolve({ type: 'project', version: 1, project, theme: 'dark' });
      }, 250));
    };
    return true;
  },
  start: (name) => { window.__loadResult = undefined; cloudOpenProject('p-1', name, null).then((v) => { window.__loadResult = v; }); return true; },
  result: () => window.__loadResult,
};
true;
`;

async function main() {
  const browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(PAGE, { waitMs: 1200 });
  await page.waitFor('typeof cloudOpenProject === "function"');
  await page.eval(HELPERS);

  check('app booted with the load helpers wired', await page.eval('window.__e2e.ready()'));
  const startHeader = await page.eval('window.__e2e.header()');
  page.queueDialogs([]);

  // ── A. Cancel a request that is still transfering ───────────────────────────
  await page.eval('window.__e2e.stubHanging()');
  await page.eval(`window.__e2e.start('Huge project')`);
  await page.waitFor("window.__e2e.active()", { timeoutMs: 5000 });
  if (process.env.SHOT) await page.screenshot(process.env.SHOT);
  check('the progress overlay offers Cancel while a load is in flight',
    await page.eval('window.__e2e.cancelVisible()'));
  check('the loader received an AbortSignal',
    await page.eval('!!window.__loadSignals[0]'));
  await page.click('#project-load-cancel');
  await page.waitFor('!window.__e2e.active()', { timeoutMs: 5000 });
  await page.waitFor('window.__e2e.result() !== undefined', { timeoutMs: 5000 });
  check('Cancel dismisses the overlay and reports the load as abandoned',
    (await page.eval('window.__e2e.result()')) === false);
  check('the in-flight request was aborted',
    (await page.eval('window.__loadSignals[0].aborted')) === true);
  check('cancelling leaves the open project untouched',
    (await page.eval('window.__e2e.header()')) === startHeader,
    await page.eval('window.__e2e.header()'));

  // ── B. Escape does the same ────────────────────────────────────────────────
  await page.eval('window.__e2e.stubHanging()');
  await page.eval(`window.__e2e.start('Escaped project')`);
  await page.waitFor("window.__e2e.active()", { timeoutMs: 5000 });
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await page.waitFor('!window.__e2e.active()', { timeoutMs: 5000 });
  await page.waitFor('window.__e2e.result() !== undefined', { timeoutMs: 5000 });
  check('Escape cancel also aborts and keeps the open project',
    (await page.eval('window.__e2e.result()')) === false
      && (await page.eval('window.__loadSignals[0].aborted')) === true
      && (await page.eval('window.__e2e.header()')) === startHeader);

  // ── C. A late response after Cancel is ignored, never restored ──────────────
  await page.eval('window.__e2e.stubSlowIgnoringSignal()');
  await page.eval(`window.__e2e.start('Late arrival')`);
  await page.waitFor("window.__e2e.active()", { timeoutMs: 5000 });
  await page.click('#project-load-cancel');
  await page.waitFor('!window.__e2e.active()', { timeoutMs: 5000 });
  await sleep(900);
  check('a download that finishes after Cancel does not replace the project',
    (await page.eval('window.__e2e.result()')) === false
      && (await page.eval('window.__e2e.header()')) === startHeader);

  // ── D. A normal load still works and hides Cancel at the end ────────────────
  await page.eval('window.__e2e.stubSuccess()');
  await page.eval(`window.__e2e.start('Loaded Cloud')`);
  await page.waitFor('window.__e2e.result() === true', { timeoutMs: 10000 });
  await page.waitFor('!window.__e2e.active()', { timeoutMs: 5000 });
  check('a normal cloud load still completes and replaces the project',
    (await page.eval('window.__e2e.header()')) === 'Loaded Cloud',
    await page.eval('window.__e2e.header()'));
  check('Cancel is hidden again once the load finishes',
    (await page.eval('window.__e2e.cancelVisible()')) === false);

  await browser.close();
  await new Promise((ok) => server.close(ok));
  console.log(`\n${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
