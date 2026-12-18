// End-to-end verification of the password-protected share link, driven through the real
// Share dialog and a real /v/:token page in Chromium.
//
//   cd server && npx wrangler dev --port 8788 --local --var RATE_LIMIT_PER_MIN:0
//   node tests/e2e/share-password.e2e.mjs http://localhost:8788
//
// What it proves:
//   · generating a link with a password encrypts the upload (no plaintext JSON reaches the
//     worker) and the worker reports it as password-protected
//   · a fresh browser opening /v/:token sees the password gate, not the graph
//   · a wrong password keeps the gate up, says so, and does not leak the snapshot
//   · the right password unlocks it into read-only mode with the imported trace present
//   · a revoked link (DELETE) answers 404 and the page says the link is unavailable
//   · an expired record answers 410 and the page says the link is unavailable
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'http://localhost:8788').replace(/\/+$/, '');
const TIL = fileURLToPath(new URL('../../data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL', import.meta.url));
const USER = 'share-e2e@example.com';
const PASSWORD = 'Correct-Horse-1';
const PASS = [];
const FAIL = [];

function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** Loads the editor, opens the import workspace and commits one trace. */
async function importOneTrace(page) {
  await page.goto(BASE + '/graph_viewer.html', { waitMs: 1800 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [TIL]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.eval(`(() => {
    const head = document.querySelector('#iws-file-list .iws-file-head');
    if (head) head.click();
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-tab[data-tab="manual"]').length === 1`, { timeoutMs: 30000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]').click()`);
  await page.waitFor(`document.querySelectorAll('#iws-trace-list .iws-trace-row').length > 0`, { timeoutMs: 30000 });
  await sleep(200);
  const clicked = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => (r.querySelector('.til-badge') || {}).textContent === 'Trace');
    if (!row) return false;
    row.click();
    return true;
  })()`);
  if (!clicked) throw new Error('no Trace row in the picker');
  await sleep(250);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(350);
  await page.click('#iws-commit');
  await sleep(1800);
}

/** What the gate overlay shows, or null when there is no gate. */
const GATE = `(() => {
  const overlay = document.getElementById('share-gate-overlay');
  if (!overlay) return null;
  return {
    gated: document.body.classList.contains('share-gate-active'),
    alert: (overlay.querySelector('.share-gate-alert') || {}).textContent || '',
    input: !!overlay.querySelector('#share-gate-password'),
    heading: (overlay.querySelector('#share-gate-title') || {}).textContent || '',
  };
})()`;

/** Typing into the gate field and submitting the form, the way a user does it. */
async function enterPassword(page, value) {
  const ok = await page.eval(`(() => {
    const input = document.getElementById('share-gate-password');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const form = document.querySelector('#share-gate-overlay .share-gate-form');
    form.requestSubmit();
    return true;
  })()`);
  if (!ok) throw new Error('no password field to fill');
  await sleep(500);
}

const SHOTS = process.env.SHOT_DIR || '';
const shot = async (page, name) => {
  if (!SHOTS) return;
  await page.screenshot(join(SHOTS, name + '.png'));
};

const VIEWER = `(() => ({
  gated: document.body.classList.contains('share-gate-active'),
  viewOnly: document.body.classList.contains('view-only'),
  traces: (window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces || []).map(t => t.label),
  project: (window.__labProject && window.__labProject.project && window.__labProject.project.name) || '',
  chart: !!(typeof Chart !== 'undefined' && Chart.getChart && Chart.getChart(document.getElementById('emcChart'))),
  bodyText: document.body.innerText.slice(0, 200),
}))()`;

let browserA;
let browserB;
try {
  // ---- 1. Create a password-protected link through the Share dialog ----
  browserA = await launch({ port: 9411, headless: true });
  const page = await browserA.newPage();
  await importOneTrace(page);
  const srcTraces = await page.eval(`window.__labProject.currentGraph.traces.map(t => t.label)`);
  check('the editor has one imported trace to share', srcTraces.length === 1, JSON.stringify(srcTraces));

  // Record what the create request carries: the body must not be readable plaintext JSON.
  await page.eval(`(() => {
    window.__sharePosts = [];
    const orig = window.fetch;
    window.fetch = function (url, opts) {
      if (String(url).indexOf('/api/snapshots') === 0) {
        const o = opts || {};
        window.__sharePosts.push({
          url: String(url), method: (o.method || 'GET').toUpperCase(),
          headers: o.headers || {}, bodyType: Object.prototype.toString.call(o.body),
          bodySize: o.body && o.body.byteLength || 0,
        });
      }
      return orig.apply(this, arguments);
    };
  })()`);

  await page.click('#btn-share');
  await sleep(250);
  await page.eval(`(() => {
    const d = document.querySelector('.share-advanced');
    if (d && !d.open) d.open = true;
  })()`);
  await page.fill('#share-password', PASSWORD);
  await page.fill('#share-dev-user', USER);
  await page.click('#btn-share-generate');
  await page.waitFor(`document.getElementById('share-result').classList.contains('active')`, { timeoutMs: 20000 });
  const linkInfo = await page.eval(`({
    url: document.getElementById('share-link-output').value,
    expiry: document.getElementById('share-link-expiry').textContent,
    error: (document.getElementById('share-error') || {}).textContent || '',
    posts: window.__sharePosts,
  })`);
  const token = (linkInfo.url.split('/v/')[1] || '');
  check('the dialog produced a /v/ link', !!token && linkInfo.url.startsWith(BASE + '/v/'), linkInfo);
  check('the dialog says the link is password-protected', /password-protected/.test(linkInfo.expiry), linkInfo.expiry);
  check('the upload was sent as encrypted bytes and flagged as such',
    linkInfo.posts.length === 1 && linkInfo.posts[0].headers['x-snapshot-encrypted'] === '1'
      && /ArrayBuffer/.test(linkInfo.posts[0].bodyType), linkInfo.posts);

  // What the worker stored, straight from its API: no plaintext, encrypted flag set.
  const blob = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(token)})
    .then(r => r.arrayBuffer().then(b => ({
      status: r.status,
      enc: r.headers.get('X-Snapshot-Encrypted'),
      bytes: Array.from(new Uint8Array(b).slice(0, 4)),
      size: b.byteLength,
      csp: r.headers.get('content-security-policy'),
      cache: r.headers.get('cache-control'),
    })))`);
  check('the worker serves the blob as opaque encrypted bytes',
    blob.status === 200 && blob.enc === '1' && blob.bytes.join(',') === '76,86,69,78', blob);
  check('the blob route is not cacheable and carries security headers',
    /no-store/.test(blob.cache || '') && !!blob.csp, { cache: blob.cache, csp: !!blob.csp });

  // ---- 2. A fresh browser opens the link and is stopped by the password gate ----
  browserB = await launch({ port: 9412, headless: true });
  const recv = await browserB.newPage();
  await recv.goto(BASE + '/v/' + token, { waitMs: 2500 });
  await recv.waitFor(`!!document.getElementById('share-gate-overlay')`, { timeoutMs: 15000 });
  const gate1 = await recv.eval(GATE);
  await shot(recv, 'share-gate');
  await sleep(400);
  check('a visitor sees the password gate, not the graph',
    gate1 && gate1.gated && gate1.input && /Unlock shared snapshot/i.test(gate1.heading), gate1);
  const beforeUnlock = await recv.eval(`(() => {
    const chart = (typeof Chart !== 'undefined' && Chart.getChart) ? Chart.getChart(document.getElementById('emcChart')) : null;
    return {
      gateVisible: (() => { const o = document.getElementById('share-gate-overlay'); return !!o && getComputedStyle(o).display !== 'none'; })(),
      snapshot: typeof window.__SNAPSHOT__,
      datasets: chart ? chart.data.datasets.map(d => d.label) : null,
      traces: (window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces || []).length,
    };
  })()`);
  check('nothing of the shared data is reachable before unlocking',
    beforeUnlock.gateVisible && beforeUnlock.snapshot === 'undefined' && beforeUnlock.traces === 0
      && !(beforeUnlock.datasets || []).includes(srcTraces[0]), beforeUnlock);

  // ---- 3. The wrong password keeps the gate closed and says why ----
  await enterPassword(recv, 'Not-The-Password');
  await recv.waitFor(`(() => { const a = document.querySelector('#share-gate-overlay .share-gate-alert'); return a && /Incorrect/i.test(a.textContent); })()`, { timeoutMs: 20000 });
  const gate2 = await recv.eval(GATE);
  const afterWrong = await recv.eval(`(() => {
    const chart = (typeof Chart !== 'undefined' && Chart.getChart) ? Chart.getChart(document.getElementById('emcChart')) : null;
    return {
      snapshot: typeof window.__SNAPSHOT__,
      points: chart ? chart.data.datasets.reduce((n, d) => n + (d.data || []).length, 0) : 0,
      traces: (window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces || []).length,
    };
  })()`);
  check('the wrong password re-prompts with an error and still no data',
    gate2 && gate2.gated && /Incorrect password/i.test(gate2.alert) && afterWrong.snapshot === 'undefined' && afterWrong.traces === 0,
    { gate: gate2, afterWrong });

  // ---- 4. The right password unlocks a read-only view with the trace ----
  await enterPassword(recv, PASSWORD);
  await recv.waitFor(`!document.body.classList.contains('share-gate-active') && !!window.__SNAPSHOT__`, { timeoutMs: 30000 });
  await recv.waitFor(`window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces.length > 0`, { timeoutMs: 20000 });
  await sleep(600);
  await shot(recv, 'share-unlocked');
  const viewer = await recv.eval(VIEWER);
  check('the right password opens the snapshot in read-only mode',
    !viewer.gated && viewer.viewOnly && viewer.traces.length === 1 && viewer.chart,
    viewer);
  check('the shared trace is the trace that was sent',
    viewer.traces.length === srcTraces.length && viewer.traces[0] === srcTraces[0], { sent: srcTraces, got: viewer.traces });
  const readonly = await recv.eval(`({
    importDisabled: !!document.getElementById('puppeteer-file-input') && document.getElementById('puppeteer-file-input').disabled,
    importButton: (() => { const b = document.getElementById('btn-import-traces'); return b ? getComputedStyle(b).display : 'gone'; })(),
    gateGone: !document.getElementById('share-gate-overlay'),
  })`);
  check('the reader cannot import or edit', readonly.importDisabled, readonly);

  // ---- 4b. Five wrong attempts end the prompt loop with a plain message ----
  const recv4 = await browserB.newPage();
  await recv4.goto(BASE + '/v/' + token, { waitMs: 2500 });
  await recv4.waitFor(`!!document.getElementById('share-gate-overlay')`, { timeoutMs: 15000 });
  for (let i = 0; i < 4; i++) {
    await enterPassword(recv4, 'Not-The-Password-' + i);
    await recv4.waitFor(`(() => { const o = document.getElementById('share-gate-overlay'); return !!o && /Incorrect password/.test((o.querySelector('.share-gate-alert') || {}).textContent || ''); })()`, { timeoutMs: 20000 });
  }
  await enterPassword(recv4, 'Not-The-Password-4');
  await recv4.waitFor(`/Link unavailable/.test(document.body.innerText)`, { timeoutMs: 20000 });
  const lockout = await recv4.eval(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200)`);
  check('five wrong attempts stop the loop with an "Incorrect password" page',
    /Incorrect password/i.test(lockout), lockout);

  // ---- 4c. The sibling case: a link with no password skips the gate entirely ----
  const plainToken = await page.eval(`(async () => {
    const snap = await window.LabViewer.serializeSnapshot();
    const out = await window.LDV.uploadSnapshot(JSON.stringify(snap), { devUser: ${JSON.stringify(USER)}, expiryDays: 30 });
    return out.token;
  })()`);
  const recv5 = await browserB.newPage();
  await recv5.goto(BASE + '/v/' + plainToken, { waitMs: 2500 });
  await recv5.waitFor(`!!window.__SNAPSHOT__ && window.__labProject && window.__labProject.currentGraph.traces.length > 0`, { timeoutMs: 20000 });
  await sleep(500);
  const plain = await recv5.eval(VIEWER);
  check('a link with no password opens straight into the read-only view',
    !plain.gated && plain.viewOnly && plain.traces.length === 1 && plain.chart
      && !(await recv5.eval(`!!document.getElementById('share-gate-overlay')`)), plain);

  // ---- 5. Revoking the link kills it: 404 and "Link unavailable" ----
  const revoked = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(token)}, {
    method: 'DELETE', headers: { 'x-dev-user': ${JSON.stringify(USER)} },
  }).then(r => r.json().then(b => ({ status: r.status, body: b })))`);
  check('the creator can revoke the link', revoked.status === 200 && revoked.body.ok === true, revoked);
  const gone = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(token)}).then(r => ({ status: r.status }))`);
  check('a revoked token answers 404', gone.status === 404, gone);

  const recv2 = await browserB.newPage();
  await recv2.goto(BASE + '/v/' + token, { waitMs: 1500 });
  await recv2.waitFor(`/Link unavailable/.test(document.body.innerText)`, { timeoutMs: 15000 });
  const unavailable = await recv2.eval(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200)`);
  check('the revoked page tells the reader the link is unavailable',
    /invalid or has expired/i.test(unavailable), unavailable);

  // ---- 6. An expired record answers 410 with the same message ----
  // The worker's own KV store is the clock here: add a valid snapshot, then rewrite its
  // expiry into the past so the real 410 branch runs (no waiting a day for it).
  const expToken = await page.eval(`(async () => {
    const snap = await window.LabViewer.serializeSnapshot();
    const out = await window.LDV.uploadSnapshot(JSON.stringify(snap), {
      devUser: ${JSON.stringify(USER)}, expiryDays: 30, password: ${JSON.stringify(PASSWORD)},
    });
    return out.token;
  })()`);
  const hash = createHash('sha256').update(expToken).digest('hex');
  const setMeta = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(expToken)}).then(r => r.status)`);
  check('the second link is live before its expiry is moved', setMeta === 200, { status: setMeta });
  const metaFile = join(tmpdir(), 'share-e2e-meta.json');
  writeFileSync(metaFile, JSON.stringify({ expiresAt: Date.now() - 60000, size: 1, hasPassword: true, createdAt: Date.now() - 70000, owner: USER }));
  execFileSync('npx', ['wrangler', 'kv', 'key', 'put', hash, '--local', '--binding=SNAP_KV', '--path', metaFile],
    { cwd: new URL('../../server/', import.meta.url).pathname, stdio: 'pipe' });
  const expiredRes = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(expToken)}).then(async r => ({ status: r.status, body: await r.text() }))`);
  check('an expired snapshot answers 410', expiredRes.status === 410, expiredRes);

  const recv3 = await browserB.newPage();
  await recv3.goto(BASE + '/v/' + expToken, { waitMs: 1500 });
  await recv3.waitFor(`/Link unavailable/.test(document.body.innerText)`, { timeoutMs: 15000 });
  const expiredPage = await recv3.eval(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200)`);
  check('the expired page tells the reader the link is invalid or expired',
    /invalid or has expired/i.test(expiredPage), expiredPage);

  // ---- 7. The revoked token is still gone after all the other flows ----
  const stillThere = await page.eval(`fetch('/api/snapshots/' + ${JSON.stringify(token)}).then(r => r.status)`);
  check('revoked link stays gone after the other flows', stillThere === 404, { status: stillThere });

} catch (err) {
  FAIL.push('harness error');
  console.error('FAIL  harness error —', err && err.message || err);
  if (err && err.stack) console.error(err.stack.split('\n').slice(0, 6).join('\n'));
} finally {
  if (browserA) await browserA.close();
  if (browserB) await browserB.close();
}

console.log(`\n${PASS.length} passed, ${FAIL.length} failed${FAIL.length ? ': ' + FAIL.join('; ') : ''}`);
process.exit(FAIL.length ? 1 : 0);
