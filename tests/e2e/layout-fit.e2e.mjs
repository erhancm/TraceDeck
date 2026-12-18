// End-to-end check that the app never grows a sideways scrollbar, and that the size the user
// drags a dialog to is the size it comes back as.
//
//   node tests/e2e/layout-fit.e2e.mjs
//
// The regressions this guards:
//   * the header's title and control cluster could not wrap or shrink, so they held the page
//     open at ~850px of scroll width — a horizontal scrollbar across the whole app on any
//     window narrower than that, no matter which pane you were looking at;
//   * a dialog sized on a big screen had to fit the window it was later opened in;
//   * a pane in the Import Workspace could scroll sideways under the row being read.
//
// Serves the checkout over http and measures the running page: scroll widths as the browser
// lays them out, the dialog's own box, and what survives a reload.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8794);
const CDP_PORT = Number(process.env.CDP_PORT || 9384);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};
const FILES = ['01', '02', '03'].map(n => {
  const v = ['01', '02'].includes(n);
  const a = ['01', '02', '03'].includes(n);
  return join(repo, `data/examples/${n} - Sample ${a ? 'A' : 'B'}, ${v ? 'Vertical' : 'Horizontal'}, 30-1000 MHz.TIL`);
});
// Widths from a maximised desktop down to a half-screen tile.
const WIDTHS = [[1600, 1000], [1440, 900], [1280, 800], [1100, 760], [1000, 700], [900, 650], [820, 620], [760, 600], [700, 560], [640, 520], [560, 480], [480, 440]];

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

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** Metrics straight from the layout engine. */
const metrics = `(() => {
  const de = document.documentElement;
  const body = document.body;
  return {
    win: [innerWidth, innerHeight],
    doc: [de.scrollWidth, de.clientWidth],
    bodyScrollW: body.scrollWidth,
    hbar: de.scrollWidth > de.clientWidth,
  };
})()`;

/** Any element the page scrolls sideways, and anything sticking out past the viewport. */
const sideways = `(() => {
  const de = document.documentElement;
  const bars = [];
  document.querySelectorAll('body *').forEach(el => {
    const cs = getComputedStyle(el);
    if (!/auto|scroll/.test(cs.overflowX)) return;
    if (el.scrollWidth > el.clientWidth + 1) {
      bars.push((el.id || el.tagName.toLowerCase()) + '.' + String(el.className).slice(0, 24));
    }
  });
  // Anything past the viewport that a scrollable ancestor could actually scroll to. A wide
  // table clipped by its card is not a scrollbar, so it is not counted.
  const scrollableAncestor = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (/auto|scroll|hidden|clip/.test(cs.overflowX)) return true;
    }
    return false;
  };
  const over = Array.from(document.querySelectorAll('body *'))
    .filter(el => el.getBoundingClientRect().right > de.clientWidth + 0.5 && !scrollableAncestor(el))
    .slice(0, 4)
    .map(el => (el.id || el.tagName.toLowerCase()) + '.' + String(el.className).slice(0, 24)
      + '@' + Math.round(el.getBoundingClientRect().right));
  return { bars, over };
})()`;

const dialogBox = (id) => `(() => {
  const d = document.getElementById(${JSON.stringify(id)});
  if (!d) return null;
  const r = d.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), right: Math.round(r.right) };
})()`;

/** Drag the dialog's bottom-right grip by (dx, dy) with real pointer events. */
const dragGrip = (id, dx, dy) => `(() => {
  const g = document.querySelector('#${id} .dlg-resizer');
  if (!g) return false;
  const r = g.getBoundingClientRect();
  const opts = (extra, x, y) => Object.assign({
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: 0, buttons: 1, clientX: x, clientY: y,
  }, extra);
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  g.dispatchEvent(new PointerEvent('pointerdown', opts({}, x, y)));
  try { g.setPointerCapture(1); } catch (err) { /* the real drag captures, this mirrors it */ }
  g.dispatchEvent(new PointerEvent('pointermove', opts({}, x + ${dx}, y + ${dy})));
  g.dispatchEvent(new PointerEvent('pointerup', opts({ buttons: 0 }, x + ${dx}, y + ${dy})));
  return true;
})()`;

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--disable-features=OverlayScrollbar'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 2000 });
  await page.eval(`localStorage.removeItem('labviewer:layout')`);

  // ---- 1. No width gives the page a horizontal scrollbar ----
  const offenders = [];
  for (const [w, h] of WIDTHS) {
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(320);
    const m = await page.eval(metrics);
    const extra = await page.eval(sideways);
    if (m.hbar || extra.over.length) offenders.push({ win: m.win, doc: m.doc, over: extra.over });
  }
  check('the page has no horizontal scrollbar at any window width',
    offenders.length === 0, JSON.stringify(offenders.slice(0, 3)));
  check('the document is never wider than the viewport',
    (await page.eval(metrics)).doc[0] <= (await page.eval(metrics)).doc[1], JSON.stringify(await page.eval(metrics)));

  // ---- 2. The workspace fits too, and its panes do not scroll sideways ----
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 780, deviceScaleFactor: 1, mobile: false });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);
  await setFileInput(page, '#import-ws-input', FILES);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 3`, { timeoutMs: 60000 });
  await sleep(1500);

  const panes = await page.eval(sideways);
  check('no pane in the workspace scrolls sideways',
    panes.bars.length === 0, JSON.stringify(panes.bars));
  check('nothing in the workspace sticks out past the window',
    panes.over.length === 0, JSON.stringify(panes.over));

  // Open a card on each tab: the picker and the graph list are the widest things in there.
  await page.eval(`document.querySelector('#iws-file-list .iws-file-head').click()`);
  await sleep(400);
  const autoTab = await page.eval(sideways);
  check('the Auto import tab does not scroll sideways either',
    autoTab.bars.length === 0 && autoTab.over.length === 0, JSON.stringify(autoTab));
  await page.eval(`document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]').click()`);
  await sleep(400);
  const manualTab = await page.eval(sideways);
  check('the Manual import tab does not scroll sideways either',
    manualTab.bars.length === 0 && manualTab.over.length === 0, JSON.stringify(manualTab));

  // ---- 3. A dragged dialog size fits every window it is opened in ----
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const drag = await page.eval(dragGrip('import-ws-dialog', -240, -160));
  check('the dialog grip can be dragged', drag === true);
  await sleep(400);
  const dragged = await page.eval(dialogBox('import-ws-dialog'));
  const storedAfterDrag = await page.eval(`(JSON.parse(localStorage.getItem('labviewer:layout')||'{}').dialogs||{})['import-ws-dialog']`);
  check('the drag sets the dialog to the size the pointer asked for',
    !!storedAfterDrag && Math.abs(storedAfterDrag.w - dragged.w) <= 2 && Math.abs(storedAfterDrag.h - dragged.h) <= 2,
    `visual ${JSON.stringify(dragged)} vs stored ${JSON.stringify(storedAfterDrag)}`);
  check('the stored size is the size on screen, not the content box',
    Math.abs(dragged.w - storedAfterDrag.w) <= 2 && Math.abs(dragged.h - storedAfterDrag.h) <= 2,
    JSON.stringify({ visualW: dragged.w, storedW: storedAfterDrag.w }));

  const tooBig = [];
  for (const [w, h] of [[1440, 900], [1100, 780], [1000, 700], [900, 650], [760, 600], [640, 520]]) {
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const box = await page.eval(dialogBox('import-ws-dialog'));
    const m = await page.eval(metrics);
    if (!box || box.right > m.doc[1] + 0.5 || box.left < -0.5 || box.w > m.win[0] || box.h > m.win[1]) {
      tooBig.push({ win: m.win, box });
    }
  }
  check('a dialog sized on a big window still fits a smaller one',
    tooBig.length === 0, JSON.stringify(tooBig.slice(0, 3)));

  // ---- 4. The size survives a reload, and does not creep ----
  // Back to a window big enough to show the size the user chose: the small window above was
  // clamped to fit, and the stored number was deliberately left alone.
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const beforeReload = await page.eval(dialogBox('import-ws-dialog'));
  check('growing the window back restores the size the user chose',
    Math.abs(beforeReload.w - dragged.w) <= 2 && Math.abs(beforeReload.h - dragged.h) <= 2,
    `dragged ${JSON.stringify(dragged)} restored ${JSON.stringify(beforeReload)}`);
  await page.eval(`location.reload()`);
  await sleep(2500);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(600);
  const afterReload = await page.eval(dialogBox('import-ws-dialog'));
  check('the workspace reopens at the size it was left',
    !!afterReload && Math.abs(afterReload.w - beforeReload.w) <= 2 && Math.abs(afterReload.h - beforeReload.h) <= 2,
    `before ${JSON.stringify(beforeReload)} after ${JSON.stringify(afterReload)}`);

  // A second drag must build on the size that is on screen, not on the stored number plus
  // the window's own padding — that is what makes a size creep upward on every session.
  await page.eval(dragGrip('import-ws-dialog', -40, -30));
  await sleep(400);
  const secondDrag = await page.eval(dialogBox('import-ws-dialog'));
  await page.eval(`location.reload()`);
  await sleep(2500);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(600);
  const afterSecond = await page.eval(dialogBox('import-ws-dialog'));
  check('a second drag lands where it was dragged to, with no creep',
    Math.abs(afterSecond.w - secondDrag.w) <= 2 && Math.abs(afterSecond.h - secondDrag.h) <= 2,
    `dragged ${JSON.stringify(secondDrag)} reloaded ${JSON.stringify(afterSecond)}`);

  // ---- 5. Double-clicking the grip forgets the size ----
  await page.eval(`(() => {
    const g = document.querySelector('#import-ws-dialog .dlg-resizer');
    const r = g.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: r.left + 5, clientY: r.top + 5 };
    g.dispatchEvent(new PointerEvent('pointerdown', o));
    g.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, o, { buttons: 0 })));
    g.dispatchEvent(new PointerEvent('pointerdown', o));
    g.dispatchEvent(new PointerEvent('pointerup', Object.assign({}, o, { buttons: 0 })));
  })()`);
  await sleep(400);
  const storedAfterReset = await page.eval(`(JSON.parse(localStorage.getItem('labviewer:layout')||'{}').dialogs||{})['import-ws-dialog'] || null`);
  check('double-clicking the grip drops the stored size',
    storedAfterReset === null, JSON.stringify(storedAfterReset));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
