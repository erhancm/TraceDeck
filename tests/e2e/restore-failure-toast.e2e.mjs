// The app reopens the last project on load. When that restore fails — the saved blob is
// missing/corrupt, or the cloud row cannot be reached — the failure used to be logged only
// to the console, leaving an empty "Untitled Project" with no explanation. This drives the
// real app through both failure paths and checks the user-visible toast.
//
//   node tests/e2e/restore-failure-toast.e2e.mjs
//   PORT=8831 CDP_PORT=9431 node tests/e2e/restore-failure-toast.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8831);
const CDP_PORT = Number(process.env.CDP_PORT || 9431);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const PASS = [];
const FAIL = [];
function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path.startsWith('/api/')) { res.writeHead(404).end('not found'); return; }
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

const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(URL_PAGE, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1500 });
  await page.waitFor('typeof createNewProject === "function" && !!window.LDV', { timeoutMs: 30000 });

  const toast = () => page.eval(`(() => {
    const t = document.getElementById('tg-toast');
    return { hidden: !t || t.hidden, text: (document.getElementById('tg-toast-text') || {}).textContent || '' };
  })()`);
  const header = () => page.eval(`(document.getElementById('project-name-display').textContent || '').trim()`);

  // Save one local project, then remove its stored blob while every pointer to it stays.
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Restore Test' }]);
  await page.click('#btn-project-new');
  await page.waitFor('document.getElementById("project-name-display").textContent.trim() === "Restore Test"', { timeoutMs: 5000 });
  await page.click('#btn-project-save');
  await page.waitFor(`document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 10000 });
  await page.waitFor(`!!localStorage.getItem('labviewer:lastOpenedProject')`, { timeoutMs: 5000 });
  const saved = await page.eval(`JSON.parse(localStorage.getItem('labviewer:lastOpenedProject'))`);
  check('a local project is saved and remembered as the last opened',
    saved && saved.store === 'local' && !!saved.id, saved);
  await page.eval(`(async () => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(saved.id)}) || { id: ${JSON.stringify(saved.id)} };
    await LDV.deleteProjectBlob(LDV.projectEntryBlobKey(entry));
    return true;
  })()`);

  await page.goto(URL_PAGE, { waitMs: 1800 });
  const localToast = await toast();
  check('a failed local restore says so instead of silently opening a blank project',
    !localToast.hidden && /Could not reopen the last project/i.test(localToast.text), localToast);
  check('the failed local restore explains the missing project',
    /not found in local storage/i.test(localToast.text), localToast.text);
  check('the editor is still usable after the failed restore',
    (await header()) === 'Untitled Project', await header());

  // Cloud row that cannot be fetched (the static test server answers the API with 404).
  await page.eval(`(() => {
    localStorage.setItem('labviewer:lastOpenedProject', JSON.stringify({
      store: 'cloud', id: 'cl_missing_e2e', name: 'Missing Cloud', folderId: null
    }));
    localStorage.setItem('labviewer:currentCloudProjectId', 'cl_missing_e2e');
    return true;
  })()`);
  await page.goto(URL_PAGE, { waitMs: 1800 });
  const cloudToast = await toast();
  check('a failed cloud restore says so instead of silently opening a blank project',
    !cloudToast.hidden && /Could not reopen the last project/i.test(cloudToast.text), cloudToast);
  check('a missing cloud row is still forgotten so it is not retried forever',
    (await page.eval(`localStorage.getItem('labviewer:lastOpenedProject')`)) === null);

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));

  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`);
  if (FAIL.length) console.log('failed: ' + FAIL.join(' | '));

  await browser.close();
  process.exit(FAIL.length ? 1 : 0);
} catch (err) {
  console.error('E2E run failed:', err.message);
  if (browser) await browser.close().catch(() => {});
  process.exit(2);
} finally {
  server.close();
}
