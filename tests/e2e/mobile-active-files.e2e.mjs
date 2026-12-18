// Mobile touch walkthrough of the Active Layer Order (active-files) card at 390px.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8981);
const CDP_PORT = Number(process.env.CDP_PORT || 9581);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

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
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(PORT, '127.0.0.1', () => ok(s));
});

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const g = LDV.createGraphShape('g1', 'Horizontal view', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = []; const amps = [];
    for (let i = 0; i <= 20; i++) { freqs.push(30 * Math.pow(1000/30, i/20)); amps.push(35 + 4*Math.sin(i/3)); }
    g.traces = [
      { id: 'g1-t1', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps },
      { id: 'g1-t2', label: 'Immunity', borderColor: '#ef4444', hidden: true, freqs, amps }
    ];
    const p = LDV.normalizeProjectShape({ name: 'Mobile active files', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true });
    projectState.project = p;
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    loadGraphIntoUI('g1'); tgRender(); updateProjectDisplay();
    if (traceMetadata.length === 0) {
      traceMetadata.push({ id: 't1', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps });
      traceMetadata.push({ id: 't2', label: 'Immunity', borderColor: '#ef4444', hidden: true, freqs, amps });
    }
    updateActiveFilesPanel();
    return true;
  })()`);
  await sleep(1200);

  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), cls: el.className };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);

  check('coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('no sideways overflow', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  const handles = await boxesOf('.card[data-resize-key="active-files"] .trace-drag-handle');
  console.log('handles', JSON.stringify(handles));
  check('drag handles >=32x36', handles.length > 0 && handles.every(b => b.w >= 32 && b.h >= 36), JSON.stringify(handles));

  const cbs = await boxesOf('.card[data-resize-key="active-files"] .trace-visibility-cb');
  console.log('cbs', JSON.stringify(cbs));
  check('checkboxes >=24x24', allBig(cbs), JSON.stringify(cbs));

  const swatches = await boxesOf('.card[data-resize-key="active-files"] .trace-color-swatch');
  console.log('swatches', JSON.stringify(swatches));
  check('color swatches >=32x32', swatches.length > 0 && swatches.every(b => b.w >= 32 && b.h >= 32), JSON.stringify(swatches));

  const removes = await boxesOf('.card[data-resize-key="active-files"] .remove-btn');
  console.log('removes', JSON.stringify(removes));
  check('remove buttons >=32x32', removes.length > 0 && removes.every(b => b.w >= 32 && b.h >= 32), JSON.stringify(removes));

  const inputs = await boxesOf('.card[data-resize-key="active-files"] .trace-rename-input');
  console.log('inputs', JSON.stringify(inputs));
  check('rename inputs height >=36', inputs.length > 0 && inputs.every(b => b.h >= 36), JSON.stringify(inputs));

  // tap sanity: tapping a remove button removes that row
  const before = await page.eval(`document.querySelectorAll('.card[data-resize-key="active-files"] .file-item').length`);
  const rc = await page.eval(`(() => { const el = document.querySelector('.card[data-resize-key="active-files"] .remove-btn'); el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2}; })()`);
  await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(rc.x), y: Math.round(rc.y), id: 0 }] });
  await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(500);
  const after = await page.eval(`document.querySelectorAll('.card[data-resize-key="active-files"] .file-item').length`);
  check('tapping remove deletes the row', after === before - 1, `before=${before} after=${after}`);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
} finally {
  try { await browser.close(); } catch {}
  server.close();
}
process.exitCode = failures ? 1 : 0;
