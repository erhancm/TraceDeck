// End-to-end check that a conducted-emission .TIL — 150 kHz–30 MHz, dBµV, an external-looking
// CISPR 11 limit — imports as the conducted test TILE draws, through the real Import Workspace.
//
// The file used is the owner's `data/01, CE, N, No Load.TIL`: a peak quickscan on the N line at
// no load. Its sweep and its QP/AVG limit tables are stored as Hz-valued doubles, and the old
// parser's "first value > 1 MHz means Hz" rule cut the curve off below 1 MHz and at 12 MHz.
// The window's Display Data also names a transient "Peak det" handle the document does not
// define, so the graph arrives with no resolvable trace unless the importer falls back to the
// detector sweep the file holds.
//
//   node tests/e2e/import-conducted.e2e.mjs
//   PORT=8825 CDP_PORT=9425 SHOT=tests/e2e/.shots/ce-import.png node tests/e2e/import-conducted.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = join(repo, 'data/01, CE, N, No Load.TIL');
const HTTP_PORT = Number(process.env.PORT || 8825);
const CDP_PORT = Number(process.env.CDP_PORT || 9425);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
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
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [TIL]);

  // ---- 1. The file is read as a conducted test: both limit tables now carry points ----
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`/9 traces \\+ 2 limit lines/.test(document.querySelector('#iws-file-list').textContent)`, { timeoutMs: 60000 });
  await page.eval(`(() => {
    const box = document.querySelectorAll('#iws-file-list .iws-file')[0];
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-graph-chip').length === 1`, { timeoutMs: 30000 });

  const chips = await page.eval(`Array.from(document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-graph-chip')).map(c => c.textContent)`);
  check('the file card offers the peak graph and drops the suspects table',
    chips.length === 1 && chips[0].includes('Results - PK'), JSON.stringify(chips));

  // ---- 2. Its preview draws the peak sweep and the QP limit at the conducted band ----
  await page.eval(`document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-graph-chip')[0].click()`);
  await page.waitFor(`(() => { const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure'); return !!c && c.width > 0; })()`, { timeoutMs: 30000 });
  await sleep(400);
  if (process.env.SHOT) {
    await page.screenshot(process.env.SHOT);
    console.log(`     screenshot: ${process.env.SHOT}`);
  }
  const preview = await page.eval(`(() => ({
    title: document.getElementById('iws-graph-preview-title').textContent,
    summary: document.getElementById('iws-graph-preview-summary').textContent,
    note: document.querySelector('#iws-graph-preview-chart .iws-gp-shot-note').textContent,
    addDisabled: document.getElementById('iws-graph-preview-add').disabled,
    ink: (() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let red = 0, blue = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] > 170 && d[i + 1] < 110 && d[i + 2] < 110) red++;
        if (d[i + 2] > 90 && d[i + 2] > d[i] + 40) blue++;
      }
      return { red, blue };
    })(),
  }))()`);
  check('the preview is the peak graph and stages one trace and one limit',
    preview.title.includes('Results - PK') && /1 trace \+ 1 limit line/.test(preview.summary),
    JSON.stringify({ title: preview.title, summary: preview.summary.slice(0, 120) }));
  check('the preview draws the detector sweep and the limit line',
    preview.ink.red > 500 && preview.ink.blue > 500,
    JSON.stringify(preview.ink));
  check('the note names the file\'s own limit object',
    /limit_qp/.test(preview.note) && /file’s own/.test(preview.note),
    JSON.stringify(preview.note.slice(0, 220)));
  check('the preview can be added', preview.addDisabled === false);

  // ---- 3. Add and commit: the view holds the full band and the standard's QP table ----
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await sleep(400);
  await page.eval(`document.getElementById('iws-commit').click()`);
  await page.waitFor(`(() => {
    const p = typeof projectState !== 'undefined' ? projectState.project : null;
    const g = p && p.graphs[p.currentGraphId];
    return !!g && (g.traces || []).length > 0;
  })()`, { timeoutMs: 30000 });
  await sleep(300);

  const model = await page.eval(`(() => {
    const p = projectState.project;
    const g = p.graphs[p.currentGraphId];
    return {
      traces: (g.traces || []).map(t => ({ label: t.label, n: t.freqs ? t.freqs.length : 0, x0: t.freqs && t.freqs[0], x1: t.freqs && t.freqs[t.freqs.length - 1] })),
      limits: Object.entries(g.limits || {})
        .filter(([k]) => k.startsWith('limit-imported-'))
        .map(([k, v]) => ({ label: v.label, n: (v.data || []).length, x0: v.data && v.data[0].x, x1: v.data && v.data[v.data.length - 1].x })),
      viewport: g.defaultViewport,
      mode: g.doc.operatingMode,
      serial: g.doc.serialNumber,
    };
  })()`);
  const trace = model.traces.find((t) => t.label === 'Peak detector');
  check('the committed trace is the full 150 kHz–30 MHz sweep',
    !!trace && trace.n >= 50000 && Math.abs(trace.x0 - 0.15) < 1e-6 && Math.abs(trace.x1 - 30) < 1e-6,
    JSON.stringify(trace));
  check('the committed view carries the CISPR 11 Class B QP limit',
    model.limits.length === 1 && /CISPR 11 Class B QP/.test(model.limits[0].label) && model.limits[0].n === 5,
    JSON.stringify(model.limits));
  check('Reset and the printed frame use the conducted band, not 30–1000 MHz',
    model.viewport.xMin === 0.15 && model.viewport.xMax === 30 && model.viewport.yMin === 0 && model.viewport.yMax === 80,
    JSON.stringify(model.viewport));
  check('the file\'s own conditions travel with the view',
    model.mode === 'No Load' && fingerprint(model.serial) === '23e1e23f8cf3f213',
    JSON.stringify({ mode: model.mode, serial: model.serial }));
  check('no page errors', page.errors.length === 0, JSON.stringify(page.errors.slice(0, 3)));

  await page.close();
} finally {
  await browser.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nconducted import: ok');
