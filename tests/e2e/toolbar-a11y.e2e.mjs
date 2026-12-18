// Browser accessibility walkthrough of the viewer shell: keyboard project rename,
// labelled theme select, keyboard/ARIA layout menu, live save-status pill,
// announced drop overlay, focus-safe conflict/save-error banners, and a
// keyboard-safe transient Undo toast with contextual label and focus return.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/toolbar-a11y.e2e.mjs
//   PORT=8884 CDP_PORT=9474 node tests/e2e/toolbar-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8884);
const CDP_PORT = Number(process.env.CDP_PORT || 9474);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (path.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not mocked' })); return; }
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

async function press(page, key, code, keyCode) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown', key, code, text,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(160);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  // ---- 1. Main toolbar: project name, theme select, layout menu ----
  const toolbar = await page.eval(`(() => {
    const n = document.getElementById('project-name-display');
    const t = document.getElementById('theme-selector');
    const b = document.getElementById('btn-layout-menu');
    const m = document.getElementById('layout-menu');
    return {
      nameRole: n.getAttribute('role'), nameTab: n.tabIndex, nameLabel: n.getAttribute('aria-label'),
      nameTitle: n.getAttribute('title'), nameText: n.textContent.trim(),
      themeLabel: t.getAttribute('aria-label'),
      layoutRole: b.getAttribute('aria-haspopup'), layoutExpanded: b.getAttribute('aria-expanded'),
      layoutControls: b.getAttribute('aria-controls'), layoutLabel: b.getAttribute('aria-label'),
      menuRole: m.getAttribute('role'), menuLabel: m.getAttribute('aria-label'), menuHidden: m.hidden,
      items: Array.from(m.querySelectorAll('button[data-layout-action]')).map(x => ({
        role: x.getAttribute('role'), tab: x.tabIndex,
      })),
    };
  })()`);
  check('project name is a named keyboard button with the current name',
    toolbar.nameRole === 'button' && toolbar.nameTab === 0 && toolbar.nameText
      && toolbar.nameLabel.includes(toolbar.nameText) && /Press Enter to rename/.test(toolbar.nameLabel)
      && /Enter/.test(toolbar.nameTitle), JSON.stringify(toolbar));
  check('theme selector has an accessible name', toolbar.themeLabel === 'Theme', JSON.stringify(toolbar));
  check('layout button and menu expose menu semantics and states',
    toolbar.layoutRole === 'menu' && toolbar.layoutExpanded === 'false' && toolbar.layoutControls === 'layout-menu'
      && toolbar.layoutLabel === 'Panel layout' && toolbar.menuRole === 'menu'
      && toolbar.menuLabel === 'Panel layout' && toolbar.menuHidden === true
      && toolbar.items.length >= 4 && toolbar.items.every(i => i.role === 'menuitem' && i.tab === -1),
    JSON.stringify(toolbar));

  await page.eval(`document.getElementById('project-name-display').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  const editing = await page.eval(`({
    tag: document.activeElement.tagName, label: document.activeElement.getAttribute('aria-label'),
    focused: document.activeElement.tagName === 'INPUT',
  })`);
  check('Enter on the project name opens a labelled, focused rename field',
    editing.tag === 'INPUT' && editing.focused && editing.label === 'Project name', JSON.stringify(editing));
  await page.eval(`document.activeElement.value = 'Dock Renamed'; true`);
  await press(page, 'Enter', 'Enter', 13);
  const renamed = await page.eval(`(() => {
    const n = document.getElementById('project-name-display');
    return { text: n.textContent.trim(), label: n.getAttribute('aria-label'), focused: document.activeElement === n };
  })()`);
  check('Enter commits the rename, relabels the button and returns focus to it',
    renamed.text === 'Dock Renamed' && /Dock Renamed/.test(renamed.label) && renamed.focused, JSON.stringify(renamed));
  await press(page, 'Enter', 'Enter', 13);
  await page.eval(`document.activeElement.value = 'Discard Me'; true`);
  await press(page, 'Escape', 'Escape', 27);
  const cancelled = await page.eval(`(() => {
    const n = document.getElementById('project-name-display');
    return { text: n.textContent.trim(), focused: document.activeElement === n };
  })()`);
  check('Escape cancels the rename and returns focus to the name button',
    cancelled.text === 'Dock Renamed' && cancelled.focused, JSON.stringify(cancelled));

  await page.eval(`document.getElementById('btn-layout-menu').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  const opened = await page.eval(`({
    expanded: document.getElementById('btn-layout-menu').getAttribute('aria-expanded'),
    hidden: document.getElementById('layout-menu').hidden,
    active: document.activeElement.dataset.layoutAction || '',
  })`);
  check('opening the layout menu moves focus to its first item and sets aria-expanded',
    opened.expanded === 'true' && opened.hidden === false && opened.active === 'column-default', JSON.stringify(opened));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const moved = await page.eval(`document.activeElement.dataset.layoutAction || ''`);
  await press(page, 'End', 'End', 35);
  const ended = await page.eval(`document.activeElement.dataset.layoutAction || ''`);
  await press(page, 'Home', 'Home', 36);
  const homed = await page.eval(`document.activeElement.dataset.layoutAction || ''`);
  check('Arrow, Home and End move through layout items',
    moved === 'restore-columns' && ended === 'reset' && homed === 'column-default', JSON.stringify({ moved, ended, homed }));
  await press(page, 'Escape', 'Escape', 27);
  const closed = await page.eval(`({
    hidden: document.getElementById('layout-menu').hidden,
    expanded: document.getElementById('btn-layout-menu').getAttribute('aria-expanded'),
    focused: document.activeElement === document.getElementById('btn-layout-menu'),
  })`);
  check('Escape closes the layout menu and restores focus to its button',
    closed.hidden === true && closed.expanded === 'false' && closed.focused, JSON.stringify(closed));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  const fromEnd = await page.eval(`document.activeElement.dataset.layoutAction || ''`);
  check('ArrowUp on the closed layout button opens at the last item', fromEnd === 'reset', fromEnd);
  await press(page, 'Enter', 'Enter', 13);
  const afterAction = await page.eval(`({
    hidden: document.getElementById('layout-menu').hidden,
    expanded: document.getElementById('btn-layout-menu').getAttribute('aria-expanded'),
    focused: document.activeElement === document.getElementById('btn-layout-menu'),
  })`);
  check('choosing a layout item closes the menu and returns focus to its button',
    afterAction.hidden === true && afterAction.expanded === 'false' && afterAction.focused, JSON.stringify(afterAction));

  // ---- 2. Project status is a live region with a readable label ----
  const status = await page.eval(`(() => {
    const s = document.getElementById('project-status');
    const dot = s.querySelector('.project-status-dot');
    const prefix = s.querySelector('.tg-visually-hidden');
    return {
      role: s.getAttribute('role'), live: s.getAttribute('aria-live'), atomic: s.getAttribute('aria-atomic'),
      dotHidden: dot ? dot.getAttribute('aria-hidden') : null,
      prefix: prefix ? prefix.textContent.trim() : '',
      text: s.querySelector('span:last-child').textContent,
    };
  })()`);
  check('save-status pill is an atomic polite live region with a hidden "Project status" label',
    status.role === 'status' && status.live === 'polite' && status.atomic === 'true'
      && status.dotHidden === 'true' && status.prefix === 'Project status:' && !!status.text,
    JSON.stringify(status));
  const dirty = await page.eval(`(() => {
    markProjectDirty();
    const s = document.getElementById('project-status');
    return { cls: s.className, text: s.querySelector('span:last-child').textContent };
  })()`);
  check('status changes update the live pill text', dirty.cls.includes('unsaved') && dirty.text === 'unsaved', JSON.stringify(dirty));

  // ---- 3. Drop overlay is announced while files are dragged ----
  const drop = await page.eval(`(() => {
    const overlay = document.getElementById('global-drop-overlay');
    const before = getComputedStyle(overlay).display;
    const dt = new DataTransfer();
    dt.items.add(new File(['a,b'], 'trace.csv', { type: 'text/csv' }));
    window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
    const during = getComputedStyle(overlay).display;
    window.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt, relatedTarget: null, bubbles: true }));
    const after = getComputedStyle(overlay).display;
    return {
      role: overlay.getAttribute('role'), live: overlay.getAttribute('aria-live'), atomic: overlay.getAttribute('aria-atomic'),
      text: overlay.textContent.replace(/\\s+/g, ' ').trim(), before, during, after,
    };
  })()`);
  check('drop overlay is a polite live status shown on file drag and hidden on leave',
    drop.role === 'status' && drop.live === 'polite' && drop.atomic === 'true'
      && /Drop Anywhere to Import Signal Traces/.test(drop.text)
      && drop.before === 'none' && drop.during === 'flex' && drop.after === 'none', JSON.stringify(drop));

  // ---- 4. Conflict and save-error banners keep keyboard focus ----
  const conflict = await page.eval(`(() => {
    flagLocalSaveConflict();
    const b = document.getElementById('local-conflict-banner');
    const btn = document.getElementById('local-conflict-reload');
    btn.focus();
    const shown = { hidden: b.hidden, role: b.getAttribute('role'),
      buttons: Array.from(b.querySelectorAll('button')).map(x => x.textContent.trim()) };
    clearLocalSaveConflict();
    return { shown, hiddenAfter: b.hidden, focusedAfter: document.activeElement.id };
  })()`);
  check('conflict banner is an alert with named actions and returns focus when resolved',
    conflict.shown.hidden === false && conflict.shown.role === 'alert'
      && conflict.shown.buttons.length === 3 && conflict.hiddenAfter === true
      && conflict.focusedAfter === 'project-name-display', JSON.stringify(conflict));
  const saveError = await page.eval(`(() => {
    showLocalSaveFailure(new Error('disk full'));
    const b = document.getElementById('local-save-error-banner');
    const btn = document.getElementById('local-save-retry');
    btn.focus();
    const shown = { hidden: b.hidden, role: b.getAttribute('role'), text: b.textContent.replace(/\\s+/g, ' ').trim(),
      button: btn.textContent.trim() };
    clearLocalSaveFailure();
    return { shown, hiddenAfter: b.hidden, focusedAfter: document.activeElement.id };
  })()`);
  check('save-error banner is an alert with a Retry action and returns focus when cleared',
    saveError.shown.hidden === false && saveError.shown.role === 'alert'
      && /disk full/.test(saveError.shown.text) && saveError.shown.button === 'Retry save'
      && saveError.hiddenAfter === true && saveError.focusedAfter === 'project-name-display',
    JSON.stringify(saveError));

  // ---- 5. Transient toast: contextual label, focus return, Escape dismiss ----
  await page.eval(`document.getElementById('btn-project-save').focus(); true`);
  await page.eval(`window.__undone = 0; tgShowToast('Deleted test.', function () { window.__undone++; }); true`);
  const toastShown = await page.eval(`(() => {
    const t = document.getElementById('tg-toast');
    const u = document.getElementById('tg-toast-undo');
    return {
      hidden: t.hidden, role: t.getAttribute('role'), live: t.getAttribute('aria-live'),
      text: document.getElementById('tg-toast-text').textContent,
      label: t.getAttribute('aria-label'), undoHidden: u.hidden, undoLabel: u.getAttribute('aria-label'),
      focused: document.activeElement.id,
    };
  })()`);
  check('Undo toast announces its message, labels Undo with the action, and does not steal focus',
    toastShown.hidden === false && toastShown.role === 'status' && toastShown.live === 'polite'
      && toastShown.text === 'Deleted test.' && /Deleted test\. Undo available\./.test(toastShown.label)
      && toastShown.undoHidden === false && toastShown.undoLabel === 'Undo: Deleted test.'
      && toastShown.focused === 'btn-project-save', JSON.stringify(toastShown));
  await page.eval(`document.getElementById('tg-toast-undo').focus(); true`);
  await page.click('#tg-toast-undo');
  const undone = await page.eval(`({
    hidden: document.getElementById('tg-toast').hidden,
    undone: window.__undone,
    focused: document.activeElement.id,
  })`);
  check('Undo runs, hides the toast and returns focus to the opener button',
    undone.hidden === true && undone.undone === 1 && undone.focused === 'btn-project-save', JSON.stringify(undone));

  await page.eval(`document.getElementById('btn-project-save').focus(); window.__undone = 0;
    tgShowToast('Second change.', function () { window.__undone++; }); true`);
  await page.eval(`document.getElementById('tg-toast-undo').focus(); true`);
  await press(page, 'Escape', 'Escape', 27);
  const escaped = await page.eval(`({
    hidden: document.getElementById('tg-toast').hidden,
    undone: window.__undone,
    focused: document.activeElement.id,
  })`);
  check('Escape dismisses the toast without undoing and restores focus',
    escaped.hidden === true && escaped.undone === 0 && escaped.focused === 'btn-project-save', JSON.stringify(escaped));
} finally {
  await browser?.close().catch(() => {});
  await new Promise((r) => server.close(r));
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
