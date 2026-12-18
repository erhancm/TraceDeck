// The browser remembers the last project that was open — a local slot or a cloud row — and
// reopens it on reload / in a fresh browser session, instead of coming back to the blank starter
// project. Driven through the real UI and a real Worker with its D1/R2 stores.
//
//   cd server && npx wrangler d1 migrations apply lab-data-viewer-db --local --persist-to .wrangler-state
//   cd server && npx wrangler dev --port 8799 --local --persist-to .wrangler-state --var RATE_LIMIT_PER_MIN:0
//   node tests/e2e/remember-last-project.e2e.mjs http://localhost:8799
import { launch, sleep } from './cdp.mjs';

const BASE = process.argv[2] || 'http://localhost:8799';
const PORT = 9448;
const USER = 'remember-last-e2e@example.com';
const PASS = [];
const FAIL = [];

function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

const HELPERS = `
window.__e2e = {
  header: () => (document.getElementById('project-name-display').textContent || '').trim(),
  markers: () => (projectState.currentGraph.markers || []).map(m => m.freq),
  setMarker: (freq) => { projectState.currentGraph.markers.push({ freq: freq, amp: 42 }); return true; },
  last: () => { try { return JSON.parse(localStorage.getItem('labviewer:lastOpenedProject') || 'null'); } catch (e) { return null; } },
  currentLocalId: () => localStorage.getItem('labviewer:currentProjectId'),
  currentCloudId: () => localStorage.getItem('labviewer:currentCloudProjectId'),
  cloudIds: async () => {
    const r = await fetch('/api/v2/projects', { credentials: 'include' });
    return ((await r.json()).projects || []).map(p => ({ id: p.id, name: p.name }));
  },
  recentNames: () => [...document.querySelectorAll('#proj-recent-list .proj-name')].map(e => e.textContent.trim()),
  localNames: () => [...document.querySelectorAll('#local-browser-list .proj-list-item:not(.folder-item) .proj-name')].map(e => e.textContent.trim()),
  clickRecentRow: (name) => {
    const row = [...document.querySelectorAll('#proj-recent-list .proj-list-item')]
      .find(el => el.querySelector('.proj-name').textContent.trim() === name);
    if (!row) return 'no-row';
    row.querySelector('[data-action="load"]').click();
    return 'ok';
  },
  clickLocalRow: (name) => {
    const row = [...document.querySelectorAll('#local-browser-list .proj-list-item:not(.folder-item)')]
      .find(el => el.querySelector('.proj-name').textContent.trim() === name);
    if (!row) return 'no-row';
    row.querySelector('[data-action="load"]').click();
    return 'ok';
  },
  closeModal: () => { document.getElementById('btn-proj-modal-close').click(); return true; }
};
true;
`;

async function main() {
  const browser = await launch({ port: PORT });
  const page = await browser.newPage();
  page.dialogAction = 'accept';

  // The dev shim needs x-dev-user on the v2 API requests. Add it at the network layer so the
  // automatic restore before any UI is filled in can authenticate too, as Access cookies do in
  // production.
  await page.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/v2/*', requestStage: 'Request' }] });
  page.cdp.on('Fetch.requestPaused', async (p) => {
    try {
      const headers = Object.assign({}, p.request.headers || {}, { 'x-dev-user': USER });
      await page.cdp.send('Fetch.continueRequest', {
        requestId: p.requestId,
        headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })),
      });
    } catch {
      /* the request/page went away */
    }
  });

  const loadHelpers = async () => {
    await page.waitFor('typeof createNewProject === "function" && !!window.LDV', { timeoutMs: 30000 });
    await page.eval(HELPERS);
    await page.fill('#share-dev-user', USER);
  };

  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`${BASE}/`, { waitMs: 1500 });
  await loadHelpers();

  // Fresh cloud rows for this test user.
  const oldCloud = await page.eval('(async () => await window.__e2e.cloudIds())()');
  for (const p of oldCloud) {
    await page.eval(`fetch('/api/v2/projects/${p.id}', { method: 'DELETE', credentials: 'include' }).then(r => r.status)`);
  }
  await page.eval(`localStorage.clear(); true`);
  await page.goto(`${BASE}/`, { waitMs: 1500 });
  await loadHelpers();

  check('the app booted with the last-opened helpers bundled',
    await page.eval('typeof LDV.readLastOpenedProject === "function" && typeof LDV.writeLastOpenedProject === "function"'));

  const header = () => page.eval('window.__e2e.header()');
  const markers = () => page.eval('window.__e2e.markers()');
  const last = () => page.eval('window.__e2e.last()');
  const openModal = () => page.waitFor(`document.getElementById('project-modal-overlay').classList.contains('active')`);

  // ── A. Save a cloud project; it becomes the remembered project ──────────────
  await page.eval('window.__e2e.setMarker(1111)');
  page.queueDialogs([]);
  await page.click('#btn-cloud-save-as');
  await openModal();
  await page.waitFor(`document.querySelectorAll('#cloud-breadcrumb .crumb').length > 0`);
  await page.fill('#save-as-name-input', 'Cloud Remembered');
  page.queueDialogs([{ accept: true }]); // the "Saved … to the cloud." alert
  await page.click('#btn-cloud-save-here');
  await page.waitFor('window.__e2e.header() === "Cloud Remembered"', { timeoutMs: 30000 });
  await page.waitFor(`window.__e2e.last() && window.__e2e.last().store === 'cloud'`, { timeoutMs: 10000 });
  const cloudId = await page.eval('window.__e2e.currentCloudId()');
  check('saving to the cloud remembers the cloud project as the last opened',
    (await last()).id === cloudId && (await last()).name === 'Cloud Remembered',
    { last: await last(), cloudId });
  check('the cloud row exists for the project',
    (await page.eval('(async () => await window.__e2e.cloudIds())()')).some(p => p.id === cloudId && p.name === 'Cloud Remembered'));
  await page.eval('window.__e2e.closeModal(); true');

  // ── B. A local project saved on this device ──────────────────────────────────
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Local Remembered' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Local Remembered"');
  await page.eval('window.__e2e.setMarker(2222)');
  page.queueDialogs([]);
  await page.click('#btn-project-save');
  await page.waitFor(`window.__e2e.last() && window.__e2e.last().store === 'local'`, { timeoutMs: 30000 });
  const localId = await page.eval('window.__e2e.currentLocalId()');
  check('saving locally remembers the local slot as the last opened',
    (await last()).id === localId && (await last()).name === 'Local Remembered',
    { last: await last(), localId });

  // ── C. Reload restores the local project and its content ─────────────────────
  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await loadHelpers();
  await page.waitFor('window.__e2e.header() === "Local Remembered"', { timeoutMs: 30000 });
  await page.waitFor('window.__e2e.markers().includes(2222)', { timeoutMs: 30000 });
  check('a reload reopens the last local project with its content',
    (await header()) === 'Local Remembered' && (await markers()).includes(2222),
    { header: await header(), markers: await markers() });

  // ── D. Open the cloud project again, then reload: cloud comes back ───────────
  await page.click('#btn-project-load');
  await openModal();
  await page.waitFor(`window.__e2e.recentNames().includes('Cloud Remembered')`);
  check('the cloud project is in Recent', true);
  const clickedRecent = await page.eval(`window.__e2e.clickRecentRow('Cloud Remembered')`);
  if (clickedRecent !== 'ok') throw new Error('clickRecentRow: ' + clickedRecent);
  await page.waitFor('window.__e2e.header() === "Cloud Remembered"', { timeoutMs: 30000 });
  await page.waitFor('window.__e2e.markers().includes(1111)', { timeoutMs: 30000 });
  await page.waitFor(`window.__e2e.last() && window.__e2e.last().store === 'cloud'`, { timeoutMs: 10000 });

  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await loadHelpers();
  await page.waitFor('window.__e2e.header() === "Cloud Remembered"', { timeoutMs: 30000 });
  await page.waitFor('window.__e2e.markers().includes(1111)', { timeoutMs: 30000 });
  check('a reload reopens the last cloud project with its content',
    (await header()) === 'Cloud Remembered' && (await markers()).includes(1111),
    { header: await header(), markers: await markers() });

  // ── E. Opening a local project after a cloud one makes local the remembered one
  await page.click('#btn-project-load');
  await openModal();
  await page.click('.proj-tab[data-tab="local"]');
  await page.waitFor(`window.__e2e.localNames().includes('Local Remembered')`);
  const clickedLocal = await page.eval(`window.__e2e.clickLocalRow('Local Remembered')`);
  if (clickedLocal !== 'ok') throw new Error('clickLocalRow: ' + clickedLocal);
  await page.waitFor('window.__e2e.header() === "Local Remembered"', { timeoutMs: 30000 });
  await page.waitFor('window.__e2e.markers().includes(2222)', { timeoutMs: 30000 });
  check('opening a local project leaves the old cloud id in storage (so ordering matters)',
    (await page.eval('window.__e2e.currentCloudId()')) === cloudId &&
    (await page.eval('window.__e2e.currentLocalId()')) === localId,
    { cloud: await page.eval('window.__e2e.currentCloudId()'), local: await page.eval('window.__e2e.currentLocalId()') });
  check('the last-opened record now names the local project',
    (await last()).store === 'local' && (await last()).id === localId, await last());

  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await loadHelpers();
  await page.waitFor('window.__e2e.header() === "Local Remembered"', { timeoutMs: 30000 });
  await page.waitFor('window.__e2e.markers().includes(2222)', { timeoutMs: 30000 });
  check('a reload reopens local even while a stale cloud id is still stored',
    (await header()) === 'Local Remembered' && (await markers()).includes(2222),
    { header: await header(), markers: await markers() });

  // ── F. A new unsaved project is not remembered; the previous project stays gone
  page.queueDialogs([{ accept: true }, { accept: true, text: 'Fresh Unsaved' }]);
  await page.click('#btn-project-new');
  await page.waitFor('window.__e2e.header() === "Fresh Unsaved"');
  check('New Project forgets the remembered project', (await last()) === null, await last());

  await page.goto(`${BASE}/`, { waitMs: 1200 });
  await loadHelpers();
  await sleep(1500);
  check('a reload after New Project does not reopen the old project',
    (await header()) === 'Untitled Project' && (await markers()).length === 0,
    { header: await header(), markers: await markers() });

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
