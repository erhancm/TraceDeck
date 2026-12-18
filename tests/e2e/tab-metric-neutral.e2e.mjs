// Active/hover tab styling must not change tab geometry.
//
// The active tab used to get bold text and only active/hovered tabs laid out the ✎ rename
// button, so switching or hovering changed a tab's width: neighbours jumped, and every
// in-place switch still had to re-measure overflow. This pins that tab widths/lefts stay
// identical across active switches and hover, the pencil only changes visibility, and a
// switch schedules no overflow measurement.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/tab-metric-neutral.e2e.mjs
//   PORT=8897 CDP_PORT=9497 node tests/e2e/tab-metric-neutral.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8897);
const CDP_PORT = Number(process.env.CDP_PORT || 9497);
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
      if (path.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not mocked"}'); return; }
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

const geometry = `(() => {
  const barTop = document.getElementById('graph-tab-bar-wrapper').getBoundingClientRect().top;
  return [...document.querySelectorAll('#graph-tab-bar .graph-tab')].map(t => {
  const r = t.getBoundingClientRect();
  const rename = t.querySelector('.tab-rename');
  return {
    id: t.dataset.graphId,
    width: +r.width.toFixed(2),
    left: +r.left.toFixed(2),
    top: +(r.top - barTop).toFixed(2),
    height: +r.height.toFixed(2),
    active: t.classList.contains('active'),
    renameVisibility: rename ? getComputedStyle(rename).visibility : null,
  };
  });
})()`;
const sameGeometry = (a, b) => JSON.stringify(a.map(({ id, width, left, top, height }) => [id, width, left, top, height]))
  === JSON.stringify(b.map(({ id, width, left, top, height }) => [id, width, left, top, height]));

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1100,900'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof LDV !== 'undefined' && typeof deserializeProject === 'function'`, { timeoutMs: 20000 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Tab metrics', currentGraphId: 'view-0', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const names = ['Overview', 'Conducted emissions run 1', 'Radiated', 'Efficiency sweep', 'Ambient background scan'];
    names.forEach((name, v) => {
      const g = LDV.createGraphShape('view-' + v, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: 'tr-' + v, label: 'Trace ' + v, borderColor: '#2563eb', hidden: false,
        freqs: [30, 100, 1000], amps: [40, 45, 35] }];
      p.graphs[g.id] = g;
    });
    p.currentGraphId = 'view-0';
    projectState.project = p;
    tgResetForProject();
    loadGraphIntoUI('view-0');
    renderTabBar();
    tgRender();
    updateProjectDisplay();
    return true;
  })()`);
  await sleep(500);

  const base = await page.eval(geometry);
  const activeBase = base.find((t) => t.active);
  check('the starting tab is active and shows its rename pencil',
    activeBase && activeBase.id === 'view-0' && activeBase.renameVisibility === 'visible', JSON.stringify(activeBase));
  check('inactive tabs keep the pencil space reserved but hidden',
    base.filter((t) => !t.active).every((t) => t.renameVisibility === 'hidden'),
    JSON.stringify(base.map((t) => [t.id, t.renameVisibility])));

  // Count overflow checks + rAF requests scheduled by a switch.
  await page.eval(`(() => {
    window.__raf = 0;
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb) => { window.__raf++; return origRaf(cb); };
    window.__overflowCalls = 0;
    const origOverflow = window.updateTabOverflowState;
    window.updateTabOverflowState = function () { window.__overflowCalls++; return origOverflow.apply(this, arguments); };
    document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-2"]').click();
    return true;
  })()`);
  await sleep(200);
  const afterSwitch = await page.eval(geometry);
  check('switching moves the active marker to view-2', afterSwitch.find((t) => t.active).id === 'view-2');
  check('switching does not change any tab width, left or occupied box', sameGeometry(base, afterSwitch),
    JSON.stringify({ before: base.map((t) => [t.id, t.width, t.left]), after: afterSwitch.map((t) => [t.id, t.width, t.left]) }));
  check('the newly active tab shows its pencil, the old one hides it',
    afterSwitch.find((t) => t.id === 'view-2').renameVisibility === 'visible'
    && afterSwitch.find((t) => t.id === 'view-0').renameVisibility === 'hidden');
  const calls = await page.eval(`({ overflow: window.__overflowCalls, raf: window.__raf })`);
  check('a view switch schedules no overflow re-measure', calls.overflow === 0 && calls.raf === 0, JSON.stringify(calls));

  // Hover an inactive tab with the real pointer: no geometry change.
  const center = await page.eval(`(() => {
    const r = document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-3"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y });
  await sleep(150);
  const afterHover = await page.eval(geometry);
  check('hovering an inactive tab reveals its pencil', afterHover.find((t) => t.id === 'view-3').renameVisibility === 'visible');
  check('hovering changes no tab width, left or occupied box', sameGeometry(base, afterHover),
    JSON.stringify({ before: base.map((t) => [t.id, t.width, t.left]), hover: afterHover.map((t) => [t.id, t.width, t.left]) }));

  // Keyboard switching also keeps geometry and skips the re-measure.
  await page.eval(`(() => {
    window.__overflowCalls = 0; window.__raf = 0;
    const tab = document.querySelector('#graph-tab-bar .graph-tab.active');
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  const afterKey = await page.eval(geometry);
  const keyCalls = await page.eval(`({ overflow: window.__overflowCalls, raf: window.__raf })`);
  check('keyboard view switch also keeps tab geometry', sameGeometry(base, afterKey)
    && afterKey.find((t) => t.active).id === 'view-3',
    JSON.stringify({ active: afterKey.find((t) => t.active)?.id }));
  check('keyboard view switch schedules no overflow re-measure', keyCalls.overflow === 0 && keyCalls.raf === 0, JSON.stringify(keyCalls));

  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
if (failures) process.exitCode = 1;
