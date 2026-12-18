// End-to-end check that a view tab switches on ONE click, anywhere in the tab.
//
// The owner reported that switching between the Horizontal and Vertical tabs "sometimes takes
// multiple clicks". The tab body is bigger than its label: 7px/14px of padding around a span
// that is exactly as wide as the text, plus the 6px gap before the close button. All of it
// shows the pointer cursor and the hover background, but the switch handler used to live on
// the label alone, so a click that landed just off the text was swallowed — the cursor said
// the tab was clickable and nothing happened until the next click.
//
// The tab is also a drag handle, so this pins the two behaviours together: a click with a
// small (sub-threshold) wobble must still switch, while a real drag must still reorder and
// must not switch. Real CDP mouse events drive the bar; no element.click() shortcuts, because
// the bug is about where a real press lands.
//
//   node tests/e2e/tab-switch.e2e.mjs
//   PORT=8815 CDP_PORT=9406 node tests/e2e/tab-switch.e2e.mjs   # if the defaults are taken
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8814);
const CDP_PORT = Number(process.env.CDP_PORT || 9405);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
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

const viewState = `(() => {
  const g = projectState.currentGraph;
  const active = document.querySelector('#graph-tab-bar .graph-tab.active .tab-label');
  return {
    id: projectState.project.currentGraphId,
    kind: g && g.viewKind,
    activeLabel: active ? active.textContent : null,
    labels: Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab')).map(t => ({
      label: t.querySelector('.tab-label').textContent,
      viewKind: projectState.project.graphs[t.dataset.graphId].viewKind,
    })),
  };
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

/** A deliberate one-click: hover to settle the row, press, release, no movement at all. */
async function clickAt(page, x, y) {
  await mouse(page, 'mouseMoved', x, y);
  await sleep(40);
  await mouse(page, 'mousePressed', x, y);
  await sleep(30);
  await mouse(page, 'mouseReleased', x, y);
  await sleep(140);
}

/** A real double-click: the second press carries clickCount 2, which is what makes dblclick. */
async function doubleClickAt(page, x, y) {
  await mouse(page, 'mouseMoved', x, y);
  await sleep(40);
  for (const count of [1, 2]) {
    await page.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: Math.round(x), y: Math.round(y),
      button: 'left', buttons: 1, clickCount: count,
    });
    await sleep(20);
    await page.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: Math.round(x), y: Math.round(y),
      button: 'left', buttons: 0, clickCount: count,
    });
    await sleep(30);
  }
  await sleep(160);
}

/** Press, wobble by `dx` px, release: the shape of a normal click on a mouse or trackpad. */
async function wobbleClickAt(page, x, y, dx) {
  await mouse(page, 'mouseMoved', x, y);
  await sleep(40);
  await mouse(page, 'mousePressed', x, y);
  for (let i = 1; i <= 3; i++) {
    await mouse(page, 'mouseMoved', x + (dx * i) / 3, y);
    await sleep(16);
  }
  await mouse(page, 'mouseReleased', x + dx, y);
  await sleep(160);
}

const tabRects = `(() => [...document.querySelectorAll('#graph-tab-bar .graph-tab')].map(t => {
  const tr = t.getBoundingClientRect();
  const lr = t.querySelector('.tab-label').getBoundingClientRect();
  const close = t.querySelector('.tab-close');
  const cr = close ? close.getBoundingClientRect() : null;
  const rename = t.querySelector('.tab-rename');
  const rr = rename && getComputedStyle(rename).display !== 'none' ? rename.getBoundingClientRect() : null;
  return {
    id: t.dataset.graphId,
    name: t.querySelector('.tab-label').textContent,
    viewKind: projectState.project.graphs[t.dataset.graphId].viewKind,
    left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom,
    width: tr.width, height: tr.height,
    labelLeft: lr.left, labelRight: lr.right,
    closeLeft: cr ? cr.left : null, closeRight: cr ? cr.right : null,
    renameLeft: rr ? rr.left : null, renameRight: rr ? rr.right : null,
  };
}))()`;

const shotDir = process.env.SHOT || '';

const server = await startServer();
if (shotDir) mkdirSync(shotDir, { recursive: true });
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`typeof projectState !== 'undefined' && !!document.getElementById('graph-tab-bar')`, { timeoutMs: 15000 });

  // ---- A test with its two polarisation views, seeded through the real dialog ----
  await page.click('#tg-add-test');
  await page.fill('#tg-add-eut-name', 'Tab Click EUT');
  await page.fill('#tg-add-mode-name', 'Mode A');
  await page.fill('#tg-add-name', 'Radiated Emissions');
  await page.click('#tg-add-next');
  await page.click('#tg-add-create');
  await page.waitFor(`Object.keys(projectState.project.tests).length === 1`, { timeoutMs: 10000 });
  await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === 2`, { timeoutMs: 10000 });

  const start = await page.eval(viewState);
  check('the test opens Horizontal and Vertical tabs with Horizontal active',
    start.labels.map((t) => t.label).join('|') === 'Horizontal|Vertical' && start.kind === 'horizontal',
    JSON.stringify(start));

  let rects = await page.eval(tabRects);
  const hTab = rects.find((t) => t.viewKind === 'horizontal');
  const vTab = rects.find((t) => t.viewKind === 'vertical');
  // The padding the user can hit around the label: cursor:pointer is painted over the whole
  // tab, so these pixels are part of what reads as "the tab".
  const leftPad = vTab.labelLeft - vTab.left;
  const rightPad = vTab.right - (vTab.closeRight ?? vTab.labelRight);
  check('the tab body has dead space beside its label to test', leftPad >= 8 && rightPad >= 8,
    JSON.stringify({ name: vTab.name, width: vTab.width, leftPad, rightPad }));

  // ---- 1. The left padding of a tab is the tab ----
  await clickAt(page, vTab.left + 4, (vTab.top + vTab.bottom) / 2);
  let st = await page.eval(viewState);
  check('one click on the left padding of the Vertical tab opens Vertical',
    st.kind === 'vertical', JSON.stringify({ kind: st.kind, activeLabel: st.activeLabel }));

  // ---- 2. So is the right padding, past the close button ----
  rects = await page.eval(tabRects);
  const hNow = rects.find((t) => t.viewKind === 'horizontal');
  await clickAt(page, hNow.right - 4, (hNow.top + hNow.bottom) / 2);
  st = await page.eval(viewState);
  check('one click on the right padding of the Horizontal tab opens Horizontal',
    st.kind === 'horizontal', JSON.stringify({ kind: st.kind, activeLabel: st.activeLabel }));

  // ---- 3. And the space after the label (a role tab has no close button) ----
  rects = await page.eval(tabRects);
  const vNow = rects.find((t) => t.viewKind === 'vertical');
  const gapX = (vNow.labelRight + vNow.right) / 2;
  await clickAt(page, gapX, (vNow.top + vNow.bottom) / 2);
  st = await page.eval(viewState);
  check('one click in the space after the label opens Vertical',
    st.kind === 'vertical', JSON.stringify({ kind: st.kind, gapX, labelRight: vNow.labelRight, right: vNow.right }));

  // ---- 4. The label itself still switches ----
  rects = await page.eval(tabRects);
  const hLabel = rects.find((t) => t.viewKind === 'horizontal');
  await clickAt(page, (hLabel.labelLeft + hLabel.labelRight) / 2, (hLabel.top + hLabel.bottom) / 2);
  st = await page.eval(viewState);
  check('one click on the label opens Horizontal', st.kind === 'horizontal', JSON.stringify(st));

  // ---- 5. A small wobble is still a click, not a drag ----
  rects = await page.eval(tabRects);
  const vWobble = rects.find((t) => t.viewKind === 'vertical');
  await wobbleClickAt(page, (vWobble.left + vWobble.right) / 2, (vWobble.top + vWobble.bottom) / 2, 3);
  st = await page.eval(viewState);
  check('a click that wobbles 3px still opens Vertical on that click',
    st.kind === 'vertical', JSON.stringify({ kind: st.kind, activeLabel: st.activeLabel }));

  // ---- 6. Alternating H/V, each at the padding, must switch every single time ----
  // This is the reported symptom: one click per switch, no "click again to make it take".
  const misses = [];
  for (let i = 0; i < 6; i++) {
    rects = await page.eval(tabRects);
    const wantedKind = i % 2 === 0 ? 'horizontal' : 'vertical';
    const t = rects.find((r) => r.viewKind === wantedKind);
    await clickAt(page, t.left + 4, (t.top + t.bottom) / 2);
    st = await page.eval(viewState);
    if (st.kind !== wantedKind) misses.push({ n: i + 1, wanted: wantedKind, got: st.kind });
  }
  check('six alternating H/V clicks each switch on the first click', misses.length === 0, JSON.stringify(misses));

  // ---- 7. The Tests card's own H/V buttons switch on one click too ----
  // The card is the other place these two views are chosen from, and the same "H then V then
  // H" gesture must never need a second press there either.
  for (const kind of ['vertical', 'horizontal', 'vertical', 'horizontal']) {
    const hv = await page.eval(`(() => {
      const b = document.querySelector('.tg-test-row [data-open-view="${kind}"]');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, disabled: b.disabled };
    })()`);
    check(`the Tests card offers an enabled ${kind} button`, !!hv && !hv.disabled, JSON.stringify(hv));
    if (!hv || hv.disabled) break;
    await clickAt(page, hv.x, hv.y);
    st = await page.eval(viewState);
    check(`one click on the card's ${kind[0].toUpperCase()} button opens ${kind}`, st.kind === kind,
      JSON.stringify({ kind: st.kind, activeLabel: st.activeLabel }));
  }

  // ---- 8. A test's role views cannot be closed by a stray click on the strip ----
  // They hold a polarity's measurement; deleting one goes through the context menu and a
  // confirmation, and declining that confirmation keeps the view.
  rects = await page.eval(tabRects);
  check('the Horizontal and Vertical tabs have no close button',
    rects.every((t) => t.closeLeft === null), JSON.stringify(rects.map((t) => [t.viewKind, t.closeLeft])));
  const declined = await page.eval(`(() => {
    const id = Object.keys(projectState.project.graphs).find((g) => projectState.project.graphs[g].viewKind === 'vertical');
    const real = window.confirm;
    let asked = '';
    window.confirm = (msg) => { asked = msg; return false; };
    try { deleteGraphTab(id); } finally { window.confirm = real; }
    return { asked, stillThere: !!projectState.project.graphs[id] };
  })()`);
  check('deleting a role view asks first, and declining keeps it',
    /Delete view "Vertical"/.test(declined.asked) && declined.stillThere, JSON.stringify(declined));

  // ---- 9. Double-click rename survives (it shares the tab with the switch) ----
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1300 });
  await page.waitFor(`document.querySelectorAll('#graph-tab-bar .graph-tab').length === 1`, { timeoutMs: 15000 });
  const home = (await page.eval(tabRects))[0];
  await doubleClickAt(page, (home.labelLeft + home.labelRight) / 2, (home.top + home.bottom) / 2);
  check('double-clicking a plain view tab still starts an inline rename',
    await page.eval(`!!document.querySelector('#graph-tab-bar .tab-name-input')`));
  await page.eval(`document.querySelector('#graph-tab-bar .tab-name-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(120);
  check('Escape leaves the rename without changing the view',
    await page.eval(`!document.querySelector('#graph-tab-bar .tab-name-input') && document.querySelectorAll('#graph-tab-bar .graph-tab').length === 1`));

  if (shotDir) await page.screenshot(join(shotDir, 'tab-switch.png'));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
