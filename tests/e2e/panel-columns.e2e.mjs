// End-to-end check that a side column the user empties gives its space back.
//
//   node tests/e2e/panel-columns.e2e.mjs
//
// The regression this guards: a panel moved from the left column to the right created a third
// column, and moving that panel back to the left left the now-empty third column on the board
// at its old width — the centre stayed narrow for a column with nothing in it. The column's
// own resize handle made it look occupied, so the space was never reclaimed. A collapsed side
// column must now take no track, no gap and no width, and dragging to the edge of the board
// must open it again for a drop (and fold it away if the pointer leaves).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8796);
const CDP_PORT = Number(process.env.CDP_PORT || 9386);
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

let server, browser;
try {
  server = await startServer();
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });

  // What the board looks like right now: the used track widths, which sides are folded away,
  // which panels each column holds, and where the drag preview would land.
  const layout = () => page.eval(`(() => {
    const q = (sel) => document.querySelector(sel);
    const width = (el) => Math.round(el.getBoundingClientRect().width);
    const board = q('.dashboard');
    const left = q('.panel-column[data-column="left"]');
    const centre = q('.panel-column[data-column="center"]');
    const right = q('.panel-column[data-column="right"]');
    const panels = (el) => [...el.querySelectorAll('[data-resize-key]')].map((c) => c.dataset.resizeKey);
    const marker = q('.ldv-drop-point');
    return {
      board: width(board),
      left: width(left), centre: width(centre), right: width(right),
      tracks: getComputedStyle(board).gridTemplateColumns.split(/\\s+/).length,
      leftCollapsed: left.dataset.collapsed === 'true',
      rightCollapsed: right.dataset.collapsed === 'true',
      rightDisplay: getComputedStyle(right).display,
      leftPanels: panels(left), rightPanels: panels(right),
      dropColumn: marker && marker.parentElement ? marker.parentElement.dataset.column : null
    };
  })()`);

  // Pointer gestures in the page, the way a mouse would deliver them.
  const grab = (key) => page.eval(`(() => {
    const card = document.querySelector('.card[data-resize-key="${key}"]');
    const handle = card.querySelector(':scope > h3');
    const r = handle.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', isPrimary: true };
    handle.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: r.left + 12, clientY: r.top + 8 }));
    return { x: Math.round(r.left + 12), y: Math.round(r.top + 8) };
  })()`);
  const movePointer = (x, y) => page.eval(`window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', isPrimary: true, clientX: ${x}, clientY: ${y} }))`);
  const release = (x, y) => page.eval(`window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, buttons: 0, pointerId: 7, pointerType: 'mouse', isPrimary: true, clientX: ${x}, clientY: ${y} }))`);
  const waitForLayout = (expression) => page.waitFor(expression, { timeoutMs: 5000 });

  // The board's edges, so the gestures do not depend on the window being exactly 1600 wide.
  const board = await page.eval(`(() => {
    const r = document.querySelector('.dashboard').getBoundingClientRect();
    return { left: r.left, right: r.right };
  })()`);
  const RIGHT_EDGE = Math.round(board.right - 12);
  const LEFT_DROP = Math.round(board.left + 60);

  // ---- 1. A fresh layout uses two tracks: the right side is not on the board ----
  const fresh = await layout();
  check('a fresh layout has two tracks', fresh.tracks === 2, `tracks ${fresh.tracks}`);
  check('the unused right column is folded away',
    fresh.rightCollapsed && fresh.rightDisplay === 'none' && fresh.right === 0,
    `collapsed ${fresh.rightCollapsed} display ${fresh.rightDisplay} width ${fresh.right}`);
  check('the centre gets the width the folded column would have taken',
    Math.abs(fresh.centre - (fresh.board - fresh.left - 20)) <= 2,
    `centre ${fresh.centre}, board ${fresh.board}, left ${fresh.left}`);

  // ---- 2. Moving the only panel into the right column opens a third track ----
  await page.eval(`__ldv.move('marker-flags', 'right', 0)`);
  await waitForLayout(`document.querySelector('#column-right').dataset.collapsed === 'false'`);
  const opened = await layout();
  check('moving a panel to the right opens the column',
    opened.tracks === 3 && opened.right === 340 && !opened.rightCollapsed &&
    opened.rightPanels.join(',') === 'marker-flags',
    JSON.stringify({ tracks: opened.tracks, right: opened.right, panels: opened.rightPanels }));

  // ---- 3. Moving it back must fold the empty column away, not leave it behind ----
  await page.eval(`__ldv.move('marker-flags', 'left', 0)`);
  await waitForLayout(`document.querySelector('#column-right').dataset.collapsed === 'true'`);
  const folded = await layout();
  check('the emptied right column folds away',
    folded.rightCollapsed && folded.rightDisplay === 'none' && folded.right === 0,
    `collapsed ${folded.rightCollapsed} display ${folded.rightDisplay} width ${folded.right}`);
  check('the empty column leaves no track or gap behind', folded.tracks === 2, `tracks ${folded.tracks}`);
  check('the centre gets its width back',
    Math.abs(folded.centre - fresh.centre) <= 2,
    `centre ${folded.centre}, fresh ${fresh.centre}`);

  // ---- 4. A drag to the folded side opens it and shows the slot; leaving folds it ----
  await grab('marker-flags');
  await movePointer(RIGHT_EDGE, 320);
  await waitForLayout(`!!document.querySelector('.ldv-drop-point')`);
  const hovered = await layout();
  check('dragging to the folded right edge opens it and puts the slot there',
    hovered.right === 340 && hovered.tracks === 3 && hovered.dropColumn === 'right',
    JSON.stringify({ right: hovered.right, tracks: hovered.tracks, drop: hovered.dropColumn }));
  await movePointer(700, 320);
  await sleep(350);
  const withdrew = await layout();
  check('dragging away folds the column again',
    withdrew.rightCollapsed && withdrew.right === 0 && withdrew.tracks === 2 && withdrew.dropColumn === 'center',
    JSON.stringify({ collapsed: withdrew.rightCollapsed, drop: withdrew.dropColumn }));

  // ---- 5. Dropping it there, then dragging it back out, is the reported cycle ----
  await movePointer(RIGHT_EDGE, 320);
  await waitForLayout(`!!document.querySelector('.ldv-drop-point')`);
  await release(RIGHT_EDGE, 320);
  await waitForLayout(`document.querySelector('.panel-column[data-column="right"] [data-resize-key="marker-flags"]') !== null`);
  const droppedRight = await layout();
  check('the drop lands the panel in the right column',
    !droppedRight.rightCollapsed && droppedRight.rightPanels.join(',') === 'marker-flags',
    JSON.stringify(droppedRight.rightPanels));

  await grab('marker-flags');
  await movePointer(LEFT_DROP, 320);
  await sleep(350);
  await release(LEFT_DROP, 320);
  await waitForLayout(`document.querySelector('.panel-column[data-column="right"]').dataset.collapsed === 'true'`);
  const droppedBack = await layout();
  check('dragging the last panel out folds the column on the drop',
    droppedBack.rightCollapsed && droppedBack.right === 0 && droppedBack.tracks === 2 &&
    !droppedBack.rightPanels.length && Math.abs(droppedBack.centre - fresh.centre) <= 2,
    JSON.stringify({ collapsed: droppedBack.rightCollapsed, centre: droppedBack.centre }));

  // ---- 6. The folded state survives a reload; no phantom column comes back ----
  await page.eval('location.reload()');
  await waitForLayout(`typeof __ldv !== 'undefined' && document.querySelectorAll('.panel-column[data-column="right"] [data-resize-key]').length === 0`);
  await sleep(500);
  const reloaded = await layout();
  check('the folded column stays folded after a reload',
    reloaded.rightCollapsed && reloaded.right === 0 && reloaded.tracks === 2 &&
    Math.abs(reloaded.centre - fresh.centre) <= 2,
    JSON.stringify({ collapsed: reloaded.rightCollapsed, centre: reloaded.centre }));

  // ---- 7. The left side folds the same way, and comes back with its width ----
  await page.eval(`(() => {
    document.querySelectorAll('.panel-column[data-column="left"] [data-resize-key]')
      .forEach((card) => __ldv.move(card.dataset.resizeKey, 'center'));
  })()`);
  await waitForLayout(`document.querySelector('.panel-column[data-column="left"]').dataset.collapsed === 'true'`);
  const noLeft = await layout();
  check('emptying the left column folds it too',
    noLeft.leftCollapsed && noLeft.left === 0 && noLeft.tracks === 1 &&
    Math.abs(noLeft.centre - noLeft.board) <= 2,
    JSON.stringify({ collapsed: noLeft.leftCollapsed, tracks: noLeft.tracks, centre: noLeft.centre }));

  await page.eval(`__ldv.move('marker-flags', 'left', 0)`);
  await waitForLayout(`document.querySelector('.panel-column[data-column="left"]').dataset.collapsed === 'false'`);
  const reopened = await layout();
  check('a panel back in the left column reopens it at its width',
    !reopened.leftCollapsed && reopened.left === 340 && reopened.tracks === 2,
    JSON.stringify({ left: reopened.left, tracks: reopened.tracks }));

  check('the page logged no exceptions', page.errors.length === 0, page.errors.join(' | '));
} finally {
  if (browser) await browser.close();
  if (server) server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
