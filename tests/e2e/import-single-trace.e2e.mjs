// End-to-end checks of naming what an import will land.
//
// The three behaviours this guards:
//   1. "Combine selected into one trace" is offered only when two or more traces are
//      selected. With one trace (even with a limit line beside it) there is nothing to
//      combine, so the button and its name box are disabled.
//   2. An individually staged trace can be renamed before it is imported. The old model
//      only carried a name for a combined trace, so a single trace landed under its TILE
//      object name and the "Name for the combined trace" box did nothing to it.
//   3. The staged imports pane shows the name each trace will have, with the rename field
//      right there, instead of making the user infer it from the source object.
//
//   node tests/e2e/import-single-trace.e2e.mjs
//
// Serves the checkout over http (Chrome blocks the blob: worker on file://) and drives the
// real workspace: the real file input, the picker rows, the staging buttons and Import.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = join(repo, 'data/examples/02 - Sample A, Vertical, 30-1000 MHz.TIL');
const HTTP_PORT = Number(process.env.PORT || 8801);
const CDP_PORT = Number(process.env.CDP_PORT || 9395);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/graph_viewer.html' : url.pathname;
      const file = join(repo, decodeURIComponent(rel));
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok) => server.listen(HTTP_PORT, '127.0.0.1', () => ok(server)));
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The picker rows: object name and its type badge, in file order. */
const pickerRows = `Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row')).map(r => ({
  name: r.querySelector('.iws-trace-name').textContent,
  type: (r.querySelector('.til-badge') || {}).textContent || '',
}))`;

const clickRow = (name) => `(() => {
  const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
    .find(r => r.querySelector('.iws-trace-name').textContent === ${JSON.stringify(name)});
  if (!row) return false;
  row.click();
  return true;
})()`;

const actionState = `(() => ({
  mergeDisabled: document.getElementById('iws-add-merge').disabled,
  mergeTitle: document.getElementById('iws-add-merge').title,
  eachDisabled: document.getElementById('iws-add-each').disabled,
  nameDisabled: document.getElementById('iws-merge-name').disabled,
  nameTitle: document.getElementById('iws-merge-name').title,
  count: document.getElementById('iws-pick-count').textContent,
}))()`;

/** What the staged imports pane says each trace will be called. */
const stagedOutputs = `Array.from(document.querySelectorAll('#iws-rule-list .iws-rule-output')).map(r => ({
  name: r.querySelector('.iws-rule-output-name').value,
  source: r.querySelector('.iws-rule-output-name').placeholder,
  badge: (r.querySelector('.til-badge') || {}).textContent || '',
  from: (r.querySelector('.iws-rule-output-from') || {}).textContent || '',
  heading: (r.closest('.iws-rule').querySelector('.iws-rule-outputs-label') || {}).textContent || '',
  kind: (r.closest('.iws-rule').querySelector('.iws-rule-kind') || {}).textContent || '',
}))`;

const setOutputName = (index, name) => `(() => {
  const field = document.querySelectorAll('#iws-rule-list .iws-rule-output-name')[${index}];
  if (!field) return false;
  field.value = ${JSON.stringify(name)};
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
  return field.value;
})()`;

const currentTraceLabels = `window.__labProject.currentGraph.traces.map(t => t.label)`;

/** A queued card is folded; open it and switch it to Manual import. */
async function openManualTab(page) {
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 1`, { timeoutMs: 60000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-head').click()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-tab[data-tab="manual"]').length === 1`, { timeoutMs: 30000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]').click()`);
  await page.waitFor(`document.querySelectorAll('#iws-trace-list .iws-trace-row').length > 0`, { timeoutMs: 30000 });
  await sleep(200);
}

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);

  // ---- 1. One trace is not combinable ----
  await setFileInput(page, '#import-ws-input', [TIL]);
  await openManualTab(page);
  const rows = await page.eval(pickerRows);
  const traces = rows.filter(r => r.type === 'Trace');
  const limits = rows.filter(r => r.type === 'Limit');
  check('the fixture offers at least two traces to work with',
    traces.length >= 2, JSON.stringify(rows));
  check('and at least one limit line, so "one trace + one limit" can be tried',
    limits.length >= 1, JSON.stringify(rows));

  const [traceA, traceB] = traces;
  await page.eval(clickRow(traceA.name));
  await sleep(250);
  let state = await page.eval(actionState);
  check('with one trace selected the combine button is disabled',
    state.mergeDisabled === true, JSON.stringify(state));
  check('and it says why, rather than silently being dead',
    /two or more traces/i.test(state.mergeTitle), state.mergeTitle);
  check('the single trace can still be staged as its own trace',
    state.eachDisabled === false, JSON.stringify(state));
  check('the merge name box is disabled with it',
    state.nameDisabled === true, JSON.stringify(state));

  await page.eval(clickRow(limits[0].name));
  await sleep(250);
  state = await page.eval(actionState);
  check('adding a limit line to one trace does not make the merge an option',
    state.mergeDisabled === true && /two or more traces/i.test(state.mergeTitle),
    JSON.stringify(state));

  await page.eval(clickRow(traceB.name));
  await sleep(250);
  state = await page.eval(actionState);
  check('a second selected trace enables combining',
    state.mergeDisabled === false && state.nameDisabled === false, JSON.stringify(state));

  // Take the single-trace path: uncheck the second trace and the limit.
  await page.eval(clickRow(traceB.name));
  await sleep(150);
  await page.eval(clickRow(limits[0].name));
  await sleep(250);
  state = await page.eval(actionState);
  check('unchecking back to one trace disables combining again',
    state.mergeDisabled === true && state.nameDisabled === true, JSON.stringify(state));

  // ---- 2. The staged single trace shows and takes its name ----
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(350);
  let outputs = await page.eval(stagedOutputs);
  check('staging one trace as an individual produces one name field',
    outputs.length === 1, JSON.stringify(outputs));
  check('the staged row is an individual import',
    outputs[0] && outputs[0].kind === 'Individual', JSON.stringify(outputs));
  check('the field shows the name the trace will land under',
    outputs[0] && outputs[0].name === traceA.name && outputs[0].badge === 'Trace'
      && outputs[0].source === traceA.name,
    JSON.stringify(outputs));
  check('the row says these names are what will land',
    outputs[0] && /will land as/.test(outputs[0].heading), outputs[0] && outputs[0].heading);

  const RENAMED = 'Shop floor, vertical — near-field scan';
  await page.eval(setOutputName(0, RENAMED));
  await sleep(200);
  outputs = await page.eval(stagedOutputs);
  check('typing a new name into the staged row keeps it',
    outputs[0] && outputs[0].name === RENAMED, JSON.stringify(outputs));
  check('and the row still says which source sweep it was',
    outputs[0] && outputs[0].from === 'was ' + traceA.name, outputs[0] && outputs[0].from);

  await page.click('#iws-commit');
  await sleep(1500);
  const labels = await page.eval(currentTraceLabels);
  check('the committed trace carries the staged name, not the TILE object name',
    labels.length === 1 && labels[0] === RENAMED, JSON.stringify(labels));
  check('the source object name was not used as the trace label',
    !labels.includes(traceA.name), JSON.stringify(labels));

  // ---- 3. Two traces show both names up front, and a merge has its own ----
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [TIL]);
  await openManualTab(page);
  await page.eval(clickRow(traceA.name));
  await sleep(150);
  await page.eval(clickRow(traceB.name));
  await sleep(250);
  state = await page.eval(actionState);
  check('two traces make the merge available again',
    state.mergeDisabled === false && state.nameDisabled === false, JSON.stringify(state));

  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(350);
  outputs = await page.eval(stagedOutputs);
  check('an individual import of two traces lists both names to be landed',
    outputs.length === 2 && outputs[0].name === traceA.name && outputs[1].name === traceB.name,
    JSON.stringify(outputs));
  check('the list says both will land as named',
    outputs[0] && /These 2 traces will land as/.test(outputs[0].heading),
    outputs[0] && outputs[0].heading);

  // Remove that staged rule, pick the same two traces again, then stage them as one envelope.
  await page.eval(`document.querySelector('#iws-rule-list .iws-rule .iws-icon-btn').click()`);
  await sleep(250);
  await page.eval(clickRow(traceA.name));
  await sleep(150);
  await page.eval(clickRow(traceB.name));
  await sleep(250);
  await page.eval(`document.getElementById('iws-add-merge').click()`);
  await sleep(350);
  const merged = await page.eval(`(() => {
    const row = document.querySelector('#iws-rule-list .iws-rule');
    return {
      kind: (row.querySelector('.iws-rule-kind') || {}).textContent || '',
      name: (row.querySelector('.iws-rule-name-input') || {}).value || '',
      outputs: row.querySelectorAll('.iws-rule-output').length,
      meta: (row.querySelector('.iws-rule-meta') || {}).textContent || '',
    };
  })()`);
  check('a merge of two traces is staged as one combined trace, named in its own field',
    merged.kind === 'Combine' && merged.name.length > 0 && merged.outputs === 0
      && /1 trace/.test(merged.meta),
    JSON.stringify(merged));

  const MERGED = 'Vertical envelope, two sweeps';
  await page.eval(`(() => {
    const field = document.querySelector('#iws-rule-list .iws-rule-name-input');
    field.value = ${JSON.stringify(MERGED)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(300);
  await page.click('#iws-commit');
  await sleep(1500);
  const after = await page.eval(currentTraceLabels);
  check('the combined trace lands under the name typed while staging',
    after.includes(MERGED), JSON.stringify(after));
  check('the combined trace replaced its two source traces rather than adding them',
    after.length === 2 && !after.includes(traceA.name) && !after.includes(traceB.name),
    JSON.stringify(after));

  check('no uncaught page errors', (page.errors || []).length === 0,
    JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
