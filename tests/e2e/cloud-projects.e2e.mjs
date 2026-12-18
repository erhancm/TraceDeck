// End-to-end verification of TraceDeck's cloud project rows and their folder workflow, driven
// through the real UI (buttons, prompts, confirms, the ⋯ menu) against a real Worker with its D1
// folder store.
//
//   cd server && npx wrangler d1 migrations apply lab-data-viewer-db --local --persist-to .wrangler-state
//   cd server && npx wrangler dev --port 8799 --local --persist-to .wrangler-state --var RATE_LIMIT_PER_MIN:0
//   node tests/e2e/cloud-projects.e2e.mjs http://localhost:8799
//
// What it proves, all from observable facts (the Worker's own rows, localStorage/IndexedDB the
// app wrote, and the modal's DOM):
//   · a row shows only Load/Open plus ⋯; rename/copy/move/delete live in the menu, which opens
//     inside the viewport and closes on Escape or a click away
//   · the folder browser is the destination picker for Move: "Move here" is inert in the folder
//     the project already lives in, and Cancel writes nothing
//   · PATCH /api/v2/projects/:id/move relabels the row and keeps the project loadable by id;
//     the open project's save folder and MRU entry follow it (otherwise the next Cloud Save
//     writes the old folder back onto the row)
//   · Copy writes a loadable second project with its own id, Rename relabels the row, Delete
//     removes it, and the duplicate-name guard applies to a move
//   · This Device rows use the same menu, against the local manifest
import { launch, sleep } from './cdp.mjs';

const BASE = process.argv[2] || 'http://localhost:8799';
const PORT = 9447;
const USER = 'cloud-move-e2e@example.com';
const PASS = [];
const FAIL = [];

function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

const HELPERS = `
window.__e2e = {
  ready: () => typeof cloudMoveHere === 'function' && typeof startCloudMove === 'function'
    && typeof renderCloudBrowser === 'function' && typeof createNewProject === 'function',
  api: async (path, opts) => {
    const r = await fetch(path, Object.assign({
      credentials: 'include', headers: { 'x-dev-user': ${JSON.stringify(USER)} }
    }, opts || {}));
    let body = null;
    try { body = await r.json(); } catch (e) {}
    return { status: r.status, body: body };
  },
  listNames: async (folderId) => {
    const r = await __e2e.api('/api/v2/projects' + (folderId ? '?folder=' + encodeURIComponent(folderId) : ''));
    return ((r.body && r.body.projects) || []).map(p => p.name);
  },
  listIds: async (folderId) => {
    const r = await __e2e.api('/api/v2/projects' + (folderId ? '?folder=' + encodeURIComponent(folderId) : ''));
    return ((r.body && r.body.projects) || []).map(p => ({ id: p.id, name: p.name, folder: p.folder_id || null }));
  },
  folderMap: async () => {
    const r = await __e2e.api('/api/v2/folders');
    const flat = {};
    const walk = (nodes) => (nodes || []).forEach(n => { flat[n.name] = n; walk(n.children); });
    walk(r.body && r.body.folders);
    return flat;
  },
  rowNames: () => [...document.querySelectorAll('#cloud-browser-list .proj-list-item:not(.folder-item) .proj-name')].map(e => e.textContent),
  folderNames: () => [...document.querySelectorAll('#cloud-browser-list .folder-item .proj-name')].map(e => e.textContent),
  banner: () => {
    const b = document.getElementById('cloud-move-banner');
    const t = document.getElementById('cloud-move-text');
    const m = document.getElementById('btn-cloud-move-here');
    return { visible: !!b && getComputedStyle(b).display !== 'none', text: t ? t.textContent : '', moveDisabled: !!(m && m.disabled) };
  },
  openFolder: (name) => {
    const row = [...document.querySelectorAll('#cloud-browser-list .folder-item')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    if (!row) return 'no-folder';
    row.querySelector('[data-action="open"]').click();
    return 'ok';
  },
  rowActions: (name) => {
    const row = [...document.querySelectorAll('#cloud-browser-list .proj-list-item:not(.folder-item)')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    return row ? [...row.querySelectorAll('[data-action]')].map(b => b.dataset.action) : 'no-row';
  },
  folderActions: (name) => {
    const row = [...document.querySelectorAll('#cloud-browser-list .folder-item')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    return row ? [...row.querySelectorAll('[data-action]')].map(b => b.dataset.action) : 'no-folder';
  },
  menuOpen: () => document.getElementById('row-action-menu').classList.contains('open'),
  menuItems: () => [...document.querySelectorAll('#row-action-menu button')].map(b => b.textContent),
  menuBox: () => {
    const r = document.getElementById('row-action-menu').getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, viewportW: window.innerWidth, viewportH: window.innerHeight };
  },
  openMenu: (name, folder) => {
    const sel = folder ? '#cloud-browser-list .folder-item' : '#cloud-browser-list .proj-list-item:not(.folder-item)';
    const row = [...document.querySelectorAll(sel)]
      .find(el => el.querySelector('.proj-name').textContent === name);
    if (!row) return 'no-row';
    const b = row.querySelector('[data-action="menu"]');
    if (!b) return 'no-menu-button';
    b.click();
    return 'ok';
  },
  clickMenuItem: (label) => {
    const b = [...document.querySelectorAll('#row-action-menu button')].find(x => x.textContent === label);
    if (!b) return 'no-item:' + label;
    b.click();
    return 'ok';
  },
  localRowActions: (name) => {
    const row = [...document.querySelectorAll('#local-browser-list .proj-list-item:not(.folder-item)')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    return row ? [...row.querySelectorAll('[data-action]')].map(b => b.dataset.action) : 'no-row';
  },
  openLocalMenu: (name) => {
    const row = [...document.querySelectorAll('#local-browser-list .proj-list-item:not(.folder-item)')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    if (!row) return 'no-row';
    const b = row.querySelector('[data-action="menu"]');
    if (!b) return 'no-menu-button';
    b.click();
    return 'ok';
  },
  openLocalFolderMenu: (name) => {
    const row = [...document.querySelectorAll('#local-browser-list .folder-item')]
      .find(el => el.querySelector('.proj-name').textContent === name);
    if (!row) return 'no-row';
    const b = row.querySelector('[data-action="menu"]');
    if (!b) return 'no-menu-button';
    b.click();
    return 'ok';
  },
  projectLoads: async (id) => {
    try {
      const data = await LDV.loadProjectFromCloud(id, shareGetConfig());
      return !!(data && data.project && data.project.graphs && Object.keys(data.project.graphs).length);
    } catch (e) { return 'error:' + e.message; }
  },
  closeMenuByClickAway: () => {
    document.getElementById('cloud-search-input').click();
    return true;
  },
  escape: () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  },
  trail: () => [...document.querySelectorAll('#cloud-breadcrumb .crumb')].map(e => e.textContent),
  goRoot: () => {
    const c = document.querySelector('#cloud-breadcrumb .crumb[data-folder-id=""]');
    if (!c) return 'no-crumb';
    c.click();
    return 'ok';
  },
  currentCloudFolder: () => localStorage.getItem('labviewer:currentCloudFolderId'),
  currentCloudProject: () => localStorage.getItem('labviewer:currentCloudProjectId'),
  recentFolderOf: (id) => {
    const e = LDV.readRecentProjects().find(r => r.id === id);
    return e ? (e.folderId || null) : 'missing';
  },
  header: () => (document.getElementById('project-name-display').textContent || '').trim(),
  closeModal: () => { document.getElementById('btn-proj-modal-close').click(); return true; }
};
true;
`;

async function main() {
  const browser = await launch({ port: PORT });
  const page = await browser.newPage();
  page.dialogAction = 'accept';

  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`${BASE}/`, { waitMs: 1500 });
  await page.eval(HELPERS);
  await page.fill('#share-dev-user', USER);

  // Fresh store for this user: folders cascade their projects to root, so delete both.
  const wipe = async () => {
    await page.eval(`(async () => {
      const folders = await window.__e2e.folderMap();
      for (const f of Object.values(folders)) {
        if (!f.parent_id) await window.__e2e.api('/api/v2/folders/' + f.id, { method: 'DELETE' });
      }
      const list = await window.__e2e.api('/api/v2/projects');
      for (const p of ((list.body && list.body.projects) || [])) {
        await window.__e2e.api('/api/v2/projects/' + p.id, { method: 'DELETE' });
      }
      return true;
    })()`);
  };
  await wipe();
  await page.eval(`localStorage.clear(); true`);
  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await page.eval(HELPERS);
  await page.fill('#share-dev-user', USER);

  check('app booted with the move helpers wired', await page.eval('window.__e2e.ready()'));

  const openModal = () => page.waitFor(`document.getElementById('project-modal-overlay').classList.contains('active')`);
  const folderMap = () => page.eval('(async () => await window.__e2e.folderMap())()');
  const listNames = (id) => page.eval(`(async () => await window.__e2e.listNames(${id ? JSON.stringify(id) : 'null'}))()`);
  const listIds = (id) => page.eval(`(async () => await window.__e2e.listIds(${id ? JSON.stringify(id) : 'null'}))()`);
  const rowNames = () => page.eval('window.__e2e.rowNames()');
  const banner = () => page.eval('window.__e2e.banner()');
  const rowActions = (name) => page.eval(`window.__e2e.rowActions(${JSON.stringify(name)})`);
  const folderActions = (name) => page.eval(`window.__e2e.folderActions(${JSON.stringify(name)})`);
  const menuItems = () => page.eval('window.__e2e.menuItems()');
  const menuOpen = () => page.eval('window.__e2e.menuOpen()');
  const menuBox = () => page.eval('window.__e2e.menuBox()');
  const openMenu = async (name, folder) => {
    const r = await page.eval(`window.__e2e.openMenu(${JSON.stringify(name)}, ${folder ? 'true' : 'false'})`);
    if (r !== 'ok') throw new Error('openMenu(' + name + '): ' + r);
    await page.waitFor('window.__e2e.menuOpen()');
  };
  const clickMenuItem = async (label) => {
    const r = await page.eval(`window.__e2e.clickMenuItem(${JSON.stringify(label)})`);
    if (r !== 'ok') throw new Error('clickMenuItem: ' + r);
  };
  const menuAction = async (name, label) => { await openMenu(name, false); await clickMenuItem(label); };
  const openLocalMenu = async (name) => {
    const r = await page.eval(`window.__e2e.openLocalMenu(${JSON.stringify(name)})`);
    if (r !== 'ok') throw new Error('openLocalMenu(' + name + '): ' + r);
    await page.waitFor('window.__e2e.menuOpen()');
  };
  // A cloud folder navigation is async and empties the list to "Loading…" first, so the
  // breadcrumb is the settled signal — a wait on the list would pass mid-navigation.
  const atFolder = (label) => page.waitFor(
    `window.__e2e.trail().slice(-1)[0] === ${JSON.stringify(label)}`
    + ` && !/Loading/.test(document.getElementById('cloud-browser-list').textContent)`);
  const openFolder = async (name) => {
    await page.waitFor(`window.__e2e.folderNames().includes(${JSON.stringify(name)})`);
    const r = await page.eval(`window.__e2e.openFolder(${JSON.stringify(name)})`);
    if (r !== 'ok') throw new Error('openFolder(' + name + '): ' + r);
    await atFolder(name);
  };
  const goRoot = async () => {
    await page.waitFor(`!!document.querySelector('#cloud-breadcrumb .crumb[data-folder-id=""]')`);
    const r = await page.eval('window.__e2e.goRoot()');
    if (r !== 'ok') throw new Error('goRoot: ' + r);
    await atFolder('📁 Root');
  };

  // ── A. Save a project to the cloud root ─────────────────────────────────────
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.waitFor(`document.querySelectorAll('#cloud-breadcrumb .crumb').length > 0`);
  await page.fill('#save-as-name-input', 'Alpha');
  page.queueDialogs([{ accept: true }]); // the "Saved … to the cloud." alert
  await page.click('#btn-cloud-save-here');
  await page.waitFor('window.__e2e.header() === "Alpha"');
  await page.waitFor(`(async () => (await window.__e2e.listNames(null)).includes('Alpha'))()`);
  const alphaId = (await listIds(null)).find(p => p.name === 'Alpha').id;
  check('a cloud Save As files the project at the root', JSON.stringify(await listNames(null)) === '["Alpha"]', await listNames(null));

  // ── B. Create Archive (and a nested Deep) through the modal ─────────────────
  page.queueDialogs([{ accept: true, text: 'Archive' }]);
  await page.click('#btn-cloud-new-folder');
  await page.waitFor(`window.__e2e.folderNames().includes('Archive')`);
  await openFolder('Archive');
  page.queueDialogs([{ accept: true, text: 'Deep' }]);
  await page.click('#btn-cloud-new-folder');
  await page.waitFor(`window.__e2e.folderNames().includes('Deep')`);
  const folders = await folderMap();
  const archiveId = folders.Archive && folders.Archive.id;
  const deepId = folders.Deep && folders.Deep.id;
  check('both folders exist under the caller', !!archiveId && !!deepId
    && folders.Deep.parent_id === folders.Archive.id, folders);

  // ── C. Rows fold their secondary actions into a ⋯ menu ──────────────────────
  await goRoot();
  await page.waitFor(`window.__e2e.rowNames().includes('Alpha')`);
  check('a project row shows only Load and ⋯, not rename/delete',
    JSON.stringify(await rowActions('Alpha')) === '["load","menu"]', await rowActions('Alpha'));
  check('a folder row shows only Open and ⋯',
    JSON.stringify(await folderActions('Archive')) === '["open","menu"]', await folderActions('Archive'));

  await openMenu('Alpha', false);
  check('the ⋯ menu holds rename, copy, move and delete',
    JSON.stringify(await menuItems()) === '["Rename…","Copy","Move to folder…","Delete"]', await menuItems());
  const box = await menuBox();
  check('the menu opens on screen, inside the viewport',
    box.top >= 0 && box.bottom <= box.viewportH && box.left >= 0 && box.right <= box.viewportW, box);
  await page.eval('window.__e2e.escape()');
  check('Escape closes the menu', (await menuOpen()) === false);
  await openMenu('Alpha', false);
  await page.eval('window.__e2e.closeMenuByClickAway()');
  check('a click away closes the menu', (await menuOpen()) === false);
  await openMenu('Archive', true);
  check('a folder menu offers only rename and delete',
    JSON.stringify(await menuItems()) === '["Rename…","Delete"]', await menuItems());
  await page.eval('window.__e2e.escape()');

  await menuAction('Alpha', 'Move to folder…');
  const atRoot = await banner();
  check('picking Move shows the destination banner', atRoot.visible === true, atRoot);
  check('moving into the folder it already lives in is refused, not written',
    atRoot.moveDisabled === true && /already lives/.test(atRoot.text), atRoot);

  // ── D. Following the breadcrumb retargets the banner ────────────────────────
  await openFolder('Archive');
  const inArchive = await banner();
  check('opening a folder retargets the banner to it',
    inArchive.visible === true && inArchive.moveDisabled === false && /Archive/.test(inArchive.text), inArchive);
  await openFolder('Deep');
  const inDeep = await banner();
  check('the banner names the full destination path', /Archive \/ Deep/.test(inDeep.text), inDeep);

  // ── E. Cancel writes nothing ────────────────────────────────────────────────
  await page.click('#btn-cloud-move-cancel');
  const cancelled = await banner();
  check('Cancel hides the banner and leaves the project where it was',
    cancelled.visible === false && JSON.stringify(await listNames(null)) === '["Alpha"]', { cancelled, root: await listNames(null) });

  // ── F. The move itself ──────────────────────────────────────────────────────
  await goRoot();
  await page.waitFor(`window.__e2e.rowNames().includes('Alpha')`);
  await menuAction('Alpha', 'Move to folder…');
  await openFolder('Archive');
  await page.waitFor(`window.__e2e.banner().moveDisabled === false`);
  page.queueDialogs([{ accept: true }]); // the "Moved …" alert
  await page.click('#btn-cloud-move-here');
  await page.waitFor(`(async () => (await window.__e2e.listNames(${JSON.stringify(archiveId)})).includes('Alpha'))()`);

  const rootAfter = await listNames(null);
  const archiveAfter = await listNames(archiveId);
  check('the row leaves the root and appears in the destination folder',
    !rootAfter.includes('Alpha') && archiveAfter.includes('Alpha'), { root: rootAfter, archive: archiveAfter });
  check('the project keeps its id, so it is still the same project',
    (await listIds(archiveId)).some(p => p.id === alphaId && p.name === 'Alpha'), await listIds(archiveId));
  check('the banner clears once the move is done', (await banner()).visible === false);
  const afterMove = await banner();
  check('the moved project is listed in the destination folder',
    (await rowNames()).includes('Alpha') && afterMove.visible === false, { rows: await rowNames(), afterMove });

  // ── G. The open project follows its row ─────────────────────────────────────
  check('the open project\'s own save folder follows the move (localStorage)',
    (await page.eval('window.__e2e.currentCloudFolder()')) === archiveId,
    { stored: await page.eval('window.__e2e.currentCloudFolder()'), archiveId });
  check('the MRU entry carries the new folder too',
    (await page.eval(`window.__e2e.recentFolderOf(${JSON.stringify(alphaId)})`)) === archiveId);

  // ── H. A plain Cloud Save must not write the old folder back ────────────────
  await page.eval('window.__e2e.closeModal()');
  await sleep(300);
  page.queueDialogs([{ accept: true }]);
  await page.click('#btn-cloud-save');
  await sleep(1500);
  const afterSave = await listIds(archiveId);
  check('Cloud Save in place keeps the moved project in its new folder',
    afterSave.some(p => p.id === alphaId), { archive: afterSave, root: await listNames(null) });

  // ── I. Move again, this time to a nested folder ─────────────────────────────
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await atFolder('Archive'); // Save As starts at the project's own folder
  await page.waitFor(`window.__e2e.rowNames().includes('Alpha')`);
  await menuAction('Alpha', 'Move to folder…');
  await openFolder('Deep');
  await page.waitFor(`window.__e2e.banner().moveDisabled === false`);
  page.queueDialogs([{ accept: true }]);
  await page.click('#btn-cloud-move-here');
  await page.waitFor(`(async () => (await window.__e2e.listNames(${JSON.stringify(deepId)})).includes('Alpha'))()`);
  check('a nested folder is a valid destination',
    (await listNames(deepId)).includes('Alpha') && !(await listNames(archiveId)).includes('Alpha'),
    { deep: await listNames(deepId), archive: await listNames(archiveId) });

  // ── J. Another project with the same name may not be moved on top of it ────
  // A second "Alpha" is created at the root (allowed: names are per folder), then the
  // project in Deep is asked to move there — the guard must refuse it.
  await goRoot();
  await page.fill('#save-as-name-input', 'Alpha');
  page.queueDialogs([{ accept: true }]);
  await page.click('#btn-cloud-save-here');
  await page.waitFor(`(async () => (await window.__e2e.listNames(null)).includes('Alpha'))()`);
  await openFolder('Archive');
  await openFolder('Deep');
  await page.waitFor(`window.__e2e.rowNames().includes('Alpha')`);
  await menuAction('Alpha', 'Move to folder…');
  await goRoot();
  await page.waitFor(`window.__e2e.banner().moveDisabled === false`);
  page.queueDialogs([{ accept: true }]); // the refusal alert
  await page.click('#btn-cloud-move-here');
  await sleep(1200);
  check('a name already used in the destination folder refuses the move',
    (await listNames(deepId)).includes('Alpha') && (await listNames(null)).includes('Alpha'),
    { deep: await listNames(deepId), root: await listNames(null) });
  check('the refused move leaves its picker up so another folder can be chosen',
    (await banner()).visible === true, await banner());
  await page.click('#btn-cloud-move-cancel');

  // ── K. Copy, rename and delete through the menu ────────────────────────────
  await openFolder('Archive');
  await openFolder('Deep');
  await page.waitFor(`window.__e2e.rowNames().includes('Alpha')`);
  page.queueDialogs([{ accept: true }]); // the "Copied to …" alert
  await menuAction('Alpha', 'Copy');
  await page.waitFor(`(async () => (await window.__e2e.listNames(${JSON.stringify(deepId)})).includes('Alpha (copy)'))()`);
  const copyRows = await listIds(deepId);
  const orig = copyRows.find(p => p.name === 'Alpha');
  const dup = copyRows.find(p => p.name === 'Alpha (copy)');
  check('Copy creates a second project in the same folder, with its own id',
    !!orig && !!dup && orig.id !== dup.id, copyRows);
  const copyLoads = await page.eval(`(async () => await window.__e2e.projectLoads(${JSON.stringify(dup && dup.id)}))()`);
  check('the copy is a loadable project, not just a row', copyLoads === true, copyLoads);

  page.queueDialogs([{ accept: true, text: 'Alpha copy renamed' }]);
  await menuAction('Alpha (copy)', 'Rename…');
  await page.waitFor(`(async () => (await window.__e2e.listNames(${JSON.stringify(deepId)})).includes('Alpha copy renamed'))()`);
  check('Rename from the menu relabels the row',
    (await listNames(deepId)).includes('Alpha copy renamed'), await listNames(deepId));

  page.queueDialogs([{ accept: true }]); // the delete confirm
  await menuAction('Alpha copy renamed', 'Delete');
  await page.waitFor(`(async () => !(await window.__e2e.listNames(${JSON.stringify(deepId)})).includes('Alpha copy renamed'))()`);
  check('Delete from the menu removes the row',
    !(await listNames(deepId)).includes('Alpha copy renamed'), await listNames(deepId));

  // ── L. This Device rows use the same ⋯ menu ────────────────────────────────
  await page.eval('window.__e2e.closeModal()');
  // New Project asks "start a new project?" first, then for the name.
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Local One' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Local One"');
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  const localNames = () => page.eval(`JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').map(m => m.name)`);
  await page.waitFor(`JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').some(m => m.name === 'Local One')`);

  page.queueDialogs([]);
  await page.click('#btn-project-load');
  await openModal();
  await page.click('.proj-tab[data-tab="local"]');
  await page.waitFor(`window.__e2e.localRowActions('Local One') !== 'no-row'`);
  check('a local project row also folds rename/delete into ⋯',
    JSON.stringify(await page.eval(`window.__e2e.localRowActions('Local One')`)) === '["load","menu"]',
    await page.eval(`window.__e2e.localRowActions('Local One')`));

  await openLocalMenu('Local One');
  check('the local menu holds rename and delete',
    JSON.stringify(await menuItems()) === '["Rename…","Delete"]', await menuItems());
  page.queueDialogs([{ accept: true, text: 'Local One renamed' }]);
  await clickMenuItem('Rename…');
  await page.waitFor(`JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').some(m => m.name === 'Local One renamed')`);
  check('rename from the local menu updates this device\'s manifest',
    (await localNames()).includes('Local One renamed'), await localNames());

  page.queueDialogs([{ accept: true }]); // the delete confirm
  await openLocalMenu('Local One renamed');
  await clickMenuItem('Delete');
  await page.waitFor(`!JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').some(m => m.name === 'Local One renamed')`);
  check('delete from the local menu removes the record',
    !(await localNames()).includes('Local One renamed'), await localNames());

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));

  await wipe();
  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`);
  if (FAIL.length) console.log('failed: ' + FAIL.join(' | '));

  await browser.close();
  process.exit(FAIL.length ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E run failed:', err.message);
  process.exit(2);
});
