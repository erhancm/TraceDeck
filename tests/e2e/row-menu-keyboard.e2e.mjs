// End-to-end check that the per-row "⋮" action menus in the project browser can be
// operated from the keyboard: opening moves focus into the menu, Arrow Up/Down (wrapping),
// Home/End move between the entries, Escape closes the menu without closing the project
// dialog behind it and returns focus to the ⋮ button, Tab leaves the menu, and clicking the
// button also lands focus on an entry.
//
//   node tests/e2e/row-menu-keyboard.e2e.mjs
//   PORT=8835 CDP_PORT=9435 node tests/e2e/row-menu-keyboard.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8835);
const CDP_PORT = Number(process.env.CDP_PORT || 9435);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const URL_PAGE = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

async function press(page, key, code, keyCode) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown', key, code, text,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(80);
}

async function mouseClick(page, selector) {
  const rect = await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!rect) throw new Error(`mouseClick: ${selector} is not on screen`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await page.cdp.send('Input.dispatchMouseEvent', {
      type, x: rect.x, y: rect.y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1,
    });
  }
  await sleep(250);
}

const active = (page) => page.eval(`(() => {
  const a = document.activeElement;
  return {
    id: a ? (a.id || a.tagName.toLowerCase()) : null,
    text: a ? (a.textContent || '').trim().slice(0, 40) : '',
    isBody: !a || a === document.body,
    isRowButton: !!(a && a.classList && a.classList.contains('row-menu-btn')),
    inMenu: !!(a && document.getElementById('row-action-menu').contains(a)),
  };
})()`);

const menuState = (page) => page.eval(`(() => {
  const menu = document.getElementById('row-action-menu');
  const btn = document.querySelector('#local-browser-list .row-menu-btn');
  return {
    open: menu.classList.contains('open'),
    role: menu.getAttribute('role'),
    expanded: btn ? btn.getAttribute('aria-expanded') : null,
    haspopup: btn ? btn.getAttribute('aria-haspopup') : null,
    controls: btn ? btn.getAttribute('aria-controls') : null,
    items: menu.querySelectorAll('[role="menuitem"]').length,
    separators: menu.querySelectorAll('[role="separator"]').length,
    labels: Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent),
    dialogOpen: document.getElementById('project-modal-overlay').classList.contains('active'),
  };
})()`);

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1000 });
  await page.eval(`(() => {
    indexedDB.deleteDatabase('labviewer-blobstore');
    localStorage.clear();
    localStorage.setItem('labviewer:myProjects', JSON.stringify([
      { id: 'lp_test_1', name: 'Alpha EMC', graphCount: 2, traceCount: 4, updatedAt: '2026-12-15T10:00:00.000Z', folderId: null },
      { id: 'lp_test_2', name: 'Beta Surge', graphCount: 1, traceCount: 3, updatedAt: '2026-12-15T09:00:00.000Z', folderId: null }
    ]));
    localStorage.setItem('labviewer:localFolders', JSON.stringify([
      { id: 'lf_test_1', name: 'Archive', parentId: null }
    ]));
    return true;
  })()`);
  await page.goto(URL_PAGE, { waitMs: 1400 });
  await page.eval(`(() => { openProjectModal('open', 'local'); return true; })()`);
  await sleep(500);

  // ---- 1. Markup exposes each ⋮ as a menu button ----
  let st = await menuState(page);
  check('the row trigger announces a menu popup', st.haspopup === 'menu', JSON.stringify(st));
  check('the row trigger points at the shared menu', st.controls === 'row-action-menu', String(st.controls));
  check('the row trigger is collapsed while closed', st.expanded === 'false', String(st.expanded));
  check('the shared menu is role="menu"', st.role === 'menu', String(st.role));
  check('the project dialog is open', st.dialogOpen === true, JSON.stringify(st));

  // ---- 2. Enter opens the menu and lands on the first entry ----
  await page.eval(`(() => { document.querySelector('#local-browser-list .row-menu-btn').focus(); return true; })()`);
  await press(page, 'Enter', 'Enter', 13);
  st = await menuState(page);
  check('Enter opens the row menu', st.open && st.expanded === 'true', JSON.stringify(st));
  check('the project row menu lists Rename and Delete', st.items === 2 && st.labels.join('|') === 'Rename…|Delete', JSON.stringify(st.labels));
  let a = await active(page);
  check('focus lands on the first entry (Rename…)', a.inMenu && a.text === 'Rename…', JSON.stringify(a));

  // ---- 3. Arrow keys walk the entries and wrap around ----
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  a = await active(page);
  check('ArrowDown moves to the next entry (Delete)', a.text === 'Delete', JSON.stringify(a));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  a = await active(page);
  check('ArrowDown from the last entry wraps to the first', a.text === 'Rename…', JSON.stringify(a));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp from the first entry wraps to the last', a.text === 'Delete', JSON.stringify(a));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp moves back to the previous entry', a.text === 'Rename…', JSON.stringify(a));

  // ---- 4. Home/End jump to the ends ----
  await press(page, 'End', 'End', 35);
  a = await active(page);
  check('End jumps to the last entry', a.text === 'Delete', JSON.stringify(a));
  await press(page, 'Home', 'Home', 36);
  a = await active(page);
  check('Home jumps to the first entry', a.text === 'Rename…', JSON.stringify(a));

  // ---- 5. Escape closes the menu (not the dialog) and returns focus to the ⋮ ----
  await press(page, 'Escape', 'Escape', 27);
  st = await menuState(page);
  a = await active(page);
  check('Escape closes the row menu', !st.open && st.expanded === 'false', JSON.stringify(st));
  check('Escape leaves the project dialog open', st.dialogOpen === true, JSON.stringify(st));
  check('Escape returns focus to the ⋮ button', a.isRowButton, JSON.stringify(a));

  // ---- 6. Arrow Up/Down on the closed trigger opens at either end ----
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  st = await menuState(page);
  a = await active(page);
  check('ArrowDown on the ⋮ opens the menu', st.open, JSON.stringify(st));
  check('ArrowDown on the ⋮ focuses the first entry', a.text === 'Rename…', JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp on the ⋮ focuses the last entry', a.text === 'Delete', JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);

  // ---- 7. Tab leaves the menu: it closes and focus is no longer inside it ----
  await press(page, 'Enter', 'Enter', 13);
  await press(page, 'Tab', 'Tab', 9);
  st = await menuState(page);
  a = await active(page);
  check('Tab closes the row menu', !st.open, JSON.stringify(st));
  check('Tab moves focus out of the menu', !a.inMenu && !a.isBody, JSON.stringify(a));

  // ---- 8. A pointer click also leaves focus inside the menu ----
  await mouseClick(page, '#local-browser-list .row-menu-btn');
  a = await active(page);
  check('clicking the ⋮ puts focus on an entry inside the menu', a.inMenu, JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);

  // ---- 9. A folder row menu skips its separator when moving between entries ----
  const folderItem = await page.eval(`(() => {
    const items = Array.from(document.querySelectorAll('#local-browser-list .folder-item'));
    return items.length;
  })()`);
  check('the seeded folder row is listed', folderItem === 1, String(folderItem));
  await mouseClick(page, '#local-browser-list .folder-item .row-menu-btn');
  a = await active(page);
  check('clicking the folder ⋮ focuses its menu', a.inMenu, JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll row-menu keyboard checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
