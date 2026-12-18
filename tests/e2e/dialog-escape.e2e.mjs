// End-to-end check that Escape dismisses every modal dialog on the page, not just the ones
// that happened to wire their own handler. A dialog that can only be left by finding its
// Close button or its backdrop is a dead end for the keyboard.
//
//   node tests/e2e/dialog-escape.e2e.mjs
//   PORT=8832 CDP_PORT=9432 node tests/e2e/dialog-escape.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8832);
const CDP_PORT = Number(process.env.CDP_PORT || 9432);
const TIL_FIXTURE = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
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
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

async function pressEscape(page) {
  const args = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...args });
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...args });
  await sleep(80);
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

// Is an overlay on screen, and where did focus end up?
const stateOf = (id) => `(() => {
  const overlay = document.getElementById('${id}');
  const active = document.activeElement;
  return {
    open: overlay.classList.contains('active') && getComputedStyle(overlay).display !== 'none',
    focusedId: active ? (active.id || active.tagName.toLowerCase()) : null,
  };
})()`;

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1400 });

  // A project with one traced view, so the Tests card, Share dialog and export flows are in
  // their normal (not empty) state.
  await page.eval(`(() => {
    const g = LDV.createGraphShape('g1', 'Horizontal view', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [];
    const amps = [];
    for (let i = 0; i <= 100; i++) {
      freqs.push(30 * Math.pow(1000 / 30, i / 100));
      amps.push(35 + 4 * Math.sin(i / 19));
    }
    g.traces = [{ id: 'g1-t', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
    const p = LDV.normalizeProjectShape({
      name: 'Dialog escape', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {},
      defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    p.graphs.g1 = g;
    p.currentGraphId = 'g1';
    loadGraphIntoUI('g1');
    tgRender();
    updateProjectDisplay();
    // The Share dialog only opens once the project holds a trace; the viewer keeps that list
    // in traceMetadata, which is normally filled by the import path.
    if (traceMetadata.length === 0) {
      traceMetadata.push({ id: 't1', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps });
    }
    return true;
  })()`);

  // ---- 1. Import workspace ----
  await page.eval(`(() => {
    const b = document.getElementById('btn-import-traces');
    b.focus();
    b.click();
    return true;
  })()`);
  await sleep(200);
  check('the Import workspace opens', (await page.eval(stateOf('import-ws-overlay'))).open);
  await pressEscape(page);
  let st = await page.eval(stateOf('import-ws-overlay'));
  check('Escape closes the Import workspace', !st.open, JSON.stringify(st));
  check('focus returns to the control that opened the workspace', st.focusedId === 'btn-import-traces', JSON.stringify(st));

  // ---- 2. Share dialog (focus inside a text field, the usual place it sits) ----
  await page.eval(`(() => {
    const b = document.getElementById('btn-share');
    b.focus();
    b.click();
    return true;
  })()`);
  await sleep(150);
  check('the Share dialog opens', (await page.eval(stateOf('share-modal-overlay'))).open);
  await page.eval(`(() => { document.getElementById('share-base-url').focus(); return true; })()`);
  await pressEscape(page);
  st = await page.eval(stateOf('share-modal-overlay'));
  check('Escape closes the Share dialog while typing in it', !st.open, JSON.stringify(st));
  check('focus returns to the control that opened the share dialog', st.focusedId === 'btn-share', JSON.stringify(st));

  // ---- 3. Open Project dialog ----
  await page.eval(`(() => {
    const b = document.getElementById('btn-project-save');
    b.focus();
    document.getElementById('btn-project-load').click();
    return true;
  })()`);
  await sleep(200);
  check('the Open Project dialog opens', (await page.eval(stateOf('project-modal-overlay'))).open);
  await pressEscape(page);
  st = await page.eval(stateOf('project-modal-overlay'));
  check('Escape closes the Open Project dialog', !st.open, JSON.stringify(st));
  const stillFocusedInDialog = await page.eval(`(() => {
    const active = document.activeElement;
    return !!active && document.getElementById('project-modal-overlay').contains(active);
  })()`);
  check('focus is no longer held by the closed dialog', !stillFocusedInDialog);

  // ---- 4. TIL import panel ----
  const tilOpen = await page.eval(`(() => {
    try {
      showTILImportPanel('Sample A, Vertical.TIL', [
        { name: 'cal_detailscan_qp', type: 'trace', pointCount: 2, data: [{ x: 30, y: 35 }, { x: 100, y: 40 }] },
      ], null, []);
      return document.getElementById('til-modal-overlay').classList.contains('active');
    } catch (err) { return String(err && err.message); }
  })()`);
  check('the TIL import panel opens', tilOpen === true, String(tilOpen));
  await pressEscape(page);
  st = await page.eval(stateOf('til-modal-overlay'));
  check('Escape closes the TIL import panel', !st.open, JSON.stringify(st));

  // ---- 5. Stacked dialogs: Escape belongs to the one on top ----
  await page.eval(`(() => {
    document.getElementById('btn-import-traces').click();
    return true;
  })()`);
  await sleep(200);
  await setFileInput(page, '#import-ws-input', [TIL_FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    return !!box && !/parsing/.test((box.querySelector('.iws-hint') || {}).textContent || '');
  })()`, { timeoutMs: 60000 });
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await sleep(400);
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
    const chip = box && box.querySelector('.iws-graph-chip');
    if (chip) chip.click();
    return !!chip;
  })()`);
  await sleep(400);
  check('a graph preview opens over the Import workspace',
    (await page.eval(stateOf('iws-graph-preview-overlay'))).open);
  await pressEscape(page);
  const afterFirst = {
    preview: await page.eval(stateOf('iws-graph-preview-overlay')),
    workspace: await page.eval(stateOf('import-ws-overlay')),
  };
  check('Escape closes only the preview on top', !afterFirst.preview.open && afterFirst.workspace.open,
    JSON.stringify(afterFirst));
  await pressEscape(page);
  st = await page.eval(stateOf('import-ws-overlay'));
  check('the next Escape closes the workspace underneath', !st.open, JSON.stringify(st));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll dialog Escape checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
