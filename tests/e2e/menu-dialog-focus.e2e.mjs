// End-to-end check that closing a dialog which was opened from a menu item still hands
// focus back to a visible control. The "⋯ More" menu closes as soon as one of its items is
// clicked, so the item that opened the dialog no longer exists on screen: focus has to fall
// back to the menu's trigger button instead of the document body. Also checks that closing
// the menu itself (Escape, or picking an item) keeps focus on that trigger.
//
//   node tests/e2e/menu-dialog-focus.e2e.mjs
//   PORT=8833 CDP_PORT=9433 node tests/e2e/menu-dialog-focus.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8833);
const CDP_PORT = Number(process.env.CDP_PORT || 9433);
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

async function press(page, key, code, keyCode, modifiers = 0) {
  // Buttons only fire click on Enter/Space when the key produces text, as a real keyboard does.
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown', key, code, modifiers, text,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(80);
}

// A real pointer click at the element's on-screen centre. Programmatic el.click() would not
// move focus the way a user's click does, and this whole check is about focus.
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

const focusInfo = (overlayId) => `(() => {
  const active = document.activeElement;
  return {
    id: active ? (active.id || active.tagName.toLowerCase()) : null,
    isBody: !active || active === document.body,
    overlayOpen: document.getElementById(${JSON.stringify(overlayId)}).classList.contains('active'),
  };
})()`;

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

  // ---- 1. Open Project… from the "⋯ More" menu, dismiss with Escape ----
  await mouseClick(page, '#btn-file-menu');
  check('the More menu opens', await page.eval(`document.getElementById('file-menu-dropdown').classList.contains('active')`));
  await mouseClick(page, '#btn-project-load');
  let st = await page.eval(focusInfo('project-modal-overlay'));
  check('the Open Project dialog opens from the menu', st.overlayOpen, JSON.stringify(st));
  check('focus moves into the dialog', st.id !== null && !st.isBody, JSON.stringify(st));
  await press(page, 'Escape', 'Escape', 27);
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('Escape closes the dialog', !st.overlayOpen, JSON.stringify(st));
  check('focus lands on the More button, not on the page body', st.id === 'btn-file-menu', JSON.stringify(st));

  // ---- 2. Same path, dismissed with the dialog's Close button ----
  await mouseClick(page, '#btn-file-menu');
  await mouseClick(page, '#btn-project-load');
  await sleep(150);
  check('the dialog opens again', (await page.eval(focusInfo('project-modal-overlay'))).overlayOpen);
  await mouseClick(page, '#btn-proj-modal-close');
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('Close closes the dialog', !st.overlayOpen, JSON.stringify(st));
  check('focus returns to the More button', st.id === 'btn-file-menu', JSON.stringify(st));

  // ---- 3. Save As… from the menu returns to the same visible control ----
  await mouseClick(page, '#btn-file-menu');
  await mouseClick(page, '#btn-project-save-as-local');
  await sleep(200);
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('Save As… opens the dialog', st.overlayOpen, JSON.stringify(st));
  await press(page, 'Escape', 'Escape', 27);
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('focus returns to the More button after Save As…', st.id === 'btn-file-menu', JSON.stringify(st));

  // ---- 4. Keyboard path: open the menu with Enter, arrow down to Open…, press Enter ----
  await page.eval(`(() => { document.getElementById('btn-file-menu').focus(); return true; })()`);
  await press(page, 'Enter', 'Enter', 13);
  check('Enter opens the More menu', await page.eval(`document.getElementById('file-menu-dropdown').classList.contains('active')`));
  // Opening the menu already puts the keyboard on its first entry, so two ArrowDown
  // presses reach Open… (Save As… this browser → Save As… cloud → Open…).
  for (let i = 0; i < 2; i++) await press(page, 'ArrowDown', 'ArrowDown', 40);
  const itemId = await page.eval(`(() => {
    const active = document.activeElement;
    return active ? active.id : null;
  })()`);
  check('the keyboard reaches the Open… item inside the menu', itemId === 'btn-project-load', String(itemId));
  await press(page, 'Enter', 'Enter', 13);
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('Enter on the item opens the dialog', st.overlayOpen, JSON.stringify(st));
  await press(page, 'Escape', 'Escape', 27);
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('keyboard-opened dialog returns focus to the More button', st.id === 'btn-file-menu', JSON.stringify(st));

  // ---- 5. Closing the menu itself by Escape keeps focus on its trigger ----
  await page.eval(`(() => { document.getElementById('btn-file-menu').focus(); return true; })()`);
  await press(page, 'Enter', 'Enter', 13);
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  await press(page, 'Escape', 'Escape', 27);
  check('Escape closes the More menu',
    !(await page.eval(`document.getElementById('file-menu-dropdown').classList.contains('active')`)));
  st = await page.eval(focusInfo('project-modal-overlay'));
  check('Escape on the menu leaves focus on the More button', st.id === 'btn-file-menu', JSON.stringify(st));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll menu dialog focus checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
