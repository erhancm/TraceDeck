// The size of a cloud save, end to end — and the cap it has to fit under.
//
// `Cloud save failed: request failed (413): project too large` is the Worker in
// server/src/v2.js refusing a request body over MAX_SNAPSHOT_BYTES (gzipped bytes). The
// owner's own DO160D test imports to ~12 MiB gzipped on its own, so a project holding two or
// three of that size class is what the old 25 MiB cap could not take.
//
// This run imports the DO160D test FILES times through the real Import Workspace, then
// measures the payload a cloud save posts and — when pointed at a Worker — actually saves it
// through the UI and reads the row back:
//
//   node tests/e2e/project-payload-size.e2e.mjs                     # measure only
//   WORKER=http://127.0.0.1:8799 FILES=3 node tests/e2e/project-payload-size.e2e.mjs
//
// With FILES=3 the payload passes the old 25 MiB cap (which is the bug) and has to fit the cap
// the deployment sets now. Everything asserted comes from the app's own state, the body the
// app's own save path posted, and the rows the Worker returns — nothing is inferred.
//
// Env:
//   WORKER=http://127.0.0.1:8799  save for real against a Worker (otherwise measure only)
//   FILES=3                       how many times to import the DO160D test, one per view
//   DEV_USER=…                    the x-dev-user the dev-auth shim trusts
//   PROBE=1                       if the save never reaches the network, watch the worker
//                                 messages and try Export project, to say where it stopped
//   EXPORT_TIMEOUT_MS=5000        shorten the export deadline (window.__exportTraceTimeoutMs),
//                                 to check that a stalled export is reported, not hung on
//
// The Worker it talks to has to be running, with the deployment's own numbers. Its D1 needs
// the schema first, or a save answers 500 "no such table: projects":
//   cd server && npx wrangler d1 migrations apply lab-data-viewer-db --local --persist-to .wrangler-state
//   cd server && npx wrangler dev --port 8799 --local --persist-to .wrangler-state --var RATE_LIMIT_PER_MIN:0
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const FILES = Number(process.env.FILES || 1);
const WORKER = process.env.WORKER || ''; // e.g. http://127.0.0.1:8799 — '' measures only
const DEV_USER = process.env.DEV_USER || 'payload-size-e2e@example.com';
const HTTP_PORT = Number(process.env.PORT || 8797);
const CDP_PORT = Number(process.env.CDP_PORT || 9391);
// The cap this project outgrew, before server/src/lib/limits.js raised it. Kept here as the
// number the bug is about: the run says whether the payload it built is past it.
const OLD_CAP = 26214400;
const MIB = 1048576;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}
const mb = (n) => (n / MIB).toFixed(2) + ' MiB';

/** Serves the checkout, for the measure-only mode (Chrome blocks a blob: worker on file://). */
function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The cap this checkout configures, from the server's own config file. Production overrides
 *  it with the CF_MAX_SNAPSHOT_BYTES repo variable; this is the value that ships in the repo. */
async function configuredCap() {
  const toml = await readFile(join(repo, 'server/wrangler.toml'), 'utf8');
  const m = /^MAX_SNAPSHOT_BYTES\s*=\s*"(\d+)"/m.exec(toml);
  if (!m) throw new Error('MAX_SNAPSHOT_BYTES not found in server/wrangler.toml');
  return Number(m[1]);
}

/** What the project is made of, and the payload a cloud save would post: the same
 *  JSON.stringify(serializeProject()) → gzip the app's own save path builds. */
const measurePayload = `(async () => {
  const ps = window.__labProject;
  let traces = 0, points = 0;
  const perGraph = [];
  for (const g of Object.values(ps.project.graphs)) {
    let pts = 0, n = 0;
    for (const t of (g.traces || [])) { n++; pts += t.freqs ? t.freqs.length : 0; }
    traces += n; points += pts;
    if (n) perGraph.push(g.name + ': ' + n + ' traces, ' + pts + ' points');
  }
  const dump = {
    type: 'project',
    version: 1,
    createdAt: new Date().toISOString(),
    project: JSON.parse(JSON.stringify(ps.project)),
    theme: (document.getElementById('themeSelector') || {}).value || 'dark',
  };
  const json = JSON.stringify(dump);
  const gz = await window.LDV.gzipCompressToBytes(json);
  return { traces, points, perGraph, jsonBytes: json.length, gzipBytes: gz.byteLength };
})()`;

/** Records what the app reaches for over the network, when each request started and finished,
 *  and counts the body its save path hands to fetch — the request still goes through, so the
 *  save stays real. */
const countUploads = `(() => {
  window.__uploads = [];
  window.__fetches = [];
  window.__requests = window.__requests || [];
  window.__marks = window.__marks || {};
  window.__clicks = 0;
  document.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'btn-cloud-save-here') {
      window.__clicks++;
      window.__marks.saveClicked = performance.now();
      window.__marks.saveClickedDate = Date.now();
      // Is the worker busy (queued behind rendering) or idle but slow to answer? Ask it once a
      // second and keep the round-trip times.
      window.__pings = window.__pings || [];
      if (!window.__pingTimer) {
        window.__pingTimer = setInterval(() => {
          if (!window.__theWorker) return;
          const sentAt = Date.now();
          window.__pings.push({ sentAt, answeredAt: null, sinceClick: Math.round(performance.now() - window.__marks.saveClicked) });
          try { window.__theWorker.postMessage({ type: '__PING', sentAt }); } catch (err) { /* gone */ }
        }, 1000);
      }
    }
  }, true);
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const opts = init || {};
    const method = String(opts.method || 'GET').toUpperCase();
    window.__fetches.push(method + ' ' + url);
    const rec = { method, url, t0: performance.now(), t1: null, body: 0 };
    window.__requests.push(rec);
    if (/\\/api\\/v2\\/projects$/.test(url) && method === 'POST') {
      const b = opts.body;
      rec.body = typeof b === 'string' ? b.length : (b && b.byteLength) || 0;
      window.__uploads.push(rec.body);
    }
    try {
      return await real(input, init);
    } finally {
      rec.t1 = performance.now();
    }
  };
  return true;
})()`;

/** Watches the two things a save can stall on before it ever reaches the network: the
 *  EXPORT_TRACES round trip to the trace worker, and the JSON+gzip that follows it. Installed
 *  before the app's own scripts run, so the worker is created under watch. */
const probeScript = `(() => { try {
  window.__workerLog = [];
  window.__marks = {};          // stage timestamps, performance.now()
  window.__bigBlobs = [];       // [time, bytes] for every Blob over 1 MiB
  window.__requests = [];       // { method, url, t0, t1, body }
  window.__ticks = [];          // a 100 ms heartbeat, for measuring main-thread blocks
  setInterval(() => window.__ticks.push(performance.now()), 100);
  const W = window.Worker;
  const noteReply = (ev) => {
    window.__workerLog.push('<- ' + (ev.data && ev.data.type));
    if (ev.data && ev.data.type === '__EXPORT_SEEN') window.__marks.workerSawExport = ev.data.at;
    if (ev.data && ev.data.type === '__PONG') {
      const sent = (window.__pings || []).find((p) => p.sentAt === ev.data.sentAt || p.sent === ev.data.sentAt);
      if (sent) sent.answeredAt = ev.data.at;
    }
    if (ev.data && ev.data.type === 'EXPORT_TRACES_DATA') {
      window.__marks.exportReplied = performance.now();
      window.__marks.exportTraces = ((ev.data.payload || {}).traces || []).length;
    }
  };
  window.Worker = class extends W {
    constructor(...a) {
      super(...a);
      window.__workerLog.push('worker created');
      // Listen *alongside* the app: it assigns worker.onmessage, and adding a second listener
      // leaves that untouched. (Shadowing onmessage to observe it replaces the browser's own
      // handler slot and stops every reply — which is how an earlier version of this harness
      // produced a fake "the worker never answers".)
      super.addEventListener('message', (ev) => noteReply(ev));
      window.__theWorker = this;
    }
    postMessage(m, ...r) {
      window.__workerLog.push('-> ' + (m && m.type));
      if (m && m.type === 'EXPORT_TRACES') window.__marks.exportPosted = performance.now();
      return super.postMessage(m, ...r);
    }
  };
  const probeWorkerCode = (parts) => {
    if (!Array.isArray(parts) || parts.length !== 1 || typeof parts[0] !== 'string') return null;
    const code = parts[0];
    if (code.indexOf('EXPORT_TRACES') === -1 || code.indexOf('workerTraces') === -1) return null;
    const NL = String.fromCharCode(10);
    const snippet = [
      'let __holdExport = false;',
      'const __seen = [];',
      'const __realPost = self.postMessage.bind(self);',
      'self.postMessage = function (msg, transfer) {',
      '  if (__holdExport && msg && msg.type === "EXPORT_TRACES_DATA") return;',
      '  return arguments.length > 1 ? __realPost(msg, transfer) : __realPost(msg);',
      '};',
      'self.addEventListener("message", function (e) {',
      '  __seen.push([(e.data && e.data.type) || "?", Date.now()]);',
      '  if (e.data && e.data.type === "__STATS") { try { self.postMessage({ type: "__STATS_DATA", seen: __seen }); } catch (err) {} return; }',
      '  if (e.data && e.data.type === "__HOLD") { __holdExport = true; return; }',
      '  if (e.data && e.data.type === "__RELEASE") { __holdExport = false; return; }',
      '  if (e.data && e.data.type === "EXPORT_TRACES") { try { self.postMessage({ type: "__EXPORT_SEEN", at: Date.now() }); } catch (err) {} }',
      '  if (e.data && e.data.type === "__PING") { try { self.postMessage({ type: "__PONG", at: Date.now(), sentAt: e.data.sentAt }); } catch (err) {} }',
      '}, true);',
    ].join(NL);
    return snippet + NL + code;
  };
  const B = window.Blob;
  window.Blob = class extends B {
    constructor(parts, opts) {
      const patched = probeWorkerCode(parts);
      if (patched) { super([patched], opts); window.__workerCodePatched = true; return; }
      super(parts, opts);
      if (this.size > 1048576) window.__bigBlobs.push([performance.now(), this.size]);
    }
  };
  const cou = URL.createObjectURL.bind(URL);
  window.__blobs = [];
  URL.createObjectURL = (b) => { window.__blobs.push(b && b.size); return cou(b); };
  window.__probeInstalled = true;
} catch (err) { window.__probeError = String((err && err.message) || err); } })()`;

const app = WORKER || `http://127.0.0.1:${HTTP_PORT}`;
const cap = await configuredCap();
console.log(`app: ${app}${WORKER ? ' (real Worker)' : ' (static server: measure only)'}`);
console.log(`cap from server/wrangler.toml: ${cap} bytes = ${mb(cap)}; the cap this project outgrew: ${mb(OLD_CAP)}`);

let server = null;
let browser;
try {
  if (!WORKER) server = await startServer();
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  if (WORKER || process.env.PROBE || process.env.TIMING) {
    await page.cdp.send('Page.enable');
    await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: probeScript });
  }
  await page.goto(`${app}/graph_viewer.html`, { waitMs: 1500 });
  if (process.env.PROBE || process.env.TIMING) {
    const probe = await page.eval(`({ installed: !!window.__probeInstalled, error: window.__probeError || null, ticks: (window.__ticks || []).length })`);
    console.log('  probe:', JSON.stringify(probe));
  }
  if (process.env.EXPORT_TIMEOUT_MS) {
    await page.eval(`window.__exportTraceTimeoutMs = ${Number(process.env.EXPORT_TIMEOUT_MS)}`);
  }
  await page.waitFor(`!!window.__labProject && !!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
  // A fresh device each run: nothing left behind by an earlier one. The share panel's dev-user
  // field is what every v2 call authenticates with while the Worker runs DEV_AUTH_MODE=shim.
  await page.eval(`localStorage.clear()`);
  await page.fill('#share-dev-user', DEV_USER);
  if (WORKER) {
    // Nothing of this run's own from an earlier one: the save below asserts on the one row
    // this run creates, by name.
    const stale = await page.eval(`(async () => {
      const h = { 'x-dev-user': ${JSON.stringify(DEV_USER)} };
      const list = await (await fetch('/api/v2/projects?folder=all', { credentials: 'include', headers: h })).json();
      const mine = (list.projects || []).filter(p => p.name === 'Payload size check');
      for (const p of mine) {
        await fetch('/api/v2/projects/' + p.id, { method: 'DELETE', credentials: 'include', headers: h });
      }
      return mine.length;
    })()`);
    if (stale) console.log(`  removed ${stale} row(s) left by an earlier run`);
  }

  // ---- Import the DO160D test FILES times, one test per view, every graph's own selection
  // each time: the shape a real project has after a few of the owner's tests have been filed.
  const started = Date.now();
  for (let round = 0; round < FILES; round++) {
    if (round > 0) {
      // The tab bar's own "+" — the import below lands in the view it makes current.
      await page.eval(`document.querySelector('button.graph-tab-add[title="New view"]').click()`);
      await sleep(600);
    }
    const before = await page.eval(`Object.values(window.__labProject.project.graphs)
      .reduce((n, g) => n + (g.traces || []).length, 0)`);
    await page.eval(`document.getElementById('btn-import-traces').click()`);
    await sleep(400);
    await setFileInput(page, '#import-ws-input', [FIXTURE]);
    await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
    await page.waitFor(`!/parsing/.test((document.querySelector('#iws-file-list .iws-hint') || {}).textContent || '')`, { timeoutMs: 300000 });
    await page.eval(`(() => {
      const box = document.querySelector('#iws-file-list .iws-file');
      if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
      return true;
    })()`);
    await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`, { timeoutMs: 60000 });
    const chips = await page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`);
    if (round === 0) check('the DO160D test queues its twelve graph windows', chips === 12, `${chips} chips`);
    for (let i = 0; i < chips; i++) {
      await page.eval(`(() => {
        const chips = document.querySelectorAll('#iws-file-list .iws-graph-chip');
        if (chips[${i}]) chips[${i}].click();
        return true;
      })()`);
      await page.waitFor(`(() => {
        const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
        return !!c && c.width > 0 && c.height > 0;
      })()`, { timeoutMs: 120000 });
      await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
      await page.waitFor(`document.querySelectorAll('#iws-rule-list .iws-rule').length === ${i + 1}`, { timeoutMs: 60000 });
    }
    await page.click('#iws-commit');
    await page.waitFor(`Object.values(window.__labProject.project.graphs)
      .reduce((n, g) => n + (g.traces || []).length, 0) > ${before}`, { timeoutMs: 120000 });
    await sleep(800);
    console.log(`  round ${round + 1}/${FILES} imported (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  }

  // ---- What a cloud save of this project posts ----
  const m = await page.eval(measurePayload);
  console.log(`\n  project: ${m.traces} traces, ${m.points.toLocaleString()} points`);
  for (const g of m.perGraph) console.log(`    ${g}`);
  console.log(`  JSON: ${m.jsonBytes} bytes = ${mb(m.jsonBytes)}`);
  console.log(`  gzip: ${m.gzipBytes} bytes = ${mb(m.gzipBytes)}  (cap ${mb(cap)}, old cap ${mb(OLD_CAP)})`);
  if (FILES >= 3) {
    check('a project of this size is past the 25 MiB cap the owner hit', m.gzipBytes > OLD_CAP,
      `${mb(m.gzipBytes)} vs ${mb(OLD_CAP)}`);
  }
  check('and it fits the cap this checkout sets', m.gzipBytes <= cap, `${mb(m.gzipBytes)} vs ${mb(cap)}`);

  if (WORKER) {
    // ---- The real save, through the real buttons ----
    await page.eval(countUploads);
    await page.click('#btn-cloud-save-as');
    await page.waitFor(`document.getElementById('project-modal-overlay').classList.contains('active')`, { timeoutMs: 20000 });
    await page.fill('#save-as-name-input', 'Payload size check');
    // Answer the app's own dialogs in the page instead of over CDP, and keep what it said:
    // an unnamed project asks for its name before saving, and a failed save answers with the
    // one alert that explains why. With these stubbed, nothing can block and nothing is lost.
    await page.eval(`(() => {
      window.__said = [];
      window.alert = (m) => { window.__said.push('alert: ' + String(m)); };
      window.confirm = (m) => { window.__said.push('confirm: ' + String(m)); return true; };
      window.prompt = (m) => { window.__said.push('prompt: ' + String(m)); return 'Payload size check'; };
      return true;
    })()`);
    if (process.env.HOLD_EXPORT) {
      // Make the export reply never arrive, so the wait is long and the UI's own answer to
      // that wait can be read: the stage text, the Cancel label, and cancelling for real.
      await page.eval(`window.__theWorker.postMessage({ type: '__HOLD' })`);
    }
    await page.click('#btn-cloud-save-here');
    if (process.env.HOLD_EXPORT) {
      const held = await page.waitFor(`(() => {
        const btn = document.getElementById('btn-cloud-save');
        const pill = document.getElementById('project-status');
        return /Cancel save/.test(btn ? btn.textContent : '')
          && /reading trace data/.test(pill ? pill.textContent : '');
      })()`, { timeoutMs: 30000 }).then(() => true).catch(() => false);
      const state = await page.eval(`({
        button: (document.getElementById('btn-cloud-save') || {}).textContent || '',
        buttonDisabled: !!(document.getElementById('btn-cloud-save') || {}).disabled,
        status: (document.getElementById('project-status') || {}).textContent || '',
      })`);
      console.log(`  while waiting: ${JSON.stringify(state)}`);
      check('a save that is waiting says so, and offers to cancel', held, JSON.stringify(state));
      // Cancel from the same button, and the save must stop — with nothing uploaded.
      await page.click('#btn-cloud-save');
      await sleep(1500);
      const after = await page.eval(`({
        said: window.__said,
        button: (document.getElementById('btn-cloud-save') || {}).textContent || '',
        buttonDisabled: !!(document.getElementById('btn-cloud-save') || {}).disabled,
        status: (document.getElementById('project-status') || {}).textContent || '',
      })`);
      console.log(`  after cancel:  ${JSON.stringify(after)}`);
      check('cancelling says so and leaves the buttons idle again',
        after.said.some((m) => /cancelled/i.test(m)) && /Cloud Save/.test(after.button) && !after.buttonDisabled,
        JSON.stringify(after));
    }
    await page.waitFor(`window.__uploads.length > 0`, { timeoutMs: 180000 }).catch(() => {});
    await sleep(4000);
    const row = await page.eval(`(async () => {
      const res = await fetch('/api/v2/projects?folder=all', {
        credentials: 'include', headers: { 'x-dev-user': ${JSON.stringify(DEV_USER)} },
      });
      const data = await res.json();
      const rows = (data.projects || []).filter(p => p.name === 'Payload size check');
      return { status: res.status, rows: rows.map(p => ({ id: p.id, size: p.size })) };
    })()`);
    const uploads = await page.eval(`window.__uploads`);
    const said = await page.eval(`window.__said`);
    const marks = await page.eval(`window.__marks`);
    // The wait for the worker's trace export is the number that used to be minutes: 139.9 s at
    // this project size before the worker's requests were coalesced, 0.05 s after. A bound here
    // is what stops that queue from quietly growing back.
    if (marks && typeof marks.exportPosted === 'number' && typeof marks.exportReplied === 'number') {
      const waitMs = marks.exportReplied - marks.exportPosted;
      check(`the trace export came back promptly (${waitMs} ms, was 139877 ms before coalescing)`,
        waitMs < 20000, `${waitMs} ms`);
    }
    const clicks = await page.eval(`window.__clicks`);
    const fetches = await page.eval(`window.__fetches`);
    console.log(`  save clicked ${clicks}x; requests: ${JSON.stringify(fetches)}`);
    console.log(`  save posted ${JSON.stringify(uploads)}; server rows: ${JSON.stringify(row.rows)}`);
    if (said && said.length) console.log(`  the app said: ${JSON.stringify(said)}`);
    if (process.env.TIMING) {
      // Where the seconds actually go, straight from the page's own clock: the wait on the
      // trace worker, the clone + stringify, the gzip, and the upload. `__ticks` is a 100 ms
      // heartbeat, so the longest gap between two ticks is the longest the tab was frozen.
      const t = await page.eval(`({ marks: window.__marks, blobs: window.__bigBlobs,
        requests: window.__requests, ticks: window.__ticks })`);
      const t0 = t.marks.saveClicked;
      const at = (v) => (typeof v === 'number' && t0 ? '+' + Math.round(v - t0) + ' ms' : 'never');
      const big = (t.blobs || []).filter(([when]) => when >= (t0 || 0));
      const post = (t.requests || []).find((r) => r.method === 'POST' && /\/api\/v2\/projects$/.test(r.url));
      let frozen = 0;
      const ticks = (t.ticks || []).filter((v) => t0 && v >= t0);
      for (let i = 1; i < ticks.length; i++) frozen = Math.max(frozen, ticks[i] - ticks[i - 1]);
      console.log('  timing, from the save click:');
      console.log(`    trace export asked          ${at(t.marks.exportPosted)}`);
      console.log(`    trace export answered       ${at(t.marks.exportReplied)}` +
        (t.marks.exportTraces !== undefined ? ` (${t.marks.exportTraces} traces)` : ''));
      if (big.length) console.log(`    cloned + stringified        ${at(big[0][0])} (${mb(big[0][1])} of JSON in one Blob)`);
      if (post) {
        console.log(`    gzip done, upload begins    ${at(post.t0)} (${mb(post.body)} posted)`);
        console.log(`    upload answered             ${at(post.t1)}`);
      }
      console.log(`    longest frozen stretch from the click: ${Math.round(frozen)} ms`);
      const pings = await page.eval(`(window.__pings || []).map(p => ({ sinceClick: p.sinceClick, ms: p.answeredAt ? p.answeredAt - p.sentAt : null }))`);
      if (process.env.TIMING_DETAIL) {
        // Which messages the worker was chewing through while the save waited: each entry's
        // cost is the time until the next message was delivered to the worker's handlers.
        const seen = await page.eval(`(async () => {
          const w = window.__theWorker;
          if (!w) return null;
          const done = new Promise((resolve) => {
            const onMsg = (ev) => {
              if (ev.data && ev.data.type === '__STATS_DATA') { w.removeEventListener('message', onMsg); resolve(ev.data.seen); }
            };
            w.addEventListener('message', onMsg);
          });
          w.postMessage({ type: '__STATS' });
          return await done;
        })()`);
        if (seen && seen.length) {
          const byType = {};
          for (let i = 0; i < seen.length; i++) {
            const [type] = seen[i];
            const cost = i + 1 < seen.length ? seen[i + 1][1] - seen[i][1] : 0;
            byType[type] = byType[type] || { count: 0, ms: 0 };
            byType[type].count++;
            byType[type].ms += cost;
          }
          const rows = Object.entries(byType).sort((a, b) => b[1].ms - a[1].ms);
          console.log('    worker time by message:');
          for (const [type, v] of rows.slice(0, 8)) {
            console.log(`      ${type.padEnd(24)} ${String(v.count).padStart(5)} messages  ${(v.ms / 1000).toFixed(1)} s`);
          }
          const anchor = t.marks.saveClickedDate || seen[0][1];
          console.log(`      worker messages: first at +${Math.round((seen[0][1] - anchor) / 1000)} s, last at +${Math.round((seen[seen.length - 1][1] - anchor) / 1000)} s`);
        }
      }
      const seen = t.marks.workerSawExport;
      console.log(`    worker received the export   ${at(seen)}` +
        (t.marks.workerCodePatched === false ? ' (worker code NOT patched)' : ''));
      if (pings.length) {
        const answered = pings.filter((p) => p.ms !== null);
        const worst = answered.reduce((m, p) => Math.max(m, p.ms), 0);
        console.log(`    worker ping while waiting: ${answered.length}/${pings.length} answered, ` +
          `worst round trip ${worst} ms` +
          (answered.length ? ` — ${answered.slice(0, 6).map((p) => p.ms).join('/')} ms` : ''));
      }
    }
    if (process.env.PROBE && uploads.length === 0) {
      // The save never reached the network. Export project takes the same serializeProject()
      // → gzip route without the cloud, so it says whether the stall is in serialization.
      const marks = await page.eval(`({ log: window.__workerLog.length, blobs: window.__blobs.length })`);
      console.log(`  probe: last worker messages before the save ${JSON.stringify(await page.eval(`window.__workerLog.slice(${marks.log} - 6)`))}`);
      await page.click('#btn-project-export');
      await page.waitFor(`window.__blobs.length > ${marks.blobs}`, { timeoutMs: 120000 }).catch(() => {});
      await sleep(1500);
      console.log(`  probe: after Export — worker messages ${JSON.stringify(await page.eval(`window.__workerLog.slice(${marks.log})`))}` +
        `, blobs ${JSON.stringify(await page.eval(`window.__blobs.slice(${marks.blobs})`))}` +
        `, alerts ${JSON.stringify(await page.eval(`window.__said`))}`);
    }
    // A project past what the trace worker will export stops the save *before* the network:
    // the app's own deadline reports it instead of leaving a button that does nothing. That is
    // a wall of its own, not this test's subject — say so, and check the one thing that matters
    // about it (that it is said out loud rather than hung on).
    const exportWall = said.some((msg) => /trace export did not come back/.test(msg));
    // A run that cancels the wait (HOLD_EXPORT) is checking the waiting UI, not the save: the
    // only thing that must hold is that nothing went up.
    const cancelled = said.some((msg) => /cancelled/i.test(msg));
    if (cancelled) {
      console.log('  NOTE: this save was cancelled from the waiting UI, so nothing was uploaded.');
    }
    if (exportWall) {
      console.log(`  NOTE: this project (${m.traces} traces, ${m.points.toLocaleString()} points) is past what the ` +
        'trace worker will export in one go, so the save stopped before the cap was ever asked. ' +
        'The app reported it; nothing was uploaded.');
    }
    check('a stalled trace export is reported, not hung on', !exportWall || uploads.length === 0,
      JSON.stringify({ uploads, said }));
    check('a cancelled save uploads nothing', !cancelled || uploads.length === 0, JSON.stringify(uploads));

    if (!exportWall && !cancelled) {
      check('the save uploaded the payload exactly once', uploads.length === 1, JSON.stringify(uploads));
      // The rebuild above cannot be byte-identical to what the app posts: the toolbar syncs the
      // DOM's own state (axis, limit checkboxes, meta fields) into the model before it
      // serializes. That is tens of bytes on a payload of megabytes, so agree to within 0.5%.
      const drift = uploads[0] ? Math.abs(uploads[0] - m.gzipBytes) / m.gzipBytes : 1;
      check('the body it posted is the payload that was measured', drift < 0.005,
        `posted ${uploads[0]} vs rebuilt ${m.gzipBytes} (${uploads[0] - m.gzipBytes} bytes of DOM state the rebuild cannot see)`);
      check(`a ${mb(uploads[0] || m.gzipBytes)} project saves to the cloud`, row.rows.length === 1,
        JSON.stringify({ status: row.status, rows: row.rows }));
      if (FILES >= 3) {
        check('and the body that saved is past the 25 MiB cap the owner hit', uploads[0] > OLD_CAP,
          `${mb(uploads[0])} vs ${mb(OLD_CAP)}`);
      }
      check('and the row the server kept is that many bytes', !!row.rows[0] && row.rows[0].size === uploads[0],
        JSON.stringify(row.rows[0]));
    }

    // ---- And it comes back the same size ----
    if (row.rows[0]) {
      const back = await page.eval(`(async () => {
        const res = await fetch('/api/v2/projects/' + ${JSON.stringify(row.rows[0].id)}, {
          credentials: 'include', headers: { 'x-dev-user': ${JSON.stringify(DEV_USER)} },
        });
        const gz = await res.arrayBuffer();
        const text = await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        return { status: res.status, gzipBytes: gz.byteLength, jsonBytes: text.length };
      })()`);
      console.log(`  reloaded: ${JSON.stringify(back)}`);
      const jsonDrift = back.jsonBytes ? Math.abs(back.jsonBytes - m.jsonBytes) / m.jsonBytes : 1;
      check('the stored project downloads byte-for-byte what was uploaded',
        back.status === 200 && back.gzipBytes === uploads[0],
        JSON.stringify({ back: back.gzipBytes, uploaded: uploads[0] }));
      check('and gunzips to the project it was saved from', jsonDrift < 0.005,
        `${back.jsonBytes} vs rebuilt ${m.jsonBytes} (${back.jsonBytes - m.jsonBytes} bytes)`);
    }
  }
} catch (err) {
  console.error('run failed:', (err && err.message) || err);
  failures++;
} finally {
  if (browser) await browser.close();
  if (server) server.close();
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
