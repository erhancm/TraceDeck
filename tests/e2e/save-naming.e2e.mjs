// End-to-end verification of TraceDeck's project naming + overwrite rules, driven through
// the real UI (buttons, prompts, confirms) against the real Worker on :8799.
//
//   node .verify/e2e-save-naming.mjs [baseUrl]
//
// Every check is an observable fact: the header text, the local manifest, the blob the app
// itself wrote, or the cloud rows the Worker returns. Nothing internal is trusted.
import { launch, sleep } from './cdp.mjs';

const BASE = process.argv[2] || 'http://localhost:8799';
const PORT = 9444;
const PASS = [];
const FAIL = [];

function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

const HELPERS = `
window.__e2e = {
  manifest: () => JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]'),
  names: () => JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').map(m => m.name),
  header: () => (document.getElementById('project-name-display').textContent || '').trim(),
  currentId: () => localStorage.getItem('labviewer:currentProjectId'),
  idsByName: (n) => JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').filter(m => m.name === n).map(m => m.id),
  idByName: (n) => { const m = JSON.parse(localStorage.getItem('labviewer:myProjects') || '[]').find(x => x.name === n); return m ? m.id : null; },
  blobHasMarker: async (id, freq) => {
    const entry = LDV.readLocalProjectManifest().find(m => m.id === id) || { id };
    const s = await LDV.readProjectBlob(LDV.projectEntryBlobKey(entry));
    if (!s) return 'no-blob';
    const d = JSON.parse(s);
    return Object.values(d.project.graphs).some(g => (g.markers || []).some(m => m.freq === freq));
  },
  setMarker: (freq) => { projectState.currentGraph.markers.push({ freq: freq, amp: 42 }); return projectState.currentGraph.markers.length; },
  cloudNames: async () => {
    const r = await fetch('/api/v2/projects', { credentials: 'include', headers: { 'x-dev-user': document.getElementById('share-dev-user').value } });
    return ((await r.json()).projects || []).map(p => p.name);
  },
  cloudIds: async () => {
    const r = await fetch('/api/v2/projects', { credentials: 'include', headers: { 'x-dev-user': document.getElementById('share-dev-user').value } });
    return ((await r.json()).projects || []).map(p => p.id);
  },
  ready: () => typeof createNewProject === 'function' && typeof LDV.findProjectByName === 'function'
};
true;
`;

async function main() {
  const browser = await launch({ port: PORT });
  const page = await browser.newPage();
  page.dialogAction = 'accept';

  // Page-side utility wrappers: async page state has to be awaited inside the expression.
  const header = () => page.eval('window.__e2e.header()');
  const names = () => page.eval('window.__e2e.names()');
  const manifest = () => page.eval('window.__e2e.manifest()');
  const currentId = () => page.eval('window.__e2e.currentId()');
  const cloudNames = () => page.eval('(async () => await window.__e2e.cloudNames())()');
  const cloudIds = () => page.eval('(async () => await window.__e2e.cloudIds())()');
  const idsByName = (n) => page.eval(`window.__e2e.idsByName(${JSON.stringify(n)})`);
  const hasMarker = (id, freq) =>
    page.eval(`(async () => (await window.__e2e.blobHasMarker(${JSON.stringify(id)}, ${freq})) === true)()`);
  const waitMarker = (id, freq) =>
    page.waitFor(`(async () => (await window.__e2e.blobHasMarker(${JSON.stringify(id)}, ${freq})) === true)()`);
  const waitCount = (n) => page.waitFor(`window.__e2e.manifest().length === ${n}`);
  const openModal = () => page.waitFor(`document.getElementById('project-modal-overlay').classList.contains('active')`);

  await page.goto(`${BASE}/`, { waitMs: 1500 });
  await page.waitFor('typeof createNewProject === "function"');

  // Fresh device: no local projects, no cloud rows, nothing left by an earlier run.
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`${BASE}/`, { waitMs: 1500 });
  await page.eval(HELPERS);
  await page.fill('#share-dev-user', 'e2e@example.com');
  for (const id of await cloudIds()) {
    await page.eval(`fetch('/api/v2/projects/${id}', { method: 'DELETE', credentials: 'include', headers: { 'x-dev-user': 'e2e@example.com' } }).then(r => r.status)`);
  }

  check('app booted with the naming helpers wired', await page.eval('window.__e2e.ready()'));

  // ── A. A project has no default name ────────────────────────────────────────
  check('startup header reads "Untitled Project", not a shared default',
    (await header()) === 'Untitled Project', await header());
  check('startup manifest is empty', (await manifest()).length === 0);

  // ── B. Saving an unnamed project asks for a name ────────────────────────────
  page.queueDialogs([{ accept: true, text: 'Alpha' }]);
  await page.click('#btn-project-save');
  await waitCount(1);
  check('Save on an unnamed project prompts for a name and stores it under that name',
    (await header()) === 'Alpha' && (await names())[0] === 'Alpha', { header: await header(), names: await names() });
  const alphaId = await page.eval('window.__e2e.idByName("Alpha")');

  // ── C. New Project asks for a name; two projects coexist ────────────────────
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Beta' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Beta"');
  check('New Project asks for a name up front and takes it', (await header()) === 'Beta');

  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await waitCount(2);
  const betaId = await page.eval('window.__e2e.idByName("Beta")');
  check('two projects never share a name or a record',
    !!alphaId && !!betaId && alphaId !== betaId, { alphaId, betaId });

  // ── D. Reusing a name asks to replace, and replaces that record ─────────────
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Alpha' }, { accept: true }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Alpha"');
  await page.eval('window.__e2e.setMarker(4242)');
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await waitMarker(alphaId, 4242);

  const afterReplace = await manifest();
  check('replacing a same-named project leaves exactly one record per name',
    afterReplace.filter(m => m.name === 'Alpha').length === 1 && afterReplace.length === 2,
    afterReplace.map(m => m.name));
  check('the replaced record now holds the new project\'s content', (await hasMarker(alphaId, 4242)) === true);
  check('the other project was not touched', (await hasMarker(betaId, 4242)) === false);

  // ── E. Declining the replace question at creation asks for another name ─────
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Beta' }, { accept: false }, { accept: true, text: 'Gamma' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Gamma"');
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await waitCount(3);
  check('declining the replace prompt returns to the name prompt and clobbers nothing',
    (await names()).sort().join(',') === 'Alpha,Beta,Gamma', await names());

  // ── F. Cloud Save As under a name renames the project here too ──────────────
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.fill('#save-as-name-input', 'Gamma-Cloud');
  page.queueDialogs([{ accept: true }]); // the "Saved … to the cloud." alert
  await page.click('#btn-cloud-save-here');
  await page.waitFor('window.__e2e.header() === "Gamma-Cloud"');

  check('cloud Save As adopts the stored name in the header (the reported bug)',
    (await header()) === 'Gamma-Cloud', await header());
  check('...and relabels this device\'s copy of the project, not just the cloud row',
    (await names()).includes('Gamma-Cloud'), await names());
  check('the cloud row is named after the project',
    (await cloudNames()).includes('Gamma-Cloud'), await cloudNames());

  // ── G. A cloud Save As onto an existing name replaces instead of duplicating ─
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.fill('#save-as-name-input', 'Gamma-Cloud');
  page.queueDialogs([{ accept: true }, { accept: true }]); // replace? -> yes, then the alert
  await page.click('#btn-cloud-save-here');
  await sleep(1500);
  const namesAfterCloudReplace = await cloudNames();
  check('a taken cloud name is asked about and then replaced, not duplicated',
    namesAfterCloudReplace.filter(n => n === 'Gamma-Cloud').length === 1, namesAfterCloudReplace);

  const cloudIdsBeforeDecline = await cloudIds();
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.fill('#save-as-name-input', 'Gamma-Cloud');
  page.queueDialogs([{ accept: false }]); // decline the replace
  await page.click('#btn-cloud-save-here');
  await sleep(1500);
  check('declining the cloud replace question writes nothing',
    JSON.stringify(await cloudIds()) === JSON.stringify(cloudIdsBeforeDecline));
  check('a cancelled cloud save leaves the local project alone', (await manifest()).length === 3);

  // ── H. A local Save onto a name another project holds ──────────────────────
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.fill('#save-as-name-input', 'Beta'); // a name this device already uses
  page.queueDialogs([{ accept: true }]);
  await page.click('#btn-cloud-save-here');
  await page.waitFor('window.__e2e.header() === "Beta"');
  check('the local list is not relabelled onto a name another project already holds',
    (await idsByName('Beta')).length === 1 && (await names()).includes('Gamma-Cloud'), await names());

  const betaIdsBefore = await idsByName('Beta');
  const countBefore = (await manifest()).length;
  page.queueDialogs([{ accept: false }]); // decline the local replace
  await page.click('#btn-project-save');
  await sleep(1200);
  check('a local Save onto a taken name asks first (declined = nothing written)',
    (await manifest()).length === countBefore &&
    JSON.stringify(await idsByName('Beta')) === JSON.stringify(betaIdsBefore),
    { before: betaIdsBefore, after: await idsByName('Beta') });
  check('declining it hands the user the Save As dialog to pick another name',
    await page.eval(`document.getElementById('project-modal-overlay').classList.contains('active')`));
  page.queueDialogs([]);
  await page.click('#btn-proj-modal-close');

  page.queueDialogs([{ accept: true }]); // accept the local replace
  await page.eval('window.__e2e.setMarker(7777)');
  await page.click('#btn-project-save');
  await waitMarker(betaIdsBefore[0], 7777);
  check('accepting it takes that record over and retires the project\'s own old slot',
    (await idsByName('Beta')).length === 1 &&
    (await manifest()).length === countBefore - 1 &&
    !(await names()).includes('Gamma-Cloud'),
    await names());

  // ── J. Local Save As copies; it must not relabel or clobber the source ─────
  const betaSlot = betaIdsBefore[0];
  const countBeforeSaveAs = (await manifest()).length;
  await page.eval('window.__e2e.setMarker(8888)');
  page.queueDialogs([]);
  await page.click('#btn-project-save-as-local');
  await openModal();
  await page.fill('#save-as-name-input-local', 'Beta-Copy');
  page.queueDialogs([{ accept: true }]); // the "Saved …" alert
  await page.click('#btn-local-save-here');
  await page.waitFor('window.__e2e.header() === "Beta-Copy"');
  await sleep(600);

  const afterSaveAs = await manifest();
  const copyId = await page.eval('window.__e2e.idByName("Beta-Copy")');
  check('local Save As writes a second record and keeps the source name',
    afterSaveAs.length === countBeforeSaveAs + 1 && afterSaveAs.some(m => m.name === 'Beta') && !!copyId,
    { before: countBeforeSaveAs, after: afterSaveAs.map(m => m.name) });
  check('the copy has the current content and the source keeps the content it had',
    (await hasMarker(copyId, 8888)) === true && (await hasMarker(betaSlot, 8888)) === false,
    { copyHasNew: await hasMarker(copyId, 8888), sourceHasNew: await hasMarker(betaSlot, 8888) });
  check('Save As moves the editor onto the new copy',
    (await currentId()) === copyId, { currentId: await currentId(), copyId });

  const beforeSaveAsReplace = await manifest();
  page.queueDialogs([]);
  await page.click('#btn-project-save-as-local');
  await openModal();
  await page.fill('#save-as-name-input-local', 'Alpha');
  page.queueDialogs([{ accept: false }]);
  await page.click('#btn-local-save-here');
  await sleep(1000);
  check('local Save As onto a taken name asks first (declined = nothing written)',
    JSON.stringify(await manifest()) === JSON.stringify(beforeSaveAsReplace));

  page.queueDialogs([{ accept: true }, { accept: true }]); // replace Alpha, then the alert
  await page.click('#btn-local-save-here');
  await waitMarker(alphaId, 8888);
  const afterSaveAsReplace = await manifest();
  check('accepting it replaces that record and leaves the editor\'s own copy in place',
    afterSaveAsReplace.length === beforeSaveAsReplace.length &&
    afterSaveAsReplace.filter(m => m.name === 'Alpha').length === 1 &&
    afterSaveAsReplace.some(m => m.name === 'Beta-Copy'),
    afterSaveAsReplace.map(m => m.name));

  // ── I. A fresh project, and a cloud-loaded one, own no local slot ──────────
  page.queueDialogs([{ accept: true }, { accept: true, text: 'LocalOnly' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "LocalOnly"');
  check('a fresh project owns no local slot until it is saved', (await currentId()) === null, await currentId());

  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor('window.__e2e.currentId() !== null');
  check('saving it creates the slot', (await currentId()) !== null);

  page.queueDialogs([]);
  await page.click('#btn-project-load');
  await openModal();
  await page.click('.proj-tab[data-tab="cloud"]');
  await page.waitFor(`[...document.querySelectorAll('#cloud-browser-list .proj-list-item .proj-name')].some(el => el.textContent.trim() === 'Beta')`);

  // Hold the network part of the load for a moment, so the progress overlay is observable
  // even though this project is tiny. The real loader still runs; only its start is delayed.
  await page.eval(`(() => {
    const original = LDV.loadProjectFromCloud;
    LDV.loadProjectFromCloud = function () {
      const args = arguments;
      return new Promise((resolve, reject) => {
        setTimeout(() => original.apply(LDV, args).then(resolve, reject), 900);
      });
    };
    return true;
  })()`);
  await page.eval(`[...document.querySelectorAll('#cloud-browser-list .proj-list-item')].find(el => el.querySelector('.proj-name').textContent.trim() === 'Beta').click()`);
  await page.waitFor("document.getElementById('project-load-overlay').classList.contains('active')", { timeoutMs: 5000 });
  const loadProgress = await page.eval(`(() => ({
    display: getComputedStyle(document.getElementById('project-load-overlay')).display,
    name: document.getElementById('project-load-name').textContent,
    stage: document.getElementById('project-load-stage').textContent,
    pct: document.getElementById('project-load-pct').textContent,
    fill: document.getElementById('project-load-fill').style.width,
  }))()`);
  check('clicking Load shows a progress overlay with the project name and a bar',
    loadProgress.display === 'flex' && loadProgress.name === 'Beta'
      && /Downloading/.test(loadProgress.stage) && parseInt(loadProgress.pct, 10) > 0
      && loadProgress.fill !== '',
    JSON.stringify(loadProgress));
  await page.waitFor("!document.getElementById('project-load-overlay').classList.contains('active')", { timeoutMs: 30000 });
  check('the progress overlay closes when the project is loaded', true);
  await page.waitFor(`!document.getElementById('project-modal-overlay').classList.contains('active')`);
  check('opening a cloud project drops the previous local slot, so Save cannot land on it',
    (await currentId()) === null, await currentId());

  const beforeCloudLoadSave = await manifest();
  page.queueDialogs([{ accept: false }]);
  await page.click('#btn-project-save');
  await sleep(1200);
  check('saving a cloud-loaded project under a taken local name asks first',
    JSON.stringify(await manifest()) === JSON.stringify(beforeCloudLoadSave),
    { before: beforeCloudLoadSave.map(m => m.name), after: (await manifest()).map(m => m.name), dialogs: page.dialogs.slice(-3) });

  // ── K. Auto-save never invents records or answers prompts for the user ─────
  await page.eval(`(() => { const c = document.getElementById('chk-auto-save'); c.checked = true; c.dispatchEvent(new Event('change')); return true; })()`);
  page.queueDialogs([{ accept: true }, { accept: true, text: 'AutoTest' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "AutoTest"');

  const beforeAuto = await manifest();
  const dialogsBeforeAuto = page.dialogs.length;
  await page.eval('markProjectDirty(); true');
  await sleep(4200);
  check('auto-save does not create a record (or ask anything) for a never-saved project',
    JSON.stringify(await manifest()) === JSON.stringify(beforeAuto) && page.dialogs.length === dialogsBeforeAuto,
    { dialogs: page.dialogs.slice(dialogsBeforeAuto), names: (await names()) });

  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor('window.__e2e.currentId() !== null');
  const autoId = await page.eval('window.__e2e.currentId()');
  const savedAt = (await manifest()).find(m => m.id === autoId).updatedAt;
  await sleep(1100);
  await page.eval('markProjectDirty(); true');
  await sleep(4200);
  const autoAfter = (await manifest()).find(m => m.id === autoId);
  check('auto-save still refreshes a project that does have a local slot',
    !!autoAfter && autoAfter.updatedAt > savedAt,
    { savedAt, autoAfter: autoAfter && autoAfter.updatedAt });
  await page.eval(`(() => { const c = document.getElementById('chk-auto-save'); c.checked = false; c.dispatchEvent(new Event('change')); return true; })()`);

  check('no uncaught page errors during the run', page.errors.length === 0, page.errors.slice(0, 3));

  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`);
  if (FAIL.length) console.log('failed: ' + FAIL.join(' | '));

  await browser.close();
  process.exit(FAIL.length ? 1 : 0);
}

main().catch((err) => {
  console.error('E2E run failed:', err.message);
  process.exit(2);
});
