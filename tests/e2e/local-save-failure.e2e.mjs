// Local save failure + retry:
// - an auto-save whose blob write succeeds but manifest update fails must delete the
//   staged blob, keep the previous slot readable, and expose a visible Retry action;
// - Retry must commit the new blob, update the manifest and remove the old blob;
// - a later boot must reclaim old unreferenced staged blobs without touching recent ones.
//
//   node tests/e2e/local-save-failure.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8863);
const CDP_PORT = Number(process.env.CDP_PORT || 9463);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-local-save-failure-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-local-save-failure-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Local save failure fixture')))));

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

  const projectId = await page.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  const initial = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id);
    return { entry, keys: await new LDV.IdbBlobStore().listKeys() };
  })()`);
  check('initial save stores a staged blob and manifest blobKey',
    initial.entry && typeof initial.entry.blobKey === 'string' && initial.keys.length === 1 && initial.keys[0] === initial.entry.blobKey,
    JSON.stringify(initial));

  await page.eval(`(() => {
    const c = document.getElementById('chk-auto-save');
    c.checked = true;
    c.dispatchEvent(new Event('change'));
    window.__origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'labviewer:myProjects') throw new DOMException('Quota exceeded (simulated)', 'QuotaExceededError');
      return window.__origSetItem.apply(this, arguments);
    };
    return true;
  })()`);

  // Edit → debounced autosave → blob write succeeds, manifest write fails.
  await page.eval(`(() => {
    projectState.currentGraph.markers.push({ freq: 432.1, amp: 66.6 });
    markProjectDirty();
    return true;
  })()`);
  await page.waitFor(`(() => {
    const b = document.getElementById('local-save-error-banner');
    return !!b && !b.hidden;
  })()`, { timeoutMs: 15000 });
  await sleep(150);

  const failed = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const manifest = LDV.readLocalProjectManifest();
    const entry = manifest.find(m => m.id === id);
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let markerInOld = false;
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      markerInOld = !!(g && (g.markers || []).some(m => m.freq === 432.1));
    } catch {}
    const statusEl = document.getElementById('project-status');
    const banner = document.getElementById('local-save-error-banner');
    return {
      dirty: projectDirty,
      entry,
      rev: entry && entry.rev,
      blobKey: entry && entry.blobKey,
      markerInOld,
      keys: await new LDV.IdbBlobStore().listKeys(),
      statusClass: statusEl.className,
      statusText: (statusEl.querySelector('span:last-child') || {}).textContent || '',
      bannerHidden: banner.hidden,
      bannerText: document.getElementById('local-save-error-text').textContent || '',
    };
  })()`);
  check('failed autosave leaves the project dirty', failed.dirty === true, JSON.stringify(failed));
  check('failed autosave shows the error banner', failed.bannerHidden === false && /failed/i.test(failed.bannerText) && /unsaved/i.test(failed.bannerText), failed.bannerText);
  check('failed autosave changes the header status to error', failed.statusClass.indexOf('error') !== -1 && /save failed/i.test(failed.statusText), failed.statusClass + ' / ' + failed.statusText);
  check('failed manifest leaves the previous slot metadata unchanged', failed.rev === initial.entry.rev && failed.blobKey === initial.entry.blobKey, JSON.stringify({ before: initial.entry, after: failed.entry }));
  check('failed manifest does not publish the new bytes', failed.markerInOld === false, String(failed.markerInOld));
  check('failed manifest removes the unreferenced staged blob', failed.keys.length === 1 && failed.keys[0] === initial.entry.blobKey, JSON.stringify(failed.keys));

  await page.eval(`(() => {
    Storage.prototype.setItem = window.__origSetItem;
    document.getElementById('local-save-retry').click();
    return true;
  })()`);
  await page.waitFor(`projectDirty === false &&
    document.getElementById('project-status').className.indexOf('saved') !== -1 &&
    document.getElementById('local-save-error-banner').hidden === true`, { timeoutMs: 15000 });
  await page.waitFor(`(async () => (await new LDV.IdbBlobStore().listKeys()).length === 1)()`, { timeoutMs: 10000 });

  const retried = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id);
    const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    let markerInBlob = false;
    try {
      const d = JSON.parse(raw || '{}');
      const g = d.project && d.project.graphs && d.project.graphs['view-0'];
      markerInBlob = !!(g && (g.markers || []).some(m => m.freq === 432.1));
    } catch {}
    return {
      entry,
      blobKey: entry && entry.blobKey,
      markerInBlob,
      keys: await new LDV.IdbBlobStore().listKeys(),
      bannerHidden: document.getElementById('local-save-error-banner').hidden,
      dirty: projectDirty,
      statusClass: document.getElementById('project-status').className,
    };
  })()`);
  check('Retry commits a new manifest revision and clears the error UI',
    retried.blobKey !== initial.entry.blobKey && retried.entry.rev !== initial.entry.rev &&
    retried.bannerHidden === true && retried.dirty === false && retried.statusClass.indexOf('saved') !== -1,
    JSON.stringify(retried));
  check('Retry persists the marker that the failed autosave could not publish', retried.markerInBlob === true, String(retried.markerInBlob));
  check('Retry removes the previous blob after the manifest commit', retried.keys.length === 1 && retried.keys[0] === retried.blobKey, JSON.stringify(retried.keys));

  // Simulate a tab that died between writing a staged blob and committing its manifest.
  const orphan = await page.eval(`(async () => {
    const id = localStorage.getItem('labviewer:currentProjectId');
    const oldKey = LDV.stagedProjectBlobKey(id, 'orphan_old', Date.now() - 10 * 60 * 1000);
    const recentKey = LDV.stagedProjectBlobKey(id, 'orphan_recent', Date.now() - 30 * 1000);
    await LDV.writeProjectBlob(oldKey, JSON.stringify({ orphan: true }));
    await LDV.writeProjectBlob(recentKey, JSON.stringify({ recent: true }));
    return { oldKey, recentKey, keys: await new LDV.IdbBlobStore().listKeys() };
  })()`);
  check('orphan fixture added two unreferenced staged blobs', orphan.keys.length === 3, JSON.stringify(orphan.keys));

  await page.goto(URL_PAGE, { waitMs: 800 });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart && !!window.LDV`, { timeoutMs: 60000 });
  await page.waitFor(`(async () => {
    const keys = await new LDV.IdbBlobStore().listKeys();
    return !keys.includes(${JSON.stringify(orphan.oldKey)}) && keys.includes(${JSON.stringify(orphan.recentKey)});
  })()`, { timeoutMs: 10000 });
  const swept = await page.eval(`(async () => ({
    keys: await new LDV.IdbBlobStore().listKeys(),
    entry: LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(projectId)}),
  }))()`);
  check('boot sweep deletes old unreferenced staged blobs only',
    !swept.keys.includes(orphan.oldKey) && swept.keys.includes(orphan.recentKey) &&
    swept.keys.includes(swept.entry.blobKey),
    JSON.stringify(swept));

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));
  console.log('LOCAL_SAVE_FAILURE_JSON ' + JSON.stringify({ projectId, failedKeys: failed.keys, retriedKeys: retried.keys, sweptKeys: swept.keys }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  await rm(profileDir, { recursive: true, force: true });
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
