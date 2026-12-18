// Does a pending debounced autosave resurrect a deleted local project?
//
// markProjectDirty() arms a 3 s timer whose callback calls saveProjectToLocal(). That call
// creates a brand-new local slot when the editor has no slot id (currentLocalProjectId is
// null). Deleting the project that is currently open clears the id but never cancels the
// timer, so the delete is undone seconds later: the project silently reappears in the
// browser list under the same name and a new id.
//
// The harness imports a small project, saves it to a local slot, turns autosave on, makes an
// edit (arming the timer), deletes the project, then waits past the debounce window and
// asserts the list is still empty. A second pass proves ordinary autosave still updates the
// open project's own slot.
//
//   node tests/e2e/autosave-delete.e2e.mjs
//
// Env: PAGE, PORT, CDP_PORT, CHROME_PATH
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PAGE = process.env.PAGE || 'graph_viewer.html';
const HTTP_PORT = Number(process.env.PORT || 8857);
const CDP_PORT = Number(process.env.CDP_PORT || 9457);
const DEBOUNCE_MS = 3000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function makeProject(name) {
  const freqs = [30, 100, 500, 1000];
  const amps = [20, 30, 25, 18];
  return {
    type: 'project',
    version: 4,
    createdAt: new Date().toISOString(),
    theme: 'dark',
    project: {
      name,
      currentGraphId: 'view-0',
      graphs: {
        'view-0': {
          id: 'view-0',
          name: 'View 1',
          traces: [{ id: 'trace-0', label: 'Trace 1', borderColor: '#2563eb', hidden: false, freqs, amps }],
          limits: {},
          markers: [],
          zoomWindows: [],
          doc: {},
          axis: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
        },
      },
      euts: {},
      modes: {},
      tests: {},
      runs: {},
      sharedFieldKeys: [],
      sharedDoc: {},
      showManualMarkers: true,
      defaultViewport: { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 },
    },
  };
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? PAGE : path);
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
const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/${PAGE}`;
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-autosave-delete-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-autosave-delete-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Autosave delete fixture')))));
const keepFixture = join(scratch, 'keep.lvproj');
await writeFile(keepFixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Autosave keep fixture')))));

async function importProject(page, file = fixture) {
  await setFileInput(page, '#project-import-input', [file]);
  await page.waitFor(`(() => {
    const g = window.__labProject && window.__labProject.project.graphs['view-0'];
    return !!g && g.traces.length === 1;
  })()`, { timeoutMs: 60000 });
  await sleep(300);
}

const browser = await launch({ port: CDP_PORT, profileDir });
try {
  const page = await browser.newPage('about:blank');
  await page.eval('localStorage.clear()').catch(() => {});
  await page.cdp.send('Page.navigate', { url: URL_PAGE });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await sleep(500);

  await page.eval(`(() => {
    const c = document.getElementById('chk-auto-save');
    c.checked = true;
    c.dispatchEvent(new Event('change'));
    return true;
  })()`);

  // ── Scenario: delete the open project while its autosave timer is armed ──
  await importProject(page);
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 30000 });
  await sleep(200);
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  const listed = await page.eval(`LDV.readLocalProjectManifest().map(m => ({ id: m.id, name: m.name }))`);
  check('project saved to one local slot', listed.length === 1 && listed[0].id === projectId, JSON.stringify(listed));

  // Edit → arms the 3 s debounce timer.
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 123.45, amp: 67.89 });
    markProjectDirty();
    return projectDirty === true;
  })()`);

  await page.eval(`deleteLocalProject(${JSON.stringify(projectId)})`);
  await sleep(100);
  const afterDelete = await page.eval(`({
    manifest: LDV.readLocalProjectManifest().map(m => ({ id: m.id, name: m.name })),
    currentId: localStorage.getItem('labviewer:currentProjectId'),
  })`);
  check('project is gone from the local list right after delete', afterDelete.manifest.length === 0, JSON.stringify(afterDelete.manifest));
  check('editor has no local slot after deleting the open project', afterDelete.currentId === null, JSON.stringify(afterDelete.currentId));

  // Wait past the debounce window.
  await sleep(DEBOUNCE_MS + 1200);

  const afterWindow = await page.eval(`(async () => {
    const manifest = LDV.readLocalProjectManifest().map(m => ({ id: m.id, name: m.name }));
    return {
      manifest,
      currentId: localStorage.getItem('labviewer:currentProjectId'),
      dirty: projectDirty,
    };
  })()`);
  check('deleted project is not resurrected by the pending autosave',
    afterWindow.manifest.length === 0,
    JSON.stringify(afterWindow.manifest));
  check('pending autosave did not mint a new local slot id', afterWindow.currentId === null, JSON.stringify(afterWindow.currentId));

  // ── Regression: ordinary autosave still refreshes the open project's own slot ──
  await importProject(page, keepFixture);
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 30000 });
  await sleep(200);
  const secondId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  const before = await page.eval(`LDV.readLocalProjectManifest().length`);
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 222.22, amp: 44.44 });
    markProjectDirty();
    return true;
  })()`);
  await sleep(DEBOUNCE_MS + 1500);
  const autoSaved = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let found = false;
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      found = !!(g && (g.markers || []).some((m) => m.freq === 222.22));
    } catch {}
    return { found, count: LDV.readLocalProjectManifest().length, id };
  })()`);
  check('autosave still writes the open project to its own slot',
    autoSaved.found && autoSaved.count === 1 && autoSaved.id === secondId,
    JSON.stringify(autoSaved));
  check('list held one slot before the edit', before === 1, String(before));
  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('AUTOSAVE_DELETE_JSON ' + JSON.stringify({ projectId, afterWindow, autoSaved }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
