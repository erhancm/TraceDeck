// Tab-strip scroll buttons (◀ ▶) must be layout-neutral.
//
// They used to be flex children toggled from display:none to display:inline-flex when
// has-overflow flipped, so showing/hiding them changed the bar's available width and
// reflowed every tab on that frame. Now they are overlaid on the wrapper (position:
// absolute) so the overflow flip is paint-only: the bar keeps the full wrapper width and
// tab geometry stays identical whether or not has-overflow is set. Tapping still scrolls.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/tab-scroll-overlay.e2e.mjs
//   PORT=8907 CDP_PORT=9507 node tests/e2e/tab-scroll-overlay.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8907);
const CDP_PORT = Number(process.env.CDP_PORT || 9507);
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

const seedScript = (count) => `(() => {
  const p = LDV.normalizeProjectShape({
    name: 'Scroll overlay', currentGraphId: 'view-0', graphs: {},
    sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
    showManualMarkers: true,
  });
  for (let v = 0; v < ${count}; v++) {
    const g = LDV.createGraphShape('view-' + v, 'Conducted emissions scan ' + v, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.traces = [{ id: 'tr-' + v, label: 'Trace ' + v, borderColor: '#2563eb', hidden: false,
      freqs: [30, 100, 1000], amps: [40, 45, 35] }];
    p.graphs[g.id] = g;
  }
  p.currentGraphId = 'view-0';
  projectState.project = p;
  tgResetForProject();
  loadGraphIntoUI('view-0');
  renderTabBar();
  return true;
})()`;

const snapshot = `(() => {
  const w = document.getElementById('graph-tab-bar-wrapper');
  const b = document.getElementById('graph-tab-bar');
  const l = document.getElementById('tab-scroll-left');
  const r = document.getElementById('tab-scroll-right');
  const wr = w.getBoundingClientRect();
  const lr = l.getBoundingClientRect();
  const rr = r.getBoundingClientRect();
  const shown = (el) => getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
  return {
    marked: w.classList.contains('has-overflow'),
    barWidth: +b.getBoundingClientRect().width.toFixed(2),
    barClientWidth: b.clientWidth,
    wrapperWidth: +wr.width.toFixed(2),
    tabs: [...document.querySelectorAll('#graph-tab-bar .graph-tab')].map(t => {
      const tr = t.getBoundingClientRect();
      return [t.dataset.graphId, +tr.left.toFixed(2), +tr.width.toFixed(2)];
    }),
    left: { shown: shown(l), position: getComputedStyle(l).position, width: +lr.width.toFixed(2), left: +lr.left.toFixed(2), right: +lr.right.toFixed(2), inside: lr.left >= wr.left - 0.5 && lr.right <= wr.right + 0.5 && lr.top >= wr.top - 0.5 && lr.bottom <= wr.bottom + 0.5 },
    right: { shown: shown(r), position: getComputedStyle(r).position, width: +rr.width.toFixed(2), left: +rr.left.toFixed(2), right: +rr.right.toFixed(2), inside: rr.left >= wr.left - 0.5 && rr.right <= wr.right + 0.5 && rr.top >= wr.top - 0.5 && rr.bottom <= wr.bottom + 0.5 },
    scrollLeft: b.scrollLeft,
  };
})()`;

const sameTabs = (a, b) => JSON.stringify(a.tabs) === JSON.stringify(b.tabs);

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1100,900'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof LDV !== 'undefined' && typeof loadGraphIntoUI === 'function'`, { timeoutMs: 20000 });

  await page.eval(seedScript(14));
  await sleep(500);
  const overflowing = await page.eval(snapshot);
  check('14 views overflow the bar and show both scroll buttons',
    overflowing.marked && overflowing.left.shown && overflowing.right.shown,
    JSON.stringify({ marked: overflowing.marked, left: overflowing.left.shown, right: overflowing.right.shown }));
  check('scroll buttons are absolutely positioned overlays, not flex children',
    overflowing.left.position === 'absolute' && overflowing.right.position === 'absolute',
    `${overflowing.left.position}/${overflowing.right.position}`);
  check('both buttons sit inside the wrapper',
    overflowing.left.inside && overflowing.right.inside,
    JSON.stringify({ left: overflowing.left, right: overflowing.right }));
  check('the bar takes the full wrapper width (no reserved button gutter)',
    Math.abs(overflowing.barWidth - overflowing.wrapperWidth) < 0.6,
    `${overflowing.barWidth} vs ${overflowing.wrapperWidth}`);
  check('at rest the first tab starts clear of the overlaid ◀ button',
    overflowing.tabs[0][1] >= overflowing.left.right - 0.5,
    `tabLeft=${overflowing.tabs[0][1]} btnRight=${overflowing.left.right}`);

  // Flip has-overflow off without changing the view set: geometry must not move.
  await page.eval(`document.getElementById('graph-tab-bar-wrapper').classList.remove('has-overflow'); true`);
  await sleep(100);
  const hidden = await page.eval(snapshot);
  check('hiding the buttons keeps the same bar width and tab geometry',
    !hidden.left.shown && !hidden.right.shown && hidden.barWidth === overflowing.barWidth && sameTabs(overflowing, hidden),
    JSON.stringify({ before: overflowing.barWidth, after: hidden.barWidth, tabsEqual: sameTabs(overflowing, hidden) }));
  await page.eval(`document.getElementById('graph-tab-bar-wrapper').classList.add('has-overflow'); true`);
  await sleep(100);
  const reshown = await page.eval(snapshot);
  check('showing the buttons again does not reflow tabs',
    reshown.left.shown && reshown.right.shown && sameTabs(overflowing, reshown),
    `tabsEqual=${sameTabs(overflowing, reshown)}`);

  // Tapping right/left still scrolls the strip.
  const beforeScroll = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  await page.eval(`document.getElementById('tab-scroll-right').click(); true`);
  await sleep(500);
  const afterScroll = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  check('clicking ▶ scrolls the tab strip', afterScroll > beforeScroll, `${beforeScroll} -> ${afterScroll}`);
  await page.eval(`document.getElementById('tab-scroll-left').click(); true`);
  await sleep(500);
  const backScroll = await page.eval(`document.getElementById('graph-tab-bar').scrollLeft`);
  check('clicking ◀ scrolls back', backScroll < afterScroll, `${afterScroll} -> ${backScroll}`);

  // Shrinking to 2 views clears overflow and hides buttons, still without moving tabs.
  await page.eval(seedScript(2));
  await sleep(500);
  const small = await page.eval(snapshot);
  check('two views clear has-overflow and hide both buttons',
    !small.marked && !small.left.shown && !small.right.shown,
    JSON.stringify({ marked: small.marked, left: small.left.shown, right: small.right.shown }));
  check('the non-overflow bar still spans the full wrapper',
    Math.abs(small.barWidth - small.wrapperWidth) < 0.6,
    `${small.barWidth} vs ${small.wrapperWidth}`);
} catch (err) {
  failures++;
  console.error('ERROR', err && err.stack || err);
} finally {
  try { if (browser) await browser.close(); } catch {}
  try { await new Promise((r) => server.close(r)); } catch {}
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
