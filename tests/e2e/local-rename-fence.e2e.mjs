// Renaming a local project must not be undone by a save already in flight for its slot.
//
// A local save captures the project name when it starts and commits that name to the
// manifest (and adopts it into the header) when it finishes. Rename used to write the
// manifest straight away; the in-flight save then committed the old name over it and
// adoptProjectName() put the old label back in the header. Rename now runs on the slot's
// write queue, after any pending save, so the new name is the last word.
//
// Drives the real app: holds the save's blob write open, starts a rename while the save
// waits, asserts the rename is queued, releases the write, then checks the manifest,
// header, last-opened record, and a reload of the slot.
//
//   node tests/e2e/local-rename-fence.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8866);
const CDP_PORT = Number(process.env.CDP_PORT || 9466);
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
          traces: [{ id: 'trace-0', label: 'Trace 1', borderColor: '#2563eb', hidden: false, freqs: [30, 100, 500, 1000], amps: [20, 30, 25, 18] }],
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-local-rename-fence-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-local-rename-fence-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const ORIGINAL_NAME = 'Local rename fixture';
const NEW_NAME = 'Renamed while saving';
const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject(ORIGINAL_NAME)))));

const browser = await launch({ port: CDP_PORT, profileDir });
try {
  const page = await browser.newPage('about:blank');
  await page.eval('localStorage.clear()').catch(() => {});
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); true`).catch(() => {});
  await page.cdp.send('Page.navigate', { url: URL_PAGE });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart && !!window.LDV`, { timeoutMs: 60000 });
  await sleep(500);

  await page.eval(`(() => {
    window.__installGate = function () {
      if (!window.__origWriteProjectBlob) window.__origWriteProjectBlob = LDV.writeProjectBlob;
      window.__gateNext = true;
      window.__gateStarted = false;
      window.__release = null;
      LDV.writeProjectBlob = function (prefix, data) {
        const args = arguments;
        if (window.__gateNext) {
          window.__gateNext = false;
          window.__gateStarted = true;
          return new Promise(function (resolve, reject) {
            window.__release = function () {
              window.__origWriteProjectBlob.apply(LDV, args).then(resolve, reject);
            };
          });
        }
        return window.__origWriteProjectBlob.apply(LDV, args);
      };
    };
    return true;
  })()`);

  await setFileInput(page, '#project-import-input', [fixture]);
  await page.waitFor(`(() => {
    const g = projectState && projectState.project && projectState.project.graphs['view-0'];
    return !!g && g.traces.length === 1;
  })()`, { timeoutMs: 60000 });
  await sleep(300);
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId') &&
    document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 30000 });
  await sleep(200);
  const slotId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);

  // ── Hold a save for this slot at its blob write, then rename underneath it ──
  await page.eval(`(() => {
    window.__installGate();
    projectState.currentGraph.markers.push({ freq: 333.33, amp: 33.33 });
    markProjectDirty();
    saveCurrentGraphState();
    window.__save = { done: false, error: null };
    saveProjectToLocal().then(
      function () { window.__save.done = true; },
      function (e) { window.__save.error = String(e && e.message || e); window.__save.done = true; }
    );
    return true;
  })()`);
  await page.waitFor(`window.__gateStarted === true`, { timeoutMs: 15000 });

  await page.eval(`(() => {
    window.__origPrompt = window.prompt;
    window.prompt = function () { return ${JSON.stringify(NEW_NAME)}; };
    const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(slotId)});
    window.__ren = { done: false, error: null };
    Promise.resolve(renameLocalProject(entry)).then(
      function () { window.__ren.done = true; },
      function (e) { window.__ren.error = String(e && e.message || e); window.__ren.done = true; }
    );
    return true;
  })()`);
  await sleep(200);
  const held = await page.eval(`({
    renameDone: window.__ren.done,
    saveDone: window.__save.done,
    entryName: (LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(slotId)}) || {}).name || null,
    projectName: projectState.project.name,
    header: (document.getElementById('project-name-display') || {}).textContent || ''
  })`);
  check('rename waits behind the slot save that is in flight',
    held.renameDone === false && held.saveDone === false, JSON.stringify(held));
  check('the in-flight save has not yet committed the name',
    held.entryName === ORIGINAL_NAME && held.projectName === ORIGINAL_NAME && held.header === ORIGINAL_NAME,
    JSON.stringify(held));

  await page.eval(`(() => { window.__release(); return true; })()`);
  await page.waitFor(`window.__save.done === true && window.__ren.done === true`, { timeoutMs: 30000 });
  await sleep(300);

  const after = await page.eval(`(() => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(slotId)}) || {};
    const last = LDV.readLastOpenedProject() || {};
    return {
      saveError: window.__save.error,
      renameError: window.__ren.error,
      entryName: entry.name || null,
      projectName: projectState.project.name,
      header: (document.getElementById('project-name-display') || {}).textContent || '',
      lastOpenedName: last.name || null,
      markers: (projectState.currentGraph.markers || []).map(m => m.freq),
      manifestCount: LDV.readLocalProjectManifest().length
    };
  })()`);
  check('save and rename both finish without error',
    after.saveError === null && after.renameError === null, JSON.stringify(after));
  check('the in-flight save cannot overwrite the rename in the manifest',
    after.entryName === NEW_NAME, JSON.stringify(after));
  check('the header and open project keep the new name',
    after.projectName === NEW_NAME && after.header === NEW_NAME, JSON.stringify(after));
  check('the last-opened record carries the new name',
    after.lastOpenedName === NEW_NAME, JSON.stringify(after));
  check('the save still committed its data (marker kept)',
    after.markers.includes(333.33), JSON.stringify(after));
  check('no duplicate manifest entry was created', after.manifestCount === 1, JSON.stringify(after));

  // A later load of the slot must come back under the renamed label.
  await page.eval(`(() => {
    window.__load = { done: false, error: null };
    loadProjectFromLocal(${JSON.stringify(slotId)}).then(
      function () { window.__load.done = true; },
      function (e) { window.__load.error = String(e && e.message || e); window.__load.done = true; }
    );
    return true;
  })()`);
  await page.waitFor(`window.__load.done === true`, { timeoutMs: 30000 });
  await sleep(200);
  const reloaded = await page.eval(`({
    error: window.__load.error,
    projectName: projectState.project.name,
    header: (document.getElementById('project-name-display') || {}).textContent || ''
  })`);
  check('the renamed slot reloads under the new name',
    reloaded.error === null && reloaded.projectName === NEW_NAME && reloaded.header === NEW_NAME,
    JSON.stringify(reloaded));

  await page.eval(`(() => { if (window.__origWriteProjectBlob) LDV.writeProjectBlob = window.__origWriteProjectBlob; if (window.__origPrompt) window.prompt = window.__origPrompt; return true; })()`);
  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('LOCAL_RENAME_FENCE_JSON ' + JSON.stringify({ slotId, held, after, reloaded }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
