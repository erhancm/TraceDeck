// Zoom-window rows and the report caption used to interpolate xMin/xMax/yMin/yMax
// straight into innerHTML. A shared .lvproj / snapshot can carry markup in those
// fields (validation checks only that zoomWindows is an array). This drives the
// viewer with hostile bounds and asserts the table and the report spec stay text.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/zoom-window-bounds-xss.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8955);
const CDP_PORT = Number(process.env.CDP_PORT || 9655);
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
      if (path.startsWith('/api/')) { res.writeHead(404).end('{"error":"not found"}'); return; }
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
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  const result = await page.eval(`(() => {
    const payload = '"><img src=x onerror="window.__xss=(window.__xss||0)+1">';
    const p = LDV.normalizeProjectShape({
      name: 'Zoom bounds XSS', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.traces = [{ id: 't1', label: 'Trace', borderColor: '#2563eb', hidden: false, freqs: [30, 1000], amps: [30, 60] }];
    g.zoomWindows = [{ name: payload, xMin: payload, xMax: payload, yMin: payload, yMax: payload, visible: true, enabled: true }];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1');
    window.__xss = 0;
    updateWindowsTable();
    const tbody = document.querySelector('#windows-table tbody');
    const spec = LDV.buildGraphReportSpec(p, ['g1'], {
      includePeaks: false, includeMarkers: false, showManualMarkers: false,
      generatedAt: '2026-12-18T00:00:00.000Z',
    });
    const html = spec.sections.flatMap(s => s.pages).map(pg => pg.bodyHtml).join('');
    return {
      tableImgs: tbody ? tbody.querySelectorAll('img').length : -1,
      tableText: tbody ? tbody.textContent : '',
      xss: window.__xss,
      reportHasRawImg: html.includes('<img'),
      reportHasEscapedImg: html.includes('&lt;img'),
    };
  })()`);
  await sleep(300);
  const xssAfter = await page.eval('window.__xss || 0');

  check('zoom-window table renders no injected img element', result.tableImgs === 0, JSON.stringify(result));
  check('zoom-window table shows the payload as literal text', result.tableText.includes('<img'), result.tableText.slice(0, 120));
  check('no event handler ran when the table rendered', xssAfter === 0, String(xssAfter));
  check('report zoom caption escapes hostile bounds', result.reportHasEscapedImg && !result.reportHasRawImg, JSON.stringify(result));

  await browser.close();
} finally {
  server.close();
}
process.exit(failures ? 1 : 0);
