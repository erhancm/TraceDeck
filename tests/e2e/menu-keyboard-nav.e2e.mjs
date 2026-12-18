// End-to-end check that the "⋯ More" project menu can be operated from the keyboard:
// opening moves focus into the menu, Arrow Up/Down (wrapping), Home/End move between the
// entries (including the auto-save checkbox), Escape closes and returns focus to the
// trigger, Tab closes the menu and leaves it, and the toggle keeps aria-checked in sync.
//
//   node tests/e2e/menu-keyboard-nav.e2e.mjs
//   PORT=8834 CDP_PORT=9434 node tests/e2e/menu-keyboard-nav.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8834);
const CDP_PORT = Number(process.env.CDP_PORT || 9434);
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
    isBody: !a || a === document.body,
    inMenu: !!(a && document.getElementById('file-menu-dropdown').contains(a)),
  };
})()`);

const menuState = (page) => page.eval(`(() => {
  const menu = document.getElementById('file-menu-dropdown');
  const btn = document.getElementById('btn-file-menu');
  return {
    open: menu.classList.contains('active'),
    role: menu.getAttribute('role'),
    expanded: btn.getAttribute('aria-expanded'),
    haspopup: btn.getAttribute('aria-haspopup'),
    items: menu.querySelectorAll('[role="menuitem"]').length,
    toggles: menu.querySelectorAll('[role="menuitemcheckbox"]').length,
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
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1400 });

  // ---- 1. Markup exposes the menu as a menu ----
  let st = await menuState(page);
  check('the trigger announces a menu popup', st.haspopup === 'menu', JSON.stringify(st));
  check('the trigger is collapsed while closed', st.expanded === 'false', String(st.expanded));
  check('the dropdown is marked role="menu"', st.role === 'menu', String(st.role));
  check('all seven action rows are menuitems', st.items === 7, String(st.items));
  check('the auto-save row is a menuitemcheckbox', st.toggles === 1, String(st.toggles));
  check('nothing in the menu is focusable while closed',
    !(await page.eval(`document.getElementById('file-menu-dropdown').classList.contains('active')`)));

  // ---- 2. Enter opens the menu and lands on the first entry ----
  await page.eval(`(() => { document.getElementById('btn-file-menu').focus(); return true; })()`);
  await press(page, 'Enter', 'Enter', 13);
  st = await menuState(page);
  check('Enter opens the menu', st.open && st.expanded === 'true', JSON.stringify(st));
  let a = await active(page);
  check('focus lands on the first entry (Save As… this browser)',
    a.id === 'btn-project-save-as-local' && a.inMenu, JSON.stringify(a));

  // ---- 3. Arrow keys walk the entries and wrap around ----
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  a = await active(page);
  check('ArrowDown moves to the next entry', a.id === 'btn-cloud-save-as', JSON.stringify(a));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp moves back to the previous entry', a.id === 'btn-project-save-as-local', JSON.stringify(a));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp from the first entry wraps to the auto-save checkbox',
    a.id === 'chk-auto-save', JSON.stringify(a));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  a = await active(page);
  check('ArrowDown from the last entry wraps to the first', a.id === 'btn-project-save-as-local', JSON.stringify(a));

  // ---- 4. Home/End jump to the ends ----
  await press(page, 'End', 'End', 35);
  a = await active(page);
  check('End jumps to the last entry', a.id === 'chk-auto-save', JSON.stringify(a));
  await press(page, 'Home', 'Home', 36);
  a = await active(page);
  check('Home jumps to the first entry', a.id === 'btn-project-save-as-local', JSON.stringify(a));

  // ---- 5. Escape closes the menu and returns focus to the trigger ----
  await press(page, 'Escape', 'Escape', 27);
  st = await menuState(page);
  a = await active(page);
  check('Escape closes the menu', !st.open && st.expanded === 'false', JSON.stringify(st));
  check('Escape returns focus to the More button', a.id === 'btn-file-menu' && !a.isBody, JSON.stringify(a));

  // ---- 6. Arrow Up/Down on the closed trigger opens at either end ----
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  st = await menuState(page);
  a = await active(page);
  check('ArrowDown on the trigger opens the menu', st.open, JSON.stringify(st));
  check('ArrowDown on the trigger focuses the first entry', a.id === 'btn-project-save-as-local', JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  a = await active(page);
  check('ArrowUp on the trigger focuses the last entry', a.id === 'chk-auto-save', JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);

  // ---- 7. Tab leaves the menu: it closes and focus is no longer inside it ----
  await press(page, 'Enter', 'Enter', 13);
  await press(page, 'Tab', 'Tab', 9);
  st = await menuState(page);
  a = await active(page);
  check('Tab closes the menu', !st.open, JSON.stringify(st));
  check('Tab moves focus out of the menu', !a.inMenu && !a.isBody, JSON.stringify(a));

  // ---- 8. The auto-save toggle works from the keyboard and reports its state ----
  await page.eval(`(() => { document.getElementById('btn-file-menu').focus(); return true; })()`);
  await press(page, 'Enter', 'Enter', 13);
  await press(page, 'End', 'End', 35);
  const before = await page.eval(`document.getElementById('chk-auto-save').getAttribute('aria-checked')`);
  await press(page, ' ', 'Space', 32);
  const after = await page.eval(`(() => {
    const c = document.getElementById('chk-auto-save');
    return { checked: c.checked, aria: c.getAttribute('aria-checked'), pref: localStorage.getItem('labviewer:autoSaveEnabled') };
  })()`);
  check('Space toggles the auto-save checkbox', after.checked !== (before === 'true'), JSON.stringify(after));
  check('aria-checked follows the checkbox', after.aria === String(after.checked), JSON.stringify(after));
  check('the preference is persisted', after.pref === String(after.checked), JSON.stringify(after));
  await press(page, 'Escape', 'Escape', 27);

  // ---- 9. A pointer click leaves focus in the menu too ----
  await mouseClick(page, '#btn-file-menu');
  a = await active(page);
  check('clicking the trigger puts focus on an entry inside the menu', a.inMenu, JSON.stringify(a));
  await press(page, 'Escape', 'Escape', 27);
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll More-menu keyboard checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
