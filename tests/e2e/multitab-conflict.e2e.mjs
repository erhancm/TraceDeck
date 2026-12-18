// Does a stale tab overwrite a newer save made in another tab?
//
// Two tabs open the same local project. Tab A edits and autosaves. Tab B still holds the
// copy it loaded earlier; its debounced autosave used to write that stale copy over A's
// newer save with no warning. Now every local save stamps a revision token into the
// manifest, and a tab whose token no longer matches refuses to autosave / save silently:
// it shows a conflict banner with reload / save-as-copy / overwrite actions.
//
//   node tests/e2e/multitab-conflict.e2e.mjs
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
const HTTP_PORT = Number(process.env.PORT || 8859);
const CDP_PORT = Number(process.env.CDP_PORT || 9459);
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-multitab-'));
const profileDir = await mkdtemp(join(tmpdir(), 'tracedeck-multitab-profile-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const fixture = join(scratch, 'project.lvproj');
await writeFile(fixture, gzipSync(Buffer.from(JSON.stringify(makeProject('Multi-tab fixture')))));

async function openApp() {
  const page = await browser.newPage('about:blank');
  await page.cdp.send('Page.navigate', { url: URL_PAGE });
  await page.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await sleep(800);
  return page;
}

async function enableAutosave(page) {
  await page.eval(`(() => {
    const c = document.getElementById('chk-auto-save');
    c.checked = true;
    c.dispatchEvent(new Event('change'));
    return true;
  })()`);
}

const manifestEntry = (page, id) => page.eval(`(() => {
  const m = LDV.readLocalProjectManifest().find(e => e.id === ${JSON.stringify(id)});
  return m ? { rev: m.rev || null, name: m.name, updatedAt: m.updatedAt } : null;
})()`);

const blobMarkers = (page, id) => page.eval(`(async () => {
  const entry = LDV.readLocalProjectManifest().find(m => m.id === ${JSON.stringify(id)}) || { id: ${JSON.stringify(id)} };
  const raw = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
  try {
    const d = JSON.parse(raw || '{}');
    const g = d.project && d.project.graphs && d.project.graphs['view-0'];
    return (g && g.markers ? g.markers : []).map(m => m.freq);
  } catch (e) { return null; }
})()`);

const bannerState = (page) => page.eval(`({
  hidden: document.getElementById('local-conflict-banner').hidden,
  text: document.getElementById('local-conflict-banner').textContent.replace(/\\s+/g, ' ').trim(),
  status: document.querySelector('#project-status > span:last-child').textContent,
  statusClass: document.getElementById('project-status').className,
  dirty: projectDirty,
  conflict: typeof localSaveConflict === 'boolean' ? localSaveConflict : null,
})`);

const pushMarker = (page, freq) => page.eval(`(() => {
  projectState.currentGraph.markers.push({ freq: ${freq}, amp: 55.5 });
  markProjectDirty();
  return true;
})()`);

const browser = await launch({ port: CDP_PORT, profileDir });
try {
  // ── Tab A: import, save, autosave a change ─────────────────────────────────
  const a = await openApp();
  await a.eval('localStorage.clear()').catch(() => {});
  await a.cdp.send('Page.navigate', { url: URL_PAGE });
  await a.waitFor(`document.readyState === 'complete' && !!window.emcChart`, { timeoutMs: 60000 });
  await sleep(600);
  await enableAutosave(a);

  await setFileInput(a, '#project-import-input', [fixture]);
  await a.waitFor(`(() => {
    const g = window.__labProject && window.__labProject.project.graphs['view-0'];
    return !!g && g.traces.length === 1;
  })()`, { timeoutMs: 60000 });
  await sleep(300);
  await a.click('#btn-project-save');
  await a.waitFor(`!!localStorage.getItem('labviewer:currentProjectId')`, { timeoutMs: 30000 });
  await sleep(300);

  const projectId = await a.eval(`localStorage.getItem('labviewer:currentProjectId')`);
  const rev0 = (await manifestEntry(a, projectId)).rev;
  check('first save stamps a revision token', !!rev0, JSON.stringify({ projectId, rev0 }));

  // ── Tab B opens the project before tab A's next save (so it will be stale) ──────
  const b = await openApp();
  await b.waitFor(`String(currentLocalProjectId) === ${JSON.stringify(projectId)}`, { timeoutMs: 15000 });
  await enableAutosave(b);
  const bLoaded = await b.eval(`({ id: currentLocalProjectId, rev: currentLocalProjectRev })`);
  check('tab B opens the same project at the current revision',
    bLoaded.id === projectId && bLoaded.rev === rev0, JSON.stringify(bLoaded));

  // Tab A makes a newer save: tab B's open copy is now stale.
  await pushMarker(a, 111.11);
  await sleep(DEBOUNCE_MS + 1500);
  const revA = (await manifestEntry(a, projectId)).rev;
  const markersA = await blobMarkers(a, projectId);
  check('tab A autosave writes its change and advances the revision',
    revA && revA !== rev0 && markersA.includes(111.11), JSON.stringify({ rev0, revA, markersA }));

  // Tab B edits while still holding the stale copy: its autosave must not overwrite A.
  await pushMarker(b, 222.22);
  await sleep(DEBOUNCE_MS + 1500);

  const afterStale = await manifestEntry(b, projectId);
  const markersAfterStale = await blobMarkers(b, projectId);
  const banner = await bannerState(b);
  check('stale autosave does not overwrite the newer save',
    afterStale.rev === revA && markersAfterStale.includes(111.11) && !markersAfterStale.includes(222.22),
    JSON.stringify({ afterStale, markersAfterStale }));
  check('stale tab shows the conflict banner',
    banner.hidden === false && /changed in another tab/.test(banner.text), JSON.stringify(banner));
  check('stale tab status says it is in conflict, not saved',
    banner.conflict === true && banner.dirty === true && /conflict/.test(banner.statusClass) && /changed in another tab/.test(banner.status),
    JSON.stringify(banner));
  if (process.env.SHOT) await b.screenshot(process.env.SHOT);

  // An explicit Save must also ask first, and a "No" must keep the newer version.
  b.queueDialogs([{ accept: false }]);
  await b.click('#btn-project-save');
  await sleep(400);
  const saveDialog = b.dialogs[b.dialogs.length - 1];
  const afterRefusedSave = await manifestEntry(b, projectId);
  const markersAfterRefused = await blobMarkers(b, projectId);
  check('explicit Save warns that another tab saved this project',
    !!saveDialog && saveDialog.type === 'confirm' && /another tab/.test(saveDialog.message || ''),
    JSON.stringify(b.dialogs));
  check('declining the overwrite keeps the newer save',
    afterRefusedSave.rev === revA && !markersAfterRefused.includes(222.22),
    JSON.stringify({ afterRefusedSave, markersAfterRefused }));

  // Reload action: accept the confirm, page B takes A's version and clears the banner.
  b.queueDialogs([{ accept: true }]);
  await b.click('#local-conflict-reload');
  await sleep(900);
  const afterReload = await b.eval(`({
    markers: projectState.currentGraph.markers.map(m => m.freq),
    rev: currentLocalProjectRev,
    dirty: projectDirty,
  })`);
  const bannerAfterReload = await bannerState(b);
  check('reload swaps in the newer version from the other tab',
    afterReload.markers.includes(111.11) && !afterReload.markers.includes(222.22) && afterReload.rev === revA && afterReload.dirty === false,
    JSON.stringify(afterReload));
  check('reload clears the conflict banner and status',
    bannerAfterReload.hidden === true && bannerAfterReload.conflict === false && /saved/.test(bannerAfterReload.status),
    JSON.stringify(bannerAfterReload));

  // After reload, B's autosave is allowed again and advances the revision.
  await pushMarker(b, 333.33);
  await sleep(DEBOUNCE_MS + 1500);
  const revB = (await manifestEntry(b, projectId)).rev;
  const markersB = await blobMarkers(b, projectId);
  check('autosave works again after the reload',
    revB && revB !== revA && markersB.includes(333.33), JSON.stringify({ revA, revB, markersB }));

  // ── Overwrite action ───────────────────────────────────────────────────────
  // Tab A is now stale (B saved 333.33). A edits and autosaves into the conflict state,
  // then explicitly chooses to overwrite.
  await pushMarker(a, 444.44);
  await sleep(DEBOUNCE_MS + 1500);
  const aConflict = await bannerState(a);
  check('tab A notices the newer save too', aConflict.conflict === true && aConflict.hidden === false, JSON.stringify(aConflict));

  a.queueDialogs([{ accept: true }]);
  await a.click('#local-conflict-overwrite');
  await sleep(900);
  const revOver = (await manifestEntry(b, projectId)).rev;
  const markersOver = await blobMarkers(b, projectId);
  const aAfterOverwrite = await bannerState(a);
  check('overwrite writes this tab’s changes and stamps a new revision',
    revOver && revOver !== revB && markersOver.includes(444.44), JSON.stringify({ revB, revOver, markersOver }));
  check('overwrite clears the banner', aAfterOverwrite.hidden === true && aAfterOverwrite.conflict === false, JSON.stringify(aAfterOverwrite));

  // ── Save-as-copy from the banner ───────────────────────────────────────────
  // Tab B is stale again after A's overwrite. The banner's "Save as copy…" must
  // offer a fresh name and must never replace the newer version in the old slot.
  await pushMarker(b, 555.55);
  await sleep(DEBOUNCE_MS + 1500);
  const bConflict = await bannerState(b);
  check('tab B is in conflict again after A\u2019s overwrite',
    bConflict.conflict === true && bConflict.hidden === false, JSON.stringify(bConflict));

  await b.click('#local-conflict-save-as');
  await sleep(500);
  const prefill = await b.eval(`({
    open: document.getElementById('project-modal-overlay').classList.contains('active'),
    name: document.getElementById('save-as-name-input-local').value,
    shown: document.getElementById('save-as-name-input-local').style.display !== 'none',
  })`);
  check('save-as-copy opens the local save dialog with a non-clashing name',
    prefill.open && prefill.shown && prefill.name && prefill.name !== 'Multi-tab fixture',
    JSON.stringify(prefill));

  // Typing the original name on purpose must warn that another tab saved it, and a
  // "No" must leave the newer save alone.
  await b.fill('#save-as-name-input-local', 'Multi-tab fixture');
  b.queueDialogs([{ accept: false }]);
  await b.click('#btn-local-save-here');
  await sleep(500);
  const staleAsDialog = b.dialogs[b.dialogs.length - 1];
  const afterRefusedCopy = await manifestEntry(b, projectId);
  const markersAfterRefusedCopy = await blobMarkers(b, projectId);
  check('save-as onto the stale slot warns about the other tab',
    !!staleAsDialog && /another tab/.test(staleAsDialog.message || ''),
    JSON.stringify(b.dialogs.slice(-2)));
  check('declining that warning keeps the newer save',
    afterRefusedCopy.rev === revOver && markersAfterRefusedCopy.includes(444.44) && !markersAfterRefusedCopy.includes(555.55),
    JSON.stringify({ afterRefusedCopy, markersAfterRefusedCopy }));

  await b.fill('#save-as-name-input-local', prefill.name || 'Multi-tab fixture (copy)');
  await b.click('#btn-local-save-here');
  await sleep(1200);
  const copyState = await b.eval(`({
    id: currentLocalProjectId,
    rev: currentLocalProjectRev,
    name: displayProjectName(),
    manifest: LDV.readLocalProjectManifest().map(m => ({ id: m.id, name: m.name, rev: m.rev || null })),
    markers: projectState.currentGraph.markers.map(m => m.freq),
    dirty: projectDirty,
  })`);
  const afterCopy = await manifestEntry(b, projectId);
  const markersAfterCopy = await blobMarkers(b, projectId);
  const copyMarkers = await blobMarkers(b, copyState.id);
  const bannerAfterCopy = await bannerState(b);
  check('save-as-copy writes a new slot with this tab\u2019s changes',
    copyState.id !== projectId && copyState.manifest.length === 2 &&
    copyState.markers.includes(555.55) && copyMarkers && copyMarkers.includes(555.55) &&
    !copyMarkers.includes(444.44),
    JSON.stringify({ copyState, copyMarkers }));
  check('save-as-copy leaves the newer version in the old slot untouched',
    afterCopy.rev === revOver && markersAfterCopy.includes(444.44) && !markersAfterCopy.includes(555.55),
    JSON.stringify({ afterCopy, markersAfterCopy }));
  check('save-as-copy clears the conflict and makes the copy current',
    bannerAfterCopy.hidden === true && bannerAfterCopy.conflict === false &&
    copyState.name === (prefill.name || '') && /saved/.test(bannerAfterCopy.status),
    JSON.stringify({ bannerAfterCopy, name: copyState.name }));

  check('no uncaught page errors during the run',
    a.errors.length === 0 && b.errors.length === 0,
    JSON.stringify({ a: a.errors.slice(0, 3), b: b.errors.slice(0, 3) }));

  console.log('MULTITAB_CONFLICT_JSON ' + JSON.stringify({ projectId, rev0, revA, revB, revOver }));
} finally {
  await browser.close();
  server.close();
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
  // Chromium is SIGKILLed; its profile directory can take a moment to disappear.
  for (let i = 0; i < 5; i++) {
    const failed = await rm(profileDir, { recursive: true, force: true }).then(() => false).catch(() => true);
    if (!failed) break;
    await sleep(250);
  }
}
console.log(failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
