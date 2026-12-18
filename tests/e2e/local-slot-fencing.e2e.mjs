// Deleting or loading a local project must respect saves already in flight for its slot.
//
// A local save writes a staged blob, then commits the manifest entry. Delete used to remove
// the blob and manifest immediately; if a save was in flight, that save then wrote the
// manifest entry back and the deleted project reappeared. Load used to read the manifest and
// blob underneath the in-flight save, showing the old snapshot and immediately conflicting
// with the newer revision the same save committed. Delete and load now fence against the
// slot's write queue.
//
// Drives the real app: holds the first save's blob write open, calls deleteLocalProject (or
// loadProjectFromLocal for the same slot), asserts the call waits, releases the write, then
// checks the final stored state / loaded snapshot.
//
//   node tests/e2e/local-slot-fencing.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8865);
const CDP_PORT = Number(process.env.CDP_PORT || 9465);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-local-slot-fencing-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-local-slot-fencing-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Local slot fencing fixture')))));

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
      window.__writeCalls = 0;
      window.__gateNext = true;
      window.__gateStarted = false;
      window.__release = null;
      LDV.writeProjectBlob = function (prefix, data) {
        const args = arguments;
        window.__writeCalls += 1;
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
  const initialId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);

  // ── Phase 1: delete while a save for the same slot is in flight ──
  await page.eval(`(() => {
    window.__installGate();
    projectState.currentGraph.markers.push({ freq: 111.11, amp: 11.11 });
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
    window.__del = { done: false, error: null };
    Promise.resolve(deleteLocalProject(${JSON.stringify(initialId)})).then(
      function () { window.__del.done = true; },
      function (e) { window.__del.error = String(e && e.message || e); window.__del.done = true; }
    );
    return true;
  })()`);
  await sleep(200);
  const heldDelete = await page.eval(`({
    deleteDone: window.__del.done,
    saveDone: window.__save.done,
    manifest: LDV.readLocalProjectManifest().map(m => m.id)
  })`);
  check('delete waits behind the slot save that is in flight',
    heldDelete.deleteDone === false && heldDelete.saveDone === false, JSON.stringify(heldDelete));
  check('slot is not half-deleted while its save is still finishing',
    heldDelete.manifest.includes(initialId), JSON.stringify(heldDelete.manifest));

  await page.eval(`(() => { window.__release(); return true; })()`);
  await page.waitFor(`window.__save.done === true && window.__del.done === true`, { timeoutMs: 30000 });
  await sleep(300);

  const afterDelete = await page.eval(`(async () => ({
    error: window.__del.error,
    manifest: LDV.readLocalProjectManifest().map(m => m.id),
    keys: await new LDV.IdbBlobStore().listKeys(),
    storedId: localStorage.getItem('labviewer:currentProjectId'),
    editorId: currentLocalProjectId
  }))()`);
  check('delete and the raced save both finish without error',
    afterDelete.error === null, JSON.stringify(afterDelete));
  check('the in-flight save cannot resurrect the deleted slot',
    afterDelete.manifest.length === 0 && afterDelete.editorId === null && afterDelete.storedId === null,
    JSON.stringify(afterDelete));
  check('the deleted slot leaves no blob behind', afterDelete.keys.length === 0, JSON.stringify(afterDelete.keys));

  // ── Phase 2: load while a save for the same slot is in flight ──
  // Save the project again (it is still on screen, now without a slot) to get a fresh slot.
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId') &&
    document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 30000 });
  await sleep(200);
  const slotId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);

  await page.eval(`(() => {
    window.__installGate();
    projectState.currentGraph.markers.push({ freq: 222.22, amp: 22.22 });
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
    window.__load = { done: false, error: null };
    loadProjectFromLocal(${JSON.stringify(slotId)}).then(
      function () { window.__load.done = true; },
      function (e) { window.__load.error = String(e && e.message || e); window.__load.done = true; }
    );
    return true;
  })()`);
  await sleep(200);
  const heldLoad = await page.eval(`({ loadDone: window.__load.done, saveDone: window.__save.done })`);
  check('load waits for the slot save that is in flight before reading',
    heldLoad.loadDone === false && heldLoad.saveDone === false, JSON.stringify(heldLoad));

  await page.eval(`(() => { window.__release(); return true; })()`);
  await page.waitFor(`window.__save.done === true && window.__load.done === true`, { timeoutMs: 30000 });
  await sleep(300);

  const afterLoad = await page.eval(`(() => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === currentLocalProjectId) || {};
    return {
      error: window.__load.error,
      id: currentLocalProjectId,
      markers: (projectState.currentGraph.markers || []).map(m => m.freq),
      conflict: localSaveConflict === true,
      currentRev: currentLocalProjectRev || null,
      manifestRev: entry.rev || null,
      status: document.getElementById('project-status').className
    };
  })()`);
  check('load and the raced save both finish without error', afterLoad.error === null, JSON.stringify(afterLoad));
  check('the loaded project includes the snapshot the in-flight save committed',
    afterLoad.id === slotId && afterLoad.markers.includes(222.22), JSON.stringify(afterLoad));
  check('loaded revision matches the manifest (no self-conflict)',
    afterLoad.conflict === false && !!afterLoad.currentRev && afterLoad.currentRev === afterLoad.manifestRev,
    JSON.stringify(afterLoad));

  await page.eval(`(() => { if (window.__origWriteProjectBlob) LDV.writeProjectBlob = window.__origWriteProjectBlob; return true; })()`);
  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('LOCAL_SLOT_FENCING_JSON ' + JSON.stringify({ initialId, slotId, afterDelete, afterLoad }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
