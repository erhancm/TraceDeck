// End-to-end check of dragging view tabs to reorder them.
//
// The tab order is not just a DOM detail: projectState.project.graphs' key order is what
// renderTabBar, the overflow list and a saved project all read. This drives the real bar with
// CDP mouse events and asserts, while the gesture is in flight and after it lands, that:
//
//   • a lifted copy follows the pointer while the source tab becomes a dashed slot,
//   • the tabs it passes FLIP to their new slots (a running WAAPI animation),
//   • the model is not reordered until the drop, then DOM and model agree and the project is
//     marked dirty,
//   • the dropped copy settles before the real tab reappears,
//   • a save serializes the new order, a click still switches views, and view-only refuses.
//
//   node tests/e2e/tab-reorder.e2e.mjs
//   PORT=8805 CDP_PORT=9397 node tests/e2e/tab-reorder.e2e.mjs   # if the defaults are taken
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8804);
const CDP_PORT = Number(process.env.CDP_PORT || 9396);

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

const stateExpr = `(() => {
  const tabs = Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab'));
  const bar = document.getElementById('graph-tab-bar');
  const ghost = document.querySelector('.tab-drag-ghost');
  return {
    ids: tabs.map(t => t.dataset.graphId),
    names: tabs.map(t => (t.querySelector('.tab-label') || {}).textContent || ''),
    modelIds: Object.keys(projectState.project.graphs),
    activeId: projectState.project.currentGraphId,
    dirty: projectDirty,
    ghost: !!ghost,
    ghostSettling: !!(ghost && ghost.classList.contains('tab-drag-ghost-settling')),
    ghostTransform: ghost ? ghost.style.transform : '',
    source: !!document.querySelector('#graph-tab-bar .graph-tab.tab-drag-source'),
    frozen: tabs.some(t => t.style.width !== ''),
    bodyReordering: document.body.classList.contains('tab-reordering'),
    animations: Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab:not(.tab-drag-source)'))
      .map(t => t.getAnimations().length),
    scrollLeft: bar.scrollLeft,
    status: (document.getElementById('project-status') || {}).textContent || '',
  };
})()`;

const rectExpr = (index) => `(() => {
  const t = document.querySelectorAll('#graph-tab-bar .graph-tab')[${index}];
  if (!t) return null;
  const r = t.getBoundingClientRect();
  return { id: t.dataset.graphId, x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, width: r.width };
})()`;

async function mouse(page, type, x, y) {
  await page.cdp.send('Input.dispatchMouseEvent', {
    type,
    x: Math.round(x),
    y: Math.round(y),
    button: type === 'mouseMoved' ? 'none' : 'left',
    buttons: type === 'mouseReleased' ? 0 : 1,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
}

const TAB_ANIM_COUNT = `Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab:not(.tab-drag-source)'))
  .reduce((n, t) => n + t.getAnimations().length, 0)`;

/** Move the mouse in steps, sampling after each move whether a FLIP is currently running. */
async function moveTo(page, x, y, steps = 6, wait = 18) {
  const from = await page.eval(`(window.__tabDragLast || { x: ${x}, y: ${y} })`);
  let sawAnimation = false;
  for (let i = 1; i <= steps; i++) {
    const px = from.x + ((x - from.x) * i) / steps;
    const py = from.y + ((y - from.y) * i) / steps;
    await mouse(page, 'mouseMoved', px, py);
    await page.eval(`window.__tabDragLast = { x: ${px}, y: ${py} }`);
    if (await page.eval(TAB_ANIM_COUNT) > 0) sawAnimation = true;
    await sleep(wait);
  }
  return sawAnimation;
}

const server = await startServer();
const shotDir = process.env.SHOT || '';
if (shotDir) mkdirSync(shotDir, { recursive: true });
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.waitFor(`typeof projectState !== 'undefined' && !!document.getElementById('graph-tab-bar')`, { timeoutMs: 15000 });
  // A fresh throwaway profile already starts empty; clearing and reloading keeps the test
  // independent of anything a previous run in a reused profile might have restored.
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`typeof projectState !== 'undefined' && document.querySelectorAll('#graph-tab-bar .graph-tab').length >= 1`, { timeoutMs: 15000 });

  // Four views, so the bar has something to reorder. Each + click switches to the new tab.
  for (let i = 0; i < 3; i++) {
    await page.click('#graph-tab-bar .graph-tab-add', { index: 0 });
    await sleep(180);
  }
  await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === 4`, { timeoutMs: 5000 });

  const before = await page.eval(stateExpr);
  check('four view tabs are present', before.ids.length === 4, before.names.join(' | '));
  check('the tab bar and model start in the same order', before.ids.join('|') === before.modelIds.join('|'));

  const first = await page.eval(rectExpr(0));
  const last = await page.eval(rectExpr(3));
  const activeBefore = before.activeId;

  // ---- Esc cancels a drag, putting the tab back and leaving the model alone ----
  const escThird = await page.eval(rectExpr(2));
  await mouse(page, 'mousePressed', first.x, first.y);
  await page.eval(`window.__tabDragLast = { x: ${first.x}, y: ${first.y} }`);
  await moveTo(page, escThird.x, first.y, 6, 20);
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(80);
  const cancelled = await page.eval(stateExpr);
  check('Esc removes the lifted copy and the dashed slot', !cancelled.ghost && !cancelled.source);
  check('Esc puts the tab back without touching the model',
    cancelled.ids.join('|') === before.ids.join('|') && cancelled.modelIds.join('|') === before.ids.join('|'),
    cancelled.ids.join(' | '));
  await mouse(page, 'mouseReleased', escThird.x, first.y);
  await sleep(160);
  const afterCancel = await page.eval(stateExpr);
  check('releasing after Esc does not switch views', afterCancel.activeId === activeBefore,
    JSON.stringify({ active: afterCancel.activeId, wanted: activeBefore }));

  // ---- The gesture ----
  await mouse(page, 'mousePressed', first.x, first.y);
  await page.eval(`window.__tabDragLast = { x: ${first.x}, y: ${first.y} }`);
  await moveTo(page, first.x + 40, first.y, 3, 22);

  const lift = await page.eval(stateExpr);
  check('a lifted copy follows the pointer', lift.ghost && !!lift.ghostTransform, lift.ghostTransform);
  check('the source tab becomes a dashed slot', lift.source);
  check('tab widths are frozen while dragging', lift.frozen && lift.bodyReordering);
  if (shotDir) await page.screenshot(join(shotDir, 'tab-reorder-lift.png'));

  // Cross the middle of the bar in several moves so a real slot change (and its FLIP) happens.
  const third = await page.eval(rectExpr(2));
  const sawFlip = await moveTo(page, third.x, first.y, 8, 30);
  const mid = await page.eval(stateExpr);
  check('the tabs passed by the slot animate to their new places', sawFlip, JSON.stringify(mid.animations));
  check('the model is not reordered until the drop', mid.modelIds.join('|') === before.ids.join('|'),
    mid.modelIds.join(' | '));
  check('dragging a tab does not switch the active view', mid.activeId === activeBefore);
  if (shotDir) await page.screenshot(join(shotDir, 'tab-reorder-mid.png'));

  await moveTo(page, last.right + 35, first.y, 6, 20);
  await mouse(page, 'mouseReleased', last.right + 35, first.y);

  const expected = before.ids.slice(1).concat(before.ids[0]);
  const dropped = await page.eval(stateExpr);
  check('the dropped copy settles into its slot', dropped.ghostSettling);
  check('the model takes the dropped order', dropped.modelIds.join('|') === expected.join('|'),
    dropped.modelIds.join(' | '));
  check('the tab bar shows the same order as the model', dropped.ids.join('|') === dropped.modelIds.join('|'));
  check('the reorder marks the project dirty', dropped.dirty === true, `was ${before.dirty}`);
  check('the active view is still the one that was open', dropped.activeId === activeBefore);

  await sleep(340);
  const settled = await page.eval(stateExpr);
  check('the lifted copy is gone and the tab is back in the bar',
    !settled.ghost && !settled.source && !settled.bodyReordering);
  check('the frozen widths are released', !settled.frozen);
  check('the final order is stable in the model and the DOM',
    settled.modelIds.join('|') === expected.join('|') && settled.ids.join('|') === expected.join('|'));
  if (shotDir) await page.screenshot(join(shotDir, 'tab-reorder-settled.png'));

  const saved = await page.eval('serializeProject().then(p => Object.keys(p.project.graphs))');
  check('a save serializes the dragged order', saved.join('|') === expected.join('|'), saved.join(' | '));

  // A drag must not swallow ordinary clicks: pick a tab that is not active and switch to it.
  const clickIndex = 1;
  const clickTarget = await page.eval(`document.querySelectorAll('#graph-tab-bar .graph-tab')[${clickIndex}].dataset.graphId`);
  await page.eval(`document.querySelectorAll('#graph-tab-bar .graph-tab')[${clickIndex}].querySelector('.tab-label').click()`);
  await sleep(220);
  const switched = await page.eval(stateExpr);
  check('clicking a tab still switches views after a drag', switched.activeId === clickTarget,
    JSON.stringify({ active: switched.activeId, wanted: clickTarget }));

  // ---- View-only refuses the gesture (and leaves the order alone) ----
  await page.eval('LDV.setViewOnly(true); renderTabBar();');
  await sleep(120);
  const roBefore = await page.eval(stateExpr);
  const roFirst = await page.eval(rectExpr(0));
  const roLast = await page.eval(rectExpr(3));
  await mouse(page, 'mousePressed', roFirst.x, roFirst.y);
  await moveTo(page, roLast.right + 25, roFirst.y, 6, 20);
  const roDuring = await page.eval(stateExpr);
  await mouse(page, 'mouseReleased', roLast.right + 25, roFirst.y);
  await sleep(120);
  const roAfter = await page.eval(stateExpr);
  check('a read-only view does not lift a tab', !roDuring.ghost && !roDuring.source);
  check('a read-only view keeps its order', roAfter.modelIds.join('|') === roBefore.modelIds.join('|'));
  await page.eval('LDV.setViewOnly(false); renderTabBar();');

  // ---- A full bar: holding the dragged tab near an edge scrolls it to a tab off-screen ----
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 700, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await sleep(300);
  for (let i = 0; i < 8; i++) {
    await page.click('#graph-tab-bar .graph-tab-add', { index: 0 });
    await sleep(120);
  }
  await page.eval(`document.getElementById('graph-tab-bar').scrollIntoView({ block: 'center' })`);
  await sleep(200);
  await page.eval(`document.getElementById('graph-tab-bar').scrollLeft = 0`);
  const wide = await page.eval(`(() => {
    const b = document.getElementById('graph-tab-bar');
    const r = b.getBoundingClientRect();
    return { count: b.querySelectorAll('.graph-tab').length, scrollWidth: b.scrollWidth, clientWidth: b.clientWidth,
      left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  })()`);
  check('many views overflow the bar', wide.scrollWidth > wide.clientWidth + 40, JSON.stringify(wide));

  const overFirst = await page.eval(rectExpr(0));
  await mouse(page, 'mousePressed', overFirst.x, overFirst.y);
  await page.eval(`window.__tabDragLast = { x: ${overFirst.x}, y: ${overFirst.y} }`);
  await moveTo(page, wide.right - 8, overFirst.y, 10, 20);
  const maxScroll = wide.scrollWidth - wide.clientWidth;
  await page.waitFor(`(() => {
    const b = document.getElementById('graph-tab-bar');
    return b.scrollLeft >= ${maxScroll} - 3;
  })()`, { timeoutMs: 4000 });
  const scrolled = await page.eval(stateExpr);
  check('holding a dragged tab at the edge scrolls the bar', scrolled.scrollLeft > 0, `scrollLeft=${scrolled.scrollLeft}`);
  await mouse(page, 'mouseReleased', wide.right - 8, overFirst.y);
  await sleep(340);
  const afterScroll = await page.eval(stateExpr);
  check('the auto-scrolled tab lands at the end',
    afterScroll.modelIds[afterScroll.modelIds.length - 1] === overFirst.id,
    JSON.stringify({ dragged: overFirst.id, last: afterScroll.modelIds[afterScroll.modelIds.length - 1] }));

  // ---- Reduced motion: reorder still works, without the FLIP/settle animations ----
  await page.cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  await page.eval(`document.getElementById('graph-tab-bar').scrollLeft = 0`);
  await sleep(120);
  const rmBefore = await page.eval(stateExpr);
  const rmFirst = await page.eval(rectExpr(0));
  const rmSecond = await page.eval(rectExpr(1));
  await mouse(page, 'mousePressed', rmFirst.x, rmFirst.y);
  await page.eval(`window.__tabDragLast = { x: ${rmFirst.x}, y: ${rmFirst.y} }`);
  await moveTo(page, rmSecond.x + 60, rmFirst.y, 5, 20);
  await mouse(page, 'mouseReleased', rmSecond.x + 60, rmFirst.y);
  await sleep(100);
  const rmAfter = await page.eval(stateExpr);
  const rmExpected = rmBefore.ids.slice(1, 2).concat(rmBefore.ids[0]).concat(rmBefore.ids.slice(2));
  check('reduced motion still reorders the views and cleans up',
    !rmAfter.ghost && !rmAfter.source && rmAfter.modelIds.join('|') === rmExpected.join('|'),
    JSON.stringify({ order: rmAfter.modelIds, expected: rmExpected, ghost: rmAfter.ghost }));
  await page.cdp.send('Emulation.setEmulatedMedia', { features: [] });

  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
