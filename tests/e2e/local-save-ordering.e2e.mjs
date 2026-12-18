// Overlapping local saves must not let a slow older snapshot commit after a newer one.
//
// The local save serializes the project (worker trace export), writes a staged blob, then
// updates the manifest. Those steps used to be independent per call: if save A took longer
// than a later save B (which started after another edit), B could commit first and A could
// then finish last, overwriting B's newer manifest entry and blob with A's stale snapshot.
// Saves (and the unload/hide flush) for the same slot are now serialized start-to-finish.
//
// This drives the real app: uploads a project, saves it, then holds the first save's blob
// write open while starting a second save after a new edit; the second save must wait and
// the stored project must contain the newer edit. A second phase exercises the visibility
// flush racing a manual save.
//
//   node tests/e2e/local-save-ordering.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8864);
const CDP_PORT = Number(process.env.CDP_PORT || 9464);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-local-save-ordering-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-local-save-ordering-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

async function storedMarkers(page) {
  return page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let markers = [];
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      markers = ((g && g.markers) || []).map(m => m.freq);
    } catch {}
    return { id, entry, markers, keys: await new LDV.IdbBlobStore().listKeys() };
  })()`);
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Local save ordering fixture')))));

const browser = await launch({ port: CDP_PORT, profileDir });
try {
  const page = await browser.newPage('about:blank');
  await page.eval('localStorage.clear()').catch(() => {});
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); true`).catch(() => {});
  await page.cdp.send('Page.navigate', { url: URL_PAGE });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart && !!window.LDV`, { timeoutMs: 60000 });
  await sleep(500);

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
  const initial = await storedMarkers(page);

  // Hold the next blob write open so the first save is guaranteed to finish last unless
  // the whole save/commit is serialized per slot.
  await page.eval(`(() => {
    window.__origWriteProjectBlob = LDV.writeProjectBlob;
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
    autoSaveEnabled = true;
    return true;
  })()`);

  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 111.11, amp: 11.11 });
    markProjectDirty();
    saveCurrentGraphState();
    window.__save1 = { done: false, error: null };
    saveProjectToLocal().then(
      function () { window.__save1.done = true; },
      function (e) { window.__save1.error = String(e && e.message || e); window.__save1.done = true; }
    );
    return true;
  })()`);
  await page.waitFor(`window.__gateStarted === true`, { timeoutMs: 15000 });

  // Edit after save 1's snapshot was taken, then start save 2 while save 1 is held open.
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 185.25, amp: 22.22 });
    markProjectDirty();
    saveCurrentGraphState();
    window.__save2 = { done: false, error: null };
    saveProjectToLocal().then(
      function () { window.__save2.done = true; },
      function (e) { window.__save2.error = String(e && e.message || e); window.__save2.done = true; }
    );
    return true;
  })()`);
  await sleep(250);
  const whileHeld = await page.eval(`({
    writeCalls: window.__writeCalls,
    save2Done: window.__save2.done,
    save1Done: window.__save1.done
  })`);
  check("a newer save waits for the slot's in-flight older save",
    whileHeld.writeCalls === 1 && whileHeld.save2Done === false && whileHeld.save1Done === false,
    JSON.stringify(whileHeld));

  await page.eval(`(() => { window.__release(); return true; })()`);
  await page.waitFor(`window.__save1.done === true && window.__save2.done === true`, { timeoutMs: 30000 });
  await sleep(300);

  const afterBoth = await page.eval(`({ save1: window.__save1, save2: window.__save2 })`);
  const stored = await storedMarkers(page);
  check('both overlapping saves succeed', afterBoth.save1.error === null && afterBoth.save2.error === null, JSON.stringify(afterBoth));
  check('final stored project is the newer snapshot, not overwritten by the slow first save',
    stored.markers.includes(185.25) && stored.markers.includes(111.11), JSON.stringify(stored.markers));
  check('only the newest blob remains after both commits',
    stored.keys.length === 1 && stored.keys[0] === stored.entry.blobKey, JSON.stringify({ keys: stored.keys, blobKey: stored.entry.blobKey }));
  check('the slot kept its id', stored.id === initial.id, JSON.stringify({ before: initial.id, after: stored.id }));

  // Phase 2: the unload/hide flush racing a manual save uses the same slot queue.
  await page.eval(`(() => {
    window.__writeCalls = 0;
    window.__gateNext = true;
    window.__gateStarted = false;
    window.__release = null;
    projectState.currentGraph.markers.push({ freq: 133.31, amp: 13.31 });
    markProjectDirty();
    saveCurrentGraphState();
    window.__manual = { done: false, error: null };
    saveProjectToLocal().then(
      function () { window.__manual.done = true; },
      function (e) { window.__manual.error = String(e && e.message || e); window.__manual.done = true; }
    );
    return true;
  })()`);
  await page.waitFor(`window.__gateStarted === true`, { timeoutMs: 15000 });
  await page.eval(`(() => {
    cancelPendingAutoSave();
    projectState.currentGraph.markers.push({ freq: 277.72, amp: 27.72 });
    markProjectDirty();
    saveCurrentGraphState();
    flushPendingSaveSync();
    return true;
  })()`);
  await sleep(250);
  const flushHeld = await page.eval(`({ writeCalls: window.__writeCalls, manualDone: window.__manual.done })`);
  check("the unload flush waits behind the slot's in-flight manual save",
    flushHeld.writeCalls === 1 && flushHeld.manualDone === false, JSON.stringify(flushHeld));

  await page.eval(`(() => { window.__release(); return true; })()`);
  await page.waitFor(`window.__manual.done === true`, { timeoutMs: 30000 });
  let flushed = null;
  for (let i = 0; i < 40; i++) {
    flushed = await storedMarkers(page);
    if (flushed.markers.includes(277.72)) break;
    await sleep(100);
  }
  await page.eval(`(() => { LDV.writeProjectBlob = window.__origWriteProjectBlob; return true; })()`);
  await sleep(200);
  const finalStored = await storedMarkers(page);
  check('the flushed snapshot commits after the manual save and keeps the newest edit',
    finalStored.markers.includes(277.72) && finalStored.markers.includes(133.31) && finalStored.markers.includes(185.25), JSON.stringify(finalStored.markers));
  check('flush ordering also leaves one current blob', finalStored.keys.length === 1 && finalStored.keys[0] === finalStored.entry.blobKey, JSON.stringify(finalStored.keys));

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('LOCAL_SAVE_ORDERING_JSON ' + JSON.stringify({ projectId: initial.id, afterBoth, finalStored }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
