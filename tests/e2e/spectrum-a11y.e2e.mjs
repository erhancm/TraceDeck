// Browser walkthrough of the spectrum workspace's accessibility: the chart canvas's
// alternative description and keyboard focus, keyboard operation of the chart context
// menu (Shift+F10 / Menu key, roving focus, Enter, submenu, Escape), the Report Zoom
// Windows / Automated Limit Exceedance Peaks / User Selected Points table semantics and
// focus-safe row controls, and the Print Selected disclosure with focus return.
//
//   node tests/e2e/spectrum-a11y.e2e.mjs
//   PORT=8862 CDP_PORT=9462 node tests/e2e/spectrum-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8862);
const CDP_PORT = Number(process.env.CDP_PORT || 9462);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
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

async function press(page, key, code, keyCode, { shift = false } = {}) {
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  const base = {
    key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
    modifiers: shift ? 8 : 0,
  };
  if (text) {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text });
  } else {
    await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
  }
  await page.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  await sleep(140);
}

const HELPERS = `(() => {
  const visible = (el) => el.getClientRects().length > 0;
  const visibleText = (el) => {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[aria-hidden="true"]').forEach(function (n) { n.remove(); });
    return (clone.textContent || '').replace(/\\s+/g, ' ').trim();
  };
  const nameOf = (el) => {
    if (!el) return '';
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      return lb.split(/\\s+/).map(function (id) {
        const n = document.getElementById(id);
        return n ? (n.textContent || '').trim() : '';
      }).filter(Boolean).join(' ').trim();
    }
    const al = el.getAttribute('aria-label');
    if (al) return al.trim();
    if (el.labels && el.labels.length) return el.labels[0].textContent.trim();
    const txt = visibleText(el);
    if (txt) return txt;
    return (el.getAttribute('title') || '').trim();
  };
  const desc = (el) => {
    if (!el) return 'BODY';
    const d = Object.assign({}, el.dataset);
    return el.tagName + '|' + (el.id || '') + '|' + JSON.stringify(d).slice(0, 110)
      + '|' + nameOf(el).slice(0, 80);
  };
  const focus = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  };
  const tableInfo = (selector) => {
    const table = document.querySelector(selector);
    if (!table) return null;
    const head = Array.from(table.querySelectorAll('thead th'));
    const rows = Array.from(table.querySelectorAll('tbody tr')).filter(function (r) {
      return !r.querySelector('.tbl-empty-cell');
    });
    return {
      label: table.getAttribute('aria-label'),
      headScope: head.map(function (th) { return th.getAttribute('scope'); }),
      headNames: head.map(nameOf),
      rowCount: rows.length,
      rowHeads: rows.filter(function (r) { return !!r.querySelector('th[scope="row"]'); }).length,
      rowHeadTexts: rows.map(function (r) {
        const th = r.querySelector('th[scope="row"]');
        return th ? visibleText(th) : '';
      }),
    };
  };
  window.__specA11y = {
    active() {
      const a = document.activeElement;
      return {
        tag: a ? a.tagName : null, id: a ? a.id : null,
        dataset: a ? Object.assign({}, a.dataset) : {},
        name: a ? nameOf(a) : '',
        desc: desc(a),
        inMenu: !!(a && a.closest && a.closest('#chart-context-menu')),
      };
    },
    focus,
    nameOfSelector(selector) {
      return nameOf(document.querySelector(selector));
    },
    canvas() {
      const c = document.getElementById('emcChart');
      const db = c.getAttribute('aria-describedby');
      const descEl = db ? document.getElementById(db) : null;
      return {
        role: c.getAttribute('role'),
        label: c.getAttribute('aria-label'),
        tabindex: c.getAttribute('tabindex'),
        describedby: db,
        descText: descEl ? (descEl.textContent || '').trim() : '',
        descHidden: descEl ? descEl.classList.contains('tg-visually-hidden') : false,
        haspopup: c.getAttribute('aria-haspopup'),
        controls: c.getAttribute('aria-controls'),
        expanded: c.getAttribute('aria-expanded'),
      };
    },
    menu() {
      const menu = document.getElementById('chart-context-menu');
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      const sub = document.getElementById('ctx-save-submenu');
      return {
        role: menu.getAttribute('role'),
        label: menu.getAttribute('aria-label'),
        display: menu.style.display,
        items: items.map(function (el) {
          return {
            tag: el.tagName, id: el.id, role: el.getAttribute('role'),
            name: nameOf(el), tabindex: el.getAttribute('tabindex'),
            visible: visible(el), expanded: el.getAttribute('aria-expanded'),
            fmt: el.dataset.fmt || null,
          };
        }),
        submenuHidden: sub.hidden,
        saveExpanded: document.getElementById('ctx-save-image').getAttribute('aria-expanded'),
      };
    },
    table(selector) { return tableInfo(selector); },
    windowRows() {
      const tbody = document.querySelector('#windows-table tbody');
      return Array.from(tbody.querySelectorAll('tr')).filter(function (r) {
        return !r.querySelector('.tbl-empty-cell');
      }).map(function (tr) {
        return {
          name: nameOf(tr.querySelector('[data-field="name"]')),
          visible: nameOf(tr.querySelector('[data-field="visible"]')),
          enabled: nameOf(tr.querySelector('[data-field="enabled"]')),
          focus: nameOf(tr.querySelector('[data-win-action="focus"]')),
          remove: nameOf(tr.querySelector('[data-win-action="delete"]')),
        };
      });
    },
    markerRows() {
      return Array.from(document.querySelectorAll('#marker-table tbody tr')).filter(function (r) {
        return !r.querySelector('.tbl-empty-cell');
      }).map(function (tr) {
        return {
          head: visibleText(tr.querySelector('th[scope="row"]')),
          remove: nameOf(tr.querySelector('[data-marker-delete]')),
        };
      });
    },
    controls() {
      const scope = document.querySelectorAll(
        '.chart-container-card, [data-resize-key="zoom-windows"], [data-resize-key="auto-peaks"], '
        + '[data-resize-key="marker-table"], [data-resize-key="report-doc"]'
      );
      const bad = [];
      const seen = new Set();
      let count = 0;
      scope.forEach(function (card) {
        card.querySelectorAll('button, input, select, textarea, [role="button"], [role="tab"]').forEach(function (el) {
          if (seen.has(el) || el.type === 'hidden' || !visible(el) || el.getAttribute('aria-hidden') === 'true') return;
          seen.add(el);
          count++;
          const name = nameOf(el);
          if (!name || /^[↑↓✕×✓▸▾＋+◀▶]{1,2}$/.test(name) || /^(Delete|Focus View)$/.test(name)) {
            bad.push((el.tagName + (el.id ? '#' + el.id : '')).slice(0, 40) + '=' + JSON.stringify(name));
          }
        });
      });
      return { count, bad };
    },
    printPanel() {
      const panel = document.getElementById('print-select-panel');
      const btn = document.getElementById('btn-print-selected');
      const list = document.getElementById('print-select-list');
      return {
        panelDisplay: getComputedStyle(panel).display,
        panelRole: panel.getAttribute('role'),
        panelLabelledby: panel.getAttribute('aria-labelledby'),
        panelName: nameOf(panel),
        expanded: btn.getAttribute('aria-expanded'),
        controls: btn.getAttribute('aria-controls'),
        checkboxes: list.querySelectorAll('.print-select-cb').length,
      };
    },
  };
  return true;
})()`;

const server_url = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(server_url, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(server_url, { waitMs: 1500 });
  await page.eval(HELPERS);

  await page.eval(`(() => {
    function sweep(title, offset) {
      const freqs = [], amps = [];
      for (let i = 0; i <= 800; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 800);
        let a = 28 + 6 * Math.sin(i / 17) + offset;
        if (Math.abs(Math.log10(f / 120)) < 0.004) a = 62;
        freqs.push(f);
        amps.push(a);
      }
      return { freqs, amps };
    }
    function makeGraph(id, name, testId) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      const a = sweep('Main sweep', 0);
      const b = sweep('Backup sweep', 2);
      g.traces = [
        { id: id + '-t1', label: 'Main sweep', borderColor: '#2563eb', hidden: false, freqs: a.freqs, amps: a.amps },
        { id: id + '-t2', label: 'Backup sweep', borderColor: '#10b981', hidden: false, freqs: b.freqs, amps: b.amps },
      ];
      g.limits = { 'limit-cispr11-b-3m': {
        label: 'CISPR 11 Class B', color: '#f97316', thickness: 2, dashType: 'dashed',
        defaultChecked: true,
        data: [{ x: 30, y: 40 }, { x: 230, y: 40 }, { x: 230, y: 47 }, { x: 1000, y: 47 }],
      } };
      g.limitCheckedStates = { 'limit-cispr11-b-3m': true };
      projectState.project.graphs[id] = g;
      return g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Spectrum a11y', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test 1', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test 2', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const g1 = makeGraph('g1', 'Graph 1', t1.id);
    const g2 = makeGraph('g2', 'Graph 2', t2.id);
    g1.markers = [
      { trace: 'Main sweep', freq: 120, amp: 62 },
      { trace: 'Main sweep', freq: 200, amp: 41 },
    ];
    g1.zoomWindows = [
      { name: 'Low band', xMin: 30, xMax: 230, yMin: 20, yMax: 70, visible: true, enabled: true },
      { name: 'Mid band', xMin: 230, xMax: 600, yMin: 20, yMax: 70, visible: false, enabled: true }
    ];
    g2.zoomWindows = [{ name: 'Right band', xMin: 600, xMax: 1000, yMin: 20, yMax: 70, visible: true, enabled: false }];
    LDV.addRun(p, t1.id, { views: { horizontal: 'g1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'g2' }, date: '2026-10-28T09:00:00.000Z' });
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
  })()`);

  await page.waitFor(`(() => {
    const ds = emcChart && emcChart.data.datasets.filter(d => d.traceId);
    return ds && ds.length === 2 && ds.every(d => d.data && d.data.length > 1)
      && document.querySelectorAll('#auto-peaks-table tbody th[scope="row"]').length > 0
      && document.querySelectorAll('#marker-table [data-marker-delete]').length === 2
      && document.querySelectorAll('#windows-table [data-win-action="delete"]').length === 2;
  })()`, { timeoutMs: 12000 });
  await sleep(400);

  // --- canvas semantics and live description ---------------------------------
  const canvas = await page.eval('window.__specA11y.canvas()');
  check('spectrum canvas is focusable, named, described and owns a menu',
    canvas.role === 'img' && canvas.tabindex === '0'
      && /^Spectrum chart/.test(canvas.label) && /Graph 1/.test(canvas.label)
      && canvas.describedby === 'emcChart-desc' && canvas.descHidden
      && canvas.haspopup === 'menu' && canvas.controls === 'chart-context-menu'
      && canvas.expanded === 'false',
    JSON.stringify(canvas));
  check('the alternative description names the view, frame, contents and keyboard route',
    /Graph 1/.test(canvas.descText) && /Frequency 30 to 1000 MHz/.test(canvas.descText)
      && /amplitude 0 to 80/.test(canvas.descText)
      && /2 traces/.test(canvas.descText)
      && /[1-9]\d* limit exceedance peaks?/.test(canvas.descText)
      && /2 user selected points/.test(canvas.descText)
      && /2 report zoom windows configured/.test(canvas.descText)
      && /Press Shift\+F10 or the Menu key for chart options\./.test(canvas.descText),
    canvas.descText);

  check('spectrum canvas accepts keyboard focus',
    await page.eval("window.__specA11y.focus('#emcChart')")
      && await page.eval("document.activeElement.id === 'emcChart'"));

  // --- keyboard context menu ------------------------------------------------
  await press(page, 'F10', 'F10', 121, { shift: true });
  const opened = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active(), canvas: window.__specA11y.canvas() })');
  check('Shift+F10 opens a named menu and focuses its first item',
    opened.menu.display === 'block' && opened.menu.role === 'menu'
      && opened.menu.label === 'Spectrum chart options'
      && opened.menu.submenuHidden === true
      && opened.active.inMenu && opened.active.id === 'ctx-reset-viewport'
      && opened.canvas.expanded === 'true',
    JSON.stringify(opened));
  check('menu entries are real buttons with menu roles and roving tabindex',
    opened.menu.items.length === 5
      && opened.menu.items.every((it) => it.tag === 'BUTTON' && it.role === 'menuitem' && it.tabindex === '-1')
      && opened.menu.items.filter((it) => it.visible).length === 2
      && opened.menu.items[0].name.includes('Reset Viewport')
      && opened.menu.items[1].name.includes('Save Chart as Image')
      && opened.menu.items[1].expanded === 'false',
    JSON.stringify(opened.menu.items));

  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const afterDown = await page.eval('window.__specA11y.active()');
  check('ArrowDown moves from Reset Viewport to Save Chart as Image',
    afterDown.id === 'ctx-save-image' && afterDown.inMenu, JSON.stringify(afterDown));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const wrapped = await page.eval('window.__specA11y.active()');
  check('ArrowDown wraps to the first menu item',
    wrapped.id === 'ctx-reset-viewport', JSON.stringify(wrapped));
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  const wrappedUp = await page.eval('window.__specA11y.active()');
  check('ArrowUp wraps back to the last menu item',
    wrappedUp.id === 'ctx-save-image', JSON.stringify(wrappedUp));
  await press(page, 'Home', 'Home', 36);
  const home = await page.eval('window.__specA11y.active()');
  await press(page, 'End', 'End', 35);
  const end = await page.eval('window.__specA11y.active()');
  check('Home and End jump to the first and last menu items',
    home.id === 'ctx-reset-viewport' && end.id === 'ctx-save-image',
    JSON.stringify([home.id, end.id]));

  await press(page, 'Enter', 'Enter', 13);
  const subOpen = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active() })');
  check('Enter on Save Chart as Image opens the format submenu and focuses PNG',
    subOpen.menu.submenuHidden === false && subOpen.menu.saveExpanded === 'true'
      && subOpen.menu.display === 'block'
      && subOpen.active.inMenu && subOpen.active.dataset.fmt === 'png'
      && subOpen.active.name.includes('PNG'),
    JSON.stringify(subOpen));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const subNext = await page.eval('window.__specA11y.active()');
  check('ArrowDown steps through the format choices', subNext.dataset.fmt === 'jpg', JSON.stringify(subNext));
  await press(page, 'End', 'End', 35);
  const subEnd = await page.eval('window.__specA11y.active()');
  check('End reaches the last format choice', subEnd.dataset.fmt === 'svg', JSON.stringify(subEnd));

  await press(page, 'Escape', 'Escape', 27);
  const subClosed = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active() })');
  check('Escape closes only the submenu and returns focus to Save Chart as Image',
    subClosed.menu.submenuHidden === true && subClosed.menu.display === 'block'
      && subClosed.menu.saveExpanded === 'false'
      && subClosed.active.id === 'ctx-save-image',
    JSON.stringify(subClosed));

  await press(page, 'ArrowRight', 'ArrowRight', 39);
  const reopenedByArrow = await page.eval('window.__specA11y.active()');
  check('ArrowRight reopens the submenu from Save Chart as Image',
    reopenedByArrow.inMenu && reopenedByArrow.dataset.fmt === 'png', JSON.stringify(reopenedByArrow));
  await press(page, 'ArrowLeft', 'ArrowLeft', 37);
  const closedByArrow = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active() })');
  check('ArrowLeft closes the submenu back onto Save Chart as Image',
    closedByArrow.menu.submenuHidden === true && closedByArrow.active.id === 'ctx-save-image',
    JSON.stringify(closedByArrow));

  await press(page, 'Escape', 'Escape', 27);
  const closed = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active(), canvas: window.__specA11y.canvas() })');
  check('Escape closes the menu and returns focus to the spectrum canvas',
    closed.menu.display === 'none' && closed.canvas.expanded === 'false'
      && closed.active.id === 'emcChart',
    JSON.stringify(closed));

  // ContextMenu key also opens the menu; Reset Viewport runs and refocuses the canvas.
  await page.eval(`(() => {
    emcChart.options.scales.x.min = 50; emcChart.options.scales.x.max = 500;
    emcChart.update('none');
  })()`);
  await press(page, 'ContextMenu', 'ContextMenu', 93);
  const openedKey = await page.eval('window.__specA11y.active()');
  check('the Menu key opens the chart context menu', openedKey.inMenu && openedKey.id === 'ctx-reset-viewport',
    JSON.stringify(openedKey));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(350);
  const afterReset = await page.eval(`({
    display: document.getElementById('chart-context-menu').style.display,
    active: window.__specA11y.active(),
    xMin: emcChart.options.scales.x.min,
    xMax: emcChart.options.scales.x.max,
    expanded: document.getElementById('emcChart').getAttribute('aria-expanded')
  })`);
  check('activating Reset Viewport closes the menu, restores the frame and refocuses the canvas',
    afterReset.display === 'none' && afterReset.active.id === 'emcChart'
      && afterReset.expanded === 'false' && afterReset.xMin === 30 && afterReset.xMax === 1000,
    JSON.stringify(afterReset));

  // Mouse right-click opens the menu, focuses its first entry, Escape returns focus.
  const rect = await page.eval(`(() => {
    const r = document.getElementById('emcChart').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`);
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', clickCount: 1 });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', clickCount: 1 });
  await sleep(200);
  const mouseOpen = await page.eval('({ menu: window.__specA11y.menu(), active: window.__specA11y.active() })');
  check('right-click opens the menu and places focus on its first item',
    mouseOpen.menu.display === 'block' && mouseOpen.active.inMenu && mouseOpen.active.id === 'ctx-reset-viewport',
    JSON.stringify(mouseOpen));
  await press(page, 'Escape', 'Escape', 27);
  const mouseClosed = await page.eval('window.__specA11y.active()');
  check('Escape after a mouse-opened menu returns focus to the canvas', mouseClosed.id === 'emcChart',
    JSON.stringify(mouseClosed));

  // --- card tables: names, scoped headers and named row controls -------------
  const windowsTable = await page.eval("window.__specA11y.table('#windows-table')");
  const peaksTable = await page.eval("window.__specA11y.table('#auto-peaks-table')");
  const markersTable = await page.eval("window.__specA11y.table('#marker-table')");
  check('the three workspace tables carry accessible names and column headers',
    windowsTable.label === 'Report zoom windows'
      && peaksTable.label === 'Automated limit exceedance peaks'
      && markersTable.label === 'User selected points'
      && windowsTable.headScope.length === 6 && windowsTable.headScope.every((s) => s === 'col')
      && peaksTable.headScope.length === 5 && peaksTable.headScope.every((s) => s === 'col')
      && markersTable.headScope.length === 6 && markersTable.headScope.every((s) => s === 'col'),
    JSON.stringify([windowsTable, peaksTable, markersTable]));
  check('each data row has a row header naming its window, trace or point origin',
    windowsTable.rowCount === 2 && windowsTable.rowHeads === 2
      && peaksTable.rowCount > 0 && peaksTable.rowHeads === peaksTable.rowCount
      && markersTable.rowCount === 2 && markersTable.rowHeads === 2
      && markersTable.rowHeadTexts.every((t) => t === 'Main sweep'),
    JSON.stringify([windowsTable.rowCount, windowsTable.rowHeads, peaksTable.rowHeads, markersTable.rowHeadTexts]));

  const windowRows = await page.eval('window.__specA11y.windowRows()');
  check('zoom-window inputs and actions name the window they act on',
    windowRows.length === 2
      && windowRows[0].name === 'Zoom window name for window 1'
      && windowRows[0].visible === 'Show Low band on the chart'
      && windowRows[0].enabled === 'Include Low band in the printed report'
      && windowRows[0].focus === 'Focus view on Low band'
      && windowRows[0].remove === 'Delete zoom window Low band'
      && windowRows[1].remove === 'Delete zoom window Mid band'
      && windowRows[1].visible === 'Show Mid band on the chart',
    JSON.stringify(windowRows));

  const markerRows = await page.eval('window.__specA11y.markerRows()');
  check('user-point Delete buttons name the point they delete',
    markerRows.length === 2
      && markerRows[0].remove === 'Delete user selected point at 120.0000 MHz on Main sweep'
      && markerRows[1].remove === 'Delete user selected point at 200.0000 MHz on Main sweep',
    JSON.stringify(markerRows));

  // Renaming a window updates the labels its row controls carry, without losing focus.
  await page.eval(`(() => {
    const input = document.querySelector('#windows-table [data-field="name"]');
    input.focus();
    input.value = 'Low band renamed';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const afterRename = await page.eval('({ active: window.__specA11y.active(), rows: window.__specA11y.windowRows() })');
  check('renaming a zoom window keeps focus and refreshes its row labels',
    afterRename.active.dataset.field === 'name'
      && afterRename.rows[0].visible === 'Show Low band renamed on the chart'
      && afterRename.rows[0].remove === 'Delete zoom window Low band renamed',
    JSON.stringify(afterRename));

  // Deleting a window from the keyboard moves focus to the next row's Delete, then to Capture.
  await page.eval("window.__specA11y.focus('#windows-table [data-win-action=\\'delete\\']')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const afterWinDelete = await page.eval('({ rows: window.__specA11y.windowRows(), active: window.__specA11y.active(), table: window.__specA11y.table(\'#windows-table\') })');
  check('deleting the first zoom window moves focus to the next window Delete button',
    afterWinDelete.rows.length === 1 && afterWinDelete.rows[0].remove === 'Delete zoom window Mid band'
      && afterWinDelete.active.dataset.winAction === 'delete'
      && afterWinDelete.active.name === 'Delete zoom window Mid band',
    JSON.stringify(afterWinDelete));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const afterLastWin = await page.eval('({ rows: window.__specA11y.windowRows(), active: window.__specA11y.active(), canvas: window.__specA11y.canvas() })');
  check('deleting the last zoom window focuses Capture Current View and updates the description',
    afterLastWin.rows.length === 0 && afterLastWin.active.id === 'btn-capture-window'
      && !/report zoom window/.test(afterLastWin.canvas.descText),
    JSON.stringify(afterLastWin));

  // Deleting a user point from the keyboard keeps focus on the next Delete, then Clear All.
  await page.eval("window.__specA11y.focus('#marker-table [data-marker-delete]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(450);
  const afterMarkerDelete = await page.eval('({ rows: window.__specA11y.markerRows(), active: window.__specA11y.active() })');
  check('deleting a user point moves focus to the next point Delete button and survives the settle repaint',
    afterMarkerDelete.rows.length === 1
      && afterMarkerDelete.rows[0].remove === 'Delete user selected point at 200.0000 MHz on Main sweep'
      && afterMarkerDelete.active.dataset !== undefined
      && afterMarkerDelete.active.name === afterMarkerDelete.rows[0].remove,
    JSON.stringify(afterMarkerDelete));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(350);
  const afterLastMarker = await page.eval('({ rows: window.__specA11y.markerRows(), active: window.__specA11y.active() })');
  check('deleting the last user point focuses Clear All',
    afterLastMarker.rows.length === 0 && afterLastMarker.active.id === 'clear-markers',
    JSON.stringify(afterLastMarker));

  // --- Print Selected disclosure --------------------------------------------
  const printBefore = await page.eval('window.__specA11y.printPanel()');
  check('Print Selected is a labelled disclosure that starts collapsed',
    printBefore.expanded === 'false' && printBefore.controls === 'print-select-panel'
      && printBefore.panelDisplay === 'none'
      && printBefore.panelRole === 'group' && printBefore.panelLabelledby === 'print-select-label',
    JSON.stringify(printBefore));

  await page.eval("window.__specA11y.focus('#btn-print-selected')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(180);
  const printOpen = await page.eval('({ panel: window.__specA11y.printPanel(), active: window.__specA11y.active() })');
  check('opening Print Selected shows the view list, sets aria-expanded and focuses the first view checkbox',
    printOpen.panel.panelDisplay === 'block' && printOpen.panel.expanded === 'true'
      && printOpen.panel.checkboxes === 2
      && printOpen.active.tag === 'INPUT' && printOpen.active.name === 'Graph 1',
    JSON.stringify(printOpen));

  await press(page, 'Escape', 'Escape', 27);
  const printEsc = await page.eval('({ panel: window.__specA11y.printPanel(), active: window.__specA11y.active() })');
  check('Escape closes Print Selected and returns focus to its button',
    printEsc.panel.panelDisplay === 'none' && printEsc.panel.expanded === 'false'
      && printEsc.active.id === 'btn-print-selected',
    JSON.stringify(printEsc));

  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  await page.eval("window.__specA11y.focus('#btn-print-selected-cancel')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const printCancel = await page.eval('({ panel: window.__specA11y.printPanel(), active: window.__specA11y.active() })');
  check('Cancel closes Print Selected and returns focus to its button',
    printCancel.panel.panelDisplay === 'none' && printCancel.panel.expanded === 'false'
      && printCancel.active.id === 'btn-print-selected',
    JSON.stringify(printCancel));

  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const printReopened = await page.eval('window.__specA11y.printPanel()');
  await page.eval("window.__specA11y.focus('#btn-print-selected')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const printToggled = await page.eval('({ panel: window.__specA11y.printPanel(), active: window.__specA11y.active() })');
  check('pressing Print Selected again collapses the list and keeps focus on the button',
    printReopened.panelDisplay === 'block' && printToggled.panel.panelDisplay === 'none'
      && printToggled.panel.expanded === 'false' && printToggled.active.id === 'btn-print-selected',
    JSON.stringify({ printReopened, printToggled }));

  // --- control-name sweep across the spectrum workspace ---------------------
  const controls = await page.eval('window.__specA11y.controls()');
  check('every visible control in the spectrum workspace has a meaningful accessible name',
    controls.count > 15 && controls.bad.length === 0,
    JSON.stringify(controls));
  check('the graph tab scroll buttons have text alternatives',
    await page.eval("document.getElementById('tab-scroll-left').getAttribute('aria-label') === 'Scroll tabs left'")
      && await page.eval("document.getElementById('tab-scroll-right').getAttribute('aria-label') === 'Scroll tabs right'"));
} catch (err) {
  failures++;
  console.error('FAIL run —', err && err.stack || err);
} finally {
  try { if (browser) await browser.close(); } catch {}
  try { server.close(); } catch {}
}
console.log(failures ? `\\n${failures} check(s) failed` : '\\nAll checks passed');
process.exit(failures ? 1 : 0);
