// Mobile touch walkthrough of the Report Documentation card at 390px: metadata
// field inputs, Manage Fields toggle/panel, custom-field add row and long values
// must fit the phone without sideways scrolling, with finger-sized controls.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-report-doc.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8927);
const CDP_PORT = Number(process.env.CDP_PORT || 9627);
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
    const p = LDV.normalizeProjectShape({
      name: 'Mobile report doc', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.metaFieldVisible = { eut:true, equipmentId:true, serialNumber:true, operationCondition:true, polarity:true, operatingMode:true, client:true, operator:true, engineer:true, notes:true, customNotes:true };
    g.doc = { eut:'Engineering Prototype Block with a very long EUT name that should wrap', engineer:'Jane Doe', notes:'A long note', equipmentId:'EQ-12345', serialNumber:'SN-99999', operationCondition:'Room temp', polarity:'Horizontal', operatingMode:'Normal', client:'Acme Corp', operator:'John', customNotes:'Custom notes text', customFields:{ Temperature:'23 C', 'Very Long Custom Field Name':'value' } };
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    loadGraphIntoUI('g1'); renderTabBar(); updateProjectDisplay();
    renderMetaPanel();
    return true;
  })()`);
  await sleep(1200);

  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);

  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  const toggle = await boxesOf('#btn-meta-manage');
  check('Manage Fields toggle is finger-sized', toggle.length === 1 && toggle[0].w >= 40 && toggle[0].h >= 32 && toggle[0].right <= 390, JSON.stringify(toggle));

  const fields = await boxesOf('#meta-fields-container input, #meta-fields-container textarea');
  check('all documentation field inputs are at least 36px tall', fields.every(b => b.h >= 36) && fields.length > 0, `count=${fields.length}`);

  await page.eval(`document.getElementById('btn-meta-manage').click(); true`);
  await sleep(300);
  check('Manage Fields panel opens', await page.eval(`document.getElementById('meta-manage-panel').classList.contains('active')`));

  const checks = await boxesOf('#meta-manage-panel input[type="checkbox"]');
  check('Manage Fields checkboxes are at least 24x24', allBig(checks) && checks.length > 0, `count=${checks.length}`);

  const addInput = await boxesOf('.meta-add-custom-row input');
  const addBtn = await boxesOf('.meta-add-custom-row .btn');
  check('custom-field add row input and button are finger-sized',
    addInput.length === 1 && addInput[0].h >= 36 && addBtn.length === 1 && addBtn[0].h >= 36, JSON.stringify({addInput, addBtn}));

  check('no uncaught exceptions were logged', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}
if (failures > 0) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log('all checks passed');