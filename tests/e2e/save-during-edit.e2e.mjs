// Does an edit made while a save is in flight survive that save?
//
// The local save serialises the project (worker trace export + JSON.stringify), then writes
// the compressed blob to IndexedDB asynchronously. Neither step blocks editing. The write
// completion used to set projectDirty = false and the status to "saved" unconditionally, so
// an edit made after the snapshot was taken was left out of that save and then marked
// saved anyway; the debounced autosave armed by the edit saw a clean project and skipped,
// silently dropping the change.
//
// This drives the real app: saves a project, delays the IndexedDB write to widen the
// window, starts a second save, adds a marker once the write has begun (so the marker is
// provably not in the snapshot), and checks the project stays dirty and a later save
// persists the marker.
//
//   node tests/e2e/save-during-edit.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8862);
const CDP_PORT = Number(process.env.CDP_PORT || 9462);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-save-during-edit-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-save-during-edit-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Save race fixture')))));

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
  // Import marks the project dirty; the first save creates its local slot.
  await page.click('#btn-project-save');
  await page.waitFor(`!!localStorage.getItem('labviewer:currentProjectId') &&
    document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 30000 });
  await sleep(200);
  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);

  // Delay the blob write so an edit can land after the snapshot was taken but before the
  // save finishes. The flag proves what moment the edit happened at.
  await page.eval(`(() => {
    window.__origWriteProjectBlob = LDV.writeProjectBlob;
    window.__writeStarted = 0;
    LDV.writeProjectBlob = function (prefix, data) {
      window.__writeStarted += 1;
      const args = arguments;
      return new Promise(function (resolve, reject) {
        setTimeout(function () {
          window.__origWriteProjectBlob.apply(LDV, args).then(resolve, reject);
        }, 700);
      });
    };
    return true;
  })()`);

  await page.eval(`(() => {
    window.__saveRace = { done: false, error: null };
    saveCurrentGraphState();
    saveProjectToLocal().then(
      function () { window.__saveRace.done = true; },
      function (e) { window.__saveRace.error = String(e && e.message || e); window.__saveRace.done = true; }
    );
    return true;
  })()`);
  await page.waitFor(`window.__writeStarted > 0`, { timeoutMs: 15000 });

  // The snapshot is built; this edit is not in it. It must leave the project dirty.
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 321.09, amp: 54.32 });
    markProjectDirty();
    return true;
  })()`);

  await page.waitFor(`window.__saveRace.done === true`, { timeoutMs: 15000 });
  await sleep(100);

  const afterRace = await page.eval(`(async () => {
    const statusEl = document.getElementById('project-status');
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let inBlob = false;
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      inBlob = !!(g && (g.markers || []).some(m => m.freq === 321.09));
    } catch {}
    return {
      dirty: projectDirty,
      statusClass: statusEl.className,
      statusText: (statusEl.querySelector('span:last-child') || {}).textContent || '',
      inBlob,
      error: window.__saveRace.error,
    };
  })()`);
  check('the racing save succeeded', afterRace.error === null, String(afterRace.error));
  check('marker added after the snapshot was not in that save', afterRace.inBlob === false, JSON.stringify(afterRace));
  check('the project stays dirty after an edit that raced the save', afterRace.dirty === true, JSON.stringify(afterRace));
  check('the status says unsaved, not saved, after that edit', afterRace.statusClass.indexOf('unsaved') !== -1, JSON.stringify(afterRace));

  // A follow-up save (write no longer delayed) must persist the marker and clear dirty.
  await page.eval(`(() => { LDV.writeProjectBlob = window.__origWriteProjectBlob; return true; })()`);
  await page.click('#btn-project-save');
  await page.waitFor(`projectDirty === false &&
    document.getElementById('project-status').className.indexOf('saved') !== -1`, { timeoutMs: 15000 });
  const afterNext = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let inBlob = false;
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      inBlob = !!(g && (g.markers || []).some(m => m.freq === 321.09));
    } catch {}
    return { inBlob, dirty: projectDirty, id: localStorage.getItem('labviewer:currentProjectId') };
  })()`);
  check('the next save persists the marker', afterNext.inBlob === true, JSON.stringify(afterNext));
  check('the project ends clean on the same slot', afterNext.dirty === false && afterNext.id === projectId, JSON.stringify(afterNext));

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('SAVE_DURING_EDIT_JSON ' + JSON.stringify({ projectId, afterRace, afterNext }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
