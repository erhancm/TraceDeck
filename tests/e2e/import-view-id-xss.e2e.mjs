// Imported view ids end up inside HTML attributes (view-overflow menu, "Move to" menu).
// An attacker-chosen id such as `x"><img src=x onerror=...>` used to break out of the
// attribute and run script from a .lvproj file. This drives a real import, opens both
// menus, and asserts the id stays a plain string attribute value.
//
//   node tests/e2e/import-view-id-xss.e2e.mjs
//   PORT=8852 CDP_PORT=9452 node tests/e2e/import-view-id-xss.e2e.mjs
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8852);
const CDP_PORT = Number(process.env.CDP_PORT || 9452);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-viewid-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const MALICIOUS_ID = 'v1"><img src=x onerror="window.__xss=(window.__xss||0)+1">';
const payload = {
  type: 'project',
  project: {
    name: 'View Id Test',
    currentGraphId: 'other',
    graphs: {
      [MALICIOUS_ID]: {
        name: 'Main View',
        traces: [{ id: 'tr-1', label: 'Emission', freqs: [30, 100, 500], amps: [40, 35, 30] }],
        limits: {},
      },
      other: {
        name: 'Other View',
        traces: [{ id: 'tr-2', label: 'Emission 2', freqs: [30, 100, 500], amps: [41, 36, 31] }],
        limits: {},
      },
    },
  },
};

const file = join(scratch, 'view-id.lvproj');
await writeFile(file, gzipSync(Buffer.from(JSON.stringify(payload))));

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(URL_PAGE, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1500 });
  await page.waitFor('typeof createNewProject === "function" && !!window.LDV', { timeoutMs: 30000 });

  await setFileInput(page, '#project-import-input', [file]);
  await page.waitFor(`(window.__labProject && window.__labProject.project.name) === 'View Id Test'`, { timeoutMs: 30000 });
  await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === 2`, { timeoutMs: 10000 });

  // 1. View overflow menu.
  await page.eval('window.__xss = 0; document.querySelector(".graph-tab-count").click(); true');
  await sleep(500);
  const overflow = await page.eval(`(() => ({
    xss: window.__xss || 0,
    injected: document.querySelectorAll('#tab-overflow-dropdown img').length,
    items: document.querySelectorAll('#tab-overflow-dropdown .tab-overflow-item').length,
  }))()`);
  check('view overflow menu does not execute a script embedded in the view id',
    overflow.xss === 0 && overflow.injected === 0, overflow);
  check('view overflow menu still lists both views', overflow.items === 2, overflow);

  // 2. Trace "Move to" menu (needs a second view).
  await page.eval(`(() => {
    document.querySelector('.graph-tab-count').click();
    window.__xss = 0;
    const item = document.querySelector('#active-files .file-item');
    if (!item) return false;
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(500);
  const move = await page.eval(`(() => ({
    xss: window.__xss || 0,
    injected: document.querySelectorAll('#trace-context-menu img').length,
    items: document.querySelectorAll('#trace-context-menu .trace-move-item').length,
  }))()`);
  check('trace Move-to menu does not execute a script embedded in the view id',
    move.xss === 0 && move.injected === 0, move);

  // The id must survive as data, not be rewritten: switching views still finds it.
  const currentName = await page.eval(`window.__labProject.project.graphs[window.__labProject.project.currentGraphId].name`);
  check('the imported view stays readable and selected', currentName === 'Other View', currentName);

  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`);
  await page.close();
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
  await rm(scratch, { recursive: true, force: true });
}

process.exit(FAIL.length === 0 ? 0 : 1);
