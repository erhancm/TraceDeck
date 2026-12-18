// Browser accessibility walkthrough of the Active Layer Order card and its data tables:
// list semantics, keyboard reorder (Alt+ArrowUp/Down) with focus retention and live
// announcements, keyboard "Move to view" context menu (Shift+F10 / Menu key, arrow keys,
// Enter/Space, Escape focus return), keyboard trace color palette, and table headers.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/active-layers-a11y.e2e.mjs
//   PORT=8885 CDP_PORT=9485 node tests/e2e/active-layers-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8885);
const CDP_PORT = Number(process.env.CDP_PORT || 9485);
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

const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

async function press(page, key, code, keyCode, modifiers = 0) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown', key, code, text, modifiers,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, modifiers,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(200);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1300'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1300, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Active layers a11y walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    function makeGraph(id, name) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      const freqs = [], amps = [];
      for (let i = 0; i <= 60; i++) { freqs.push(30 * Math.pow(1000/30, i/60)); amps.push(35 + 4*Math.sin(i/9)); }
      g.traces = [];
      p.graphs[id] = g;
      return { g, freqs, amps };
    }
    const a = makeGraph('g1', 'Main View');
    a.g.traces = [
      { id: 't1', label: 'Alpha trace', borderColor: '#2563eb', hidden: false, freqs: a.freqs.slice(), amps: a.amps.slice() },
      { id: 't2', label: 'Beta trace', borderColor: '#10b981', hidden: false, freqs: a.freqs.slice(), amps: a.amps.map(v => v + 1) },
      { id: 't3', label: 'Gamma trace', borderColor: '#8b5cf6', hidden: false, freqs: a.freqs.slice(), amps: a.amps.map(v => v - 1) },
    ];
    const b = makeGraph('g2', 'Spare View');
    b.g.traces = [
      { id: 't4', label: 'Spare trace', borderColor: '#f59e0b', hidden: false, freqs: b.freqs.slice(), amps: b.amps.slice() },
    ];
    p.currentGraphId = 'g1';
    projectState.project = p;
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(900);

  const order = () => page.eval(`Array.from(document.querySelectorAll('#active-files .file-item')).map(el => ({
    id: el.dataset.traceId,
    label: el.querySelector('.trace-rename-input').value,
    role: el.getAttribute('role'),
  }))`);

  // ---- 1. List semantics + live status region ----
  const markup = await page.eval(`(() => {
    const list = document.getElementById('active-files');
    const status = document.getElementById('active-files-status');
    const tip = document.getElementById('active-files-tip');
    return {
      role: list.getAttribute('role'), label: list.getAttribute('aria-label'),
      describedBy: list.getAttribute('aria-describedby'), tabIndex: list.tabIndex,
      statusRole: status.getAttribute('role'), statusLive: status.getAttribute('aria-live'),
      statusAtomic: status.getAttribute('aria-atomic'), statusHidden: status.className,
      tip: tip ? tip.textContent : '',
      items: Array.from(list.querySelectorAll('.file-item')).map(el => ({
        role: el.getAttribute('role'), id: el.dataset.traceId,
        handleHidden: el.querySelector('.trace-drag-handle').getAttribute('aria-hidden'),
      })),
    };
  })()`);
  check('Active Layer Order is a named list of listitems',
    markup.role === 'list' && markup.label === 'Active trace layers' && markup.tabIndex === -1
      && markup.items.length === 3 && markup.items.every(i => i.role === 'listitem' && i.id),
    JSON.stringify(markup));
  check('the list is described by a tip that names the keyboard shortcuts',
    markup.describedBy === 'active-files-tip' && /Alt\+↑\/↓/.test(markup.tip) && /Shift\+F10/.test(markup.tip),
    JSON.stringify(markup));
  check('a polite live status region announces layer changes',
    markup.statusRole === 'status' && markup.statusLive === 'polite' && markup.statusAtomic === 'true'
      && /tg-visually-hidden/.test(markup.statusHidden), JSON.stringify(markup));

  // ---- 2. Keyboard reorder with Alt+ArrowDown / Alt+ArrowUp ----
  await page.eval(`document.querySelector('#active-files .file-item .trace-visibility-cb').focus(); true`);
  await press(page, 'ArrowDown', 'ArrowDown', 40, MOD.alt);
  await sleep(250);
  let state = await page.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('#active-files .file-item'));
    const a = document.activeElement;
    return {
      order: rows.map(r => r.dataset.traceId),
      focusClass: a.className, focusRow: a.closest('.file-item') ? a.closest('.file-item').dataset.traceId : '',
      status: document.getElementById('active-files-status').textContent,
    };
  })()`);
  check('Alt+ArrowDown moves the focused trace down one position',
    state.order.join(',') === 't2,t1,t3', JSON.stringify(state));
  check('focus stays on the same control in the moved row and is announced',
    state.focusClass.includes('trace-visibility-cb') && state.focusRow === 't1'
      && state.status === 'Moved Alpha trace to position 2 of 3.', JSON.stringify(state));

  await press(page, 'ArrowDown', 'ArrowDown', 40, MOD.alt);
  await sleep(250);
  state = await page.eval(`({
    order: Array.from(document.querySelectorAll('#active-files .file-item')).map(r => r.dataset.traceId),
    status: document.getElementById('active-files-status').textContent,
    focusRow: document.activeElement.closest('.file-item')?.dataset.traceId || '',
  })`);
  check('Alt+ArrowDown again moves it to the last position',
    state.order.join(',') === 't2,t3,t1' && state.focusRow === 't1'
      && state.status === 'Moved Alpha trace to position 3 of 3.', JSON.stringify(state));

  await press(page, 'ArrowDown', 'ArrowDown', 40, MOD.alt);
  await sleep(150);
  state = await page.eval(`({
    order: Array.from(document.querySelectorAll('#active-files .file-item')).map(r => r.dataset.traceId),
    status: document.getElementById('active-files-status').textContent,
  })`);
  check('Alt+ArrowDown at the bottom leaves order alone and explains why',
    state.order.join(',') === 't2,t3,t1' && /already last/.test(state.status), JSON.stringify(state));

  // Rename input also participates: Alt+ArrowUp from the first row's name field
  await page.eval(`document.querySelector('#active-files .file-item .trace-rename-input').focus(); true`);
  await press(page, 'ArrowDown', 'ArrowDown', 40, MOD.alt);
  await sleep(250);
  state = await page.eval(`(() => {
    const a = document.activeElement;
    return {
      order: Array.from(document.querySelectorAll('#active-files .file-item')).map(r => r.dataset.traceId),
      focusClass: a.className, focusRow: a.closest('.file-item')?.dataset.traceId || '',
      status: document.getElementById('active-files-status').textContent,
    };
  })()`);
  check('reordering from the rename field keeps focus in that name field',
    state.order.join(',') === 't3,t2,t1' && state.focusClass.includes('trace-rename-input')
      && state.focusRow === 't2' && state.status === 'Moved Beta trace to position 2 of 3.', JSON.stringify(state));

  await press(page, 'ArrowUp', 'ArrowUp', 38, MOD.alt);
  await sleep(250);
  state = await page.eval(`({
    order: Array.from(document.querySelectorAll('#active-files .file-item')).map(r => r.dataset.traceId),
    focusRow: document.activeElement.closest('.file-item')?.dataset.traceId || '',
  })`);
  check('Alt+ArrowUp moves the trace back up', state.order.join(',') === 't2,t3,t1' && state.focusRow === 't2', JSON.stringify(state));

  // ---- 3. Keyboard "Move to view" menu: Shift+F10, arrows, Enter, Escape ----
  await page.eval(`document.querySelector('#active-files .file-item .trace-rename-input').focus(); true`);
  await press(page, 'F10', 'F10', 121, MOD.shift);
  let menu = await page.eval(`(() => {
    const m = document.getElementById('trace-context-menu');
    const items = Array.from(m.querySelectorAll('[role="menuitem"]'));
    return {
      display: m.style.display, role: m.getAttribute('role'), label: m.getAttribute('aria-label'),
      count: items.length, tags: items.map(b => b.tagName), tabs: items.map(b => b.tabIndex),
      labels: items.map(b => b.textContent.trim()),
      focused: document.activeElement === items[0],
      inRow: document.activeElement.closest('#active-files') !== null,
    };
  })()`);
  check('Shift+F10 opens a named ARIA menu anchored on the trace row',
    menu.display === 'block' && menu.role === 'menu'
      && menu.label === 'Move trace Beta trace to another view'
      && menu.count === 1 && menu.tags[0] === 'BUTTON' && menu.tabs[0] === -1
      && menu.labels[0] === '➡ Move to: Spare View' && menu.focused, JSON.stringify(menu));

  await press(page, 'Escape', 'Escape', 27);
  state = await page.eval(`({
    display: document.getElementById('trace-context-menu').style.display,
    tag: document.activeElement.tagName, cls: document.activeElement.className,
    row: document.activeElement.closest('.file-item')?.dataset.traceId || '',
  })`);
  check('Escape closes the menu and returns focus to the same trace control',
    state.display === 'none' && state.tag === 'INPUT' && state.cls.includes('trace-rename-input')
      && state.row === 't2', JSON.stringify(state));

  // Menu key on the visibility checkbox
  await page.eval(`document.querySelectorAll('#active-files .file-item .trace-visibility-cb')[0].focus(); true`);
  await press(page, 'ContextMenu', 'ContextMenu', 93);
  menu = await page.eval(`({
    display: document.getElementById('trace-context-menu').style.display,
    focused: document.activeElement.getAttribute('role'),
    label: document.activeElement.textContent.trim(),
  })`);
  check('the Menu key opens the same menu and focuses its first item',
    menu.display === 'block' && menu.focused === 'menuitem' && /Spare View/.test(menu.label), JSON.stringify(menu));
  await press(page, 'Tab', 'Tab', 9);
  state = await page.eval(`({
    display: document.getElementById('trace-context-menu').style.display,
    cls: document.activeElement.className,
  })`);
  check('Tab closes the menu and returns focus to the row', state.display === 'none' && state.cls.includes('trace-visibility-cb'), JSON.stringify(state));

  // Reopen and move the trace into Spare View with Enter
  await press(page, 'F10', 'F10', 121, MOD.shift);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(300);
  state = await page.eval(`(() => {
    const g1 = projectState.project.graphs.g1, g2 = projectState.project.graphs.g2;
    return {
      menuDisplay: document.getElementById('trace-context-menu').style.display,
      g1: g1.traces.map(t => t.id), g2: g2.traces.map(t => t.id),
      dom: Array.from(document.querySelectorAll('#active-files .file-item')).map(r => r.dataset.traceId),
      status: document.getElementById('active-files-status').textContent,
      focusCls: document.activeElement.className,
      focusRow: document.activeElement.closest('.file-item')?.dataset.traceId || '',
    };
  })()`);
  check('Enter on a view menu item moves the trace to that view',
    state.menuDisplay === 'none' && state.g2.includes('t2') && !state.g1.includes('t2')
      && !state.dom.includes('t2') && state.status === 'Moved Beta trace to Spare View.', JSON.stringify(state));
  check('after the move focus lands on the first remaining trace control',
    state.focusCls.includes('trace-visibility-cb') && !!state.focusRow, JSON.stringify(state));

  // ---- 4. Keyboard trace color palette ----
  await page.eval(`document.querySelector('#active-files .file-item .trace-color-swatch').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  let palette = await page.eval(`(() => {
    const pop = document.getElementById('trace-color-palette');
    const sw = Array.from(pop.querySelectorAll('.palette-swatch'));
    return {
      display: pop.style.display, role: pop.getAttribute('role'), label: pop.getAttribute('aria-label'),
      tag: sw[0].tagName, count: sw.length, firstLabel: sw[0].getAttribute('aria-label'),
      focused: document.activeElement === sw[0],
      customLabel: pop.querySelector('.palette-custom input').getAttribute('aria-label'),
    };
  })()`);
  check('the color palette is a named dialog of named swatch buttons',
    palette.display === 'block' && palette.role === 'dialog' && palette.label === 'Trace color palette'
      && palette.tag === 'BUTTON' && palette.count === 10 && palette.firstLabel === 'Use color #2563eb'
      && palette.customLabel === 'Custom trace color' && palette.focused, JSON.stringify(palette));

  await press(page, 'ArrowRight', 'ArrowRight', 39);
  palette = await page.eval(`document.activeElement.getAttribute('aria-label')`);
  check('ArrowRight moves to the next swatch', palette === 'Use color #10b981', String(palette));

  await press(page, 'Escape', 'Escape', 27);
  state = await page.eval(`({
    display: document.getElementById('trace-color-palette').style.display,
    cls: document.activeElement.className,
    row: document.activeElement.closest('.file-item')?.dataset.traceId || '',
  })`);
  check('Escape closes the palette and returns focus to the color button',
    state.display === 'none' && state.cls.includes('trace-color-swatch') && state.row === 't3', JSON.stringify(state));

  await press(page, 'Enter', 'Enter', 13);
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(200);
  state = await page.eval(`(() => {
    const t = projectState.project.graphs.g1.traces.find(t => t.id === 't3');
    return {
      color: t.borderColor,
      display: document.getElementById('trace-color-palette').style.display,
      cls: document.activeElement.className,
    };
  })()`);
  check('Enter picks the swatch color, closes the palette and restores focus',
    state.color === '#10b981' && state.display === 'none' && state.cls.includes('trace-color-swatch'), JSON.stringify(state));

  // ---- 5. Remaining data tables keep named headers and row headers ----
  const tables = await page.eval(`['windows-table','auto-peaks-table','marker-table'].map(id => {
    const t = document.getElementById(id);
    const ths = Array.from(t.querySelectorAll('thead th'));
    return {
      id, label: t.getAttribute('aria-label'),
      allScoped: ths.length > 0 && ths.every(th => th.getAttribute('scope') === 'col'),
      heads: ths.length,
      rowHeads: Array.from(t.querySelectorAll('tbody th')).every(th => th.getAttribute('scope') === 'row'),
    };
  })`);
  check('all three sidebar data tables are named and use column-scoped headers',
    tables.every(t => t.label && t.allScoped && t.heads >= 5), JSON.stringify(tables));
  check('non-empty data table rows use row headers',
    tables.every(t => t.rowHeads), JSON.stringify(tables));

  if (process.env.SHOT) {
    await page.eval(`document.querySelector('#active-files .file-item .trace-visibility-cb').focus(); true`);
    await press(page, 'F10', 'F10', 121, MOD.shift);
    const clip = await page.eval(`(() => {
      const a = document.getElementById('active-files').closest('.card').getBoundingClientRect();
      const m = document.getElementById('trace-context-menu').getBoundingClientRect();
      const x = Math.max(0, Math.min(a.left, m.left) - 8);
      const y = Math.max(0, Math.min(a.top, m.top) - 8);
      const right = Math.min(window.innerWidth, Math.max(a.right, m.right) + 8);
      const bottom = Math.min(window.innerHeight, Math.max(a.bottom, m.bottom) + 8);
      return { x, y, width: right - x, height: bottom - y, scale: 1 };
    })()`);
    const shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', clip });
    await writeFileSync(process.env.SHOT, Buffer.from(shot.data, 'base64'));
  }
} catch (err) {
  failures++;
  console.error('FAIL run error:', err && err.stack ? err.stack : err);
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
