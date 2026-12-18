// Browser walkthrough of the Compare view's accessibility: the comparison and panel
// table semantics, the chart canvas's alternative description, keyboard operation of
// the chart context menu (Shift+F10 / Menu key, arrows, Enter, Escape), panel control
// names and focus retention across re-renders, and focus return for reset, capture and
// the Back action.
//
//   node tests/e2e/compare-a11y.e2e.mjs
//   PORT=8861 CDP_PORT=9461 node tests/e2e/compare-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8861);
const CDP_PORT = Number(process.env.CDP_PORT || 9461);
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
      + '|' + nameOf(el).slice(0, 60);
  };
  const focus = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return false;
    el.focus();
    return document.activeElement === el;
  };
  window.__cmpA11y = {
    active() {
      const a = document.activeElement;
      return {
        tag: a ? a.tagName : null, id: a ? a.id : null,
        dataset: a ? Object.assign({}, a.dataset) : {},
        name: a ? nameOf(a) : '',
        desc: desc(a),
        inMenu: !!(a && a.closest && a.closest('#compare-context-menu')),
      };
    },
    focus,
    table(selector) {
      const table = document.querySelector(selector);
      if (!table) return null;
      const rows = Array.from(table.querySelectorAll('tbody tr'));
      const head = Array.from(table.querySelectorAll('thead th'));
      const firstRow = rows.find(function (r) { return !r.classList.contains('tg-compare-empty-row'); });
      return {
        label: table.getAttribute('aria-label'),
        headCount: head.length,
        headScope: head.map(function (th) { return th.getAttribute('scope'); }),
        headNames: head.map(nameOf),
        rowCount: rows.length,
        rowHeads: rows.filter(function (r) {
          return !r.classList.contains('tg-compare-empty-row') && !!r.querySelector('th[scope="row"]');
        }).length,
        rowHead: firstRow ? firstRow.querySelector('th[scope="row"]') : null,
        rowHeadText: firstRow && firstRow.querySelector('th[scope="row"]')
          ? visibleText(firstRow.querySelector('th[scope="row"]')) : '',
        rowCols: firstRow ? firstRow.querySelectorAll('td').length : 0,
      };
    },
    tables() {
      const card = document.getElementById('tg-compare-card');
      return Array.from(card.querySelectorAll('table')).map(function (t) {
        const id = t.id || '(compare)';
        return { id, ...window.__cmpA11y.table(t.id ? '#' + t.id : '#tg-compare-table-wrap table') };
      });
    },
    sections() {
      return Array.from(document.querySelectorAll('#tg-compare-panels .tg-compare-panel')).map(function (s) {
        const lb = s.getAttribute('aria-labelledby');
        return { labelledby: lb, name: lb ? nameOf(document.getElementById(lb)) : '' };
      });
    },
    canvas() {
      const c = document.getElementById('tg-compare-chart');
      const db = c.getAttribute('aria-describedby');
      const descEl = db ? document.getElementById(db) : null;
      const hint = document.getElementById('tg-compare-chart-hint');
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
        hint: hint ? hint.textContent : '',
      };
    },
    menu() {
      const menu = document.getElementById('compare-context-menu');
      const items = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]'));
      return {
        role: menu.getAttribute('role'),
        label: menu.getAttribute('aria-label'),
        display: menu.style.display,
        items: items.map(function (el) {
          return {
            tag: el.tagName, role: el.getAttribute('role'), name: nameOf(el),
            checked: el.getAttribute('aria-checked'), tabindex: el.getAttribute('tabindex'),
            visible: visible(el), glyphHidden: !!el.querySelector('[aria-hidden="true"]'),
            expanded: el.getAttribute('aria-expanded'),
          };
        }),
        submenuHidden: document.getElementById('compare-save-submenu').hidden,
      };
    },
    controls() {
      const card = document.getElementById('tg-compare-card');
      const bad = [];
      let count = 0;
      for (const el of card.querySelectorAll('button, select, input, textarea, [role="button"]')) {
        if (el.type === 'hidden' || !visible(el)) continue;
        count++;
        const name = nameOf(el);
        if (!name || /^[↑↓✕×✓▸▾＋+]{1,2}$/.test(name)
          || /^(Delete|Focus view)$/.test(name)) {
          bad.push((el.tagName + (el.id ? '#' + el.id : '')).slice(0, 30) + '=' + JSON.stringify(name));
        }
      }
      return { count, bad };
    },
    panelControls() {
      return Array.from(document.querySelectorAll('#tg-compare-panels button, #tg-compare-panels input'))
        .filter(visible).map(function (el) {
          return {
            tag: el.tagName, kind: el.type || '',
            attr: Object.assign({}, el.dataset),
            name: nameOf(el),
            checked: el.checked === undefined ? null : el.checked,
          };
        });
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

  const ids = await page.eval(`(() => {
    function makeGraph(id, name, testId, color, peakFreq, peakAmp, offset) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = 'horizontal';
      const freqs = [], amps = [];
      for (let i = 0; i <= 800; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 800);
        let a = 28 + 6 * Math.sin(i / 17) + offset;
        if (Math.abs(Math.log10(f / peakFreq)) < 0.004) a = peakAmp;
        freqs.push(f);
        amps.push(a);
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: color, hidden: false, freqs, amps }];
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
      name: 'Compare a11y', currentGraphId: 'main', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eutA = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const modeA = LDV.addMode(p, eutA.id, { name: 'Small Load' });
    const eutB = LDV.addEut(p, { name: 'EUT B', serial: 'B1' });
    const modeB = LDV.addMode(p, eutB.id, { name: 'Full Load' });
    const t1 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'Without Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    const t2 = LDV.addTest(p, { eutId: eutA.id, modeId: modeA.id, name: 'With Variac', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, notes: 'C12 100 nF added across R57' });
    const t3 = LDV.addTest(p, { eutId: eutB.id, modeId: modeB.id, name: 'Full Load run', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000 });
    makeGraph('h1', 'H1', t1.id, '#2563eb', 120, 52, 0);
    makeGraph('h2', 'H2', t2.id, '#10b981', 300, 58, 2);
    makeGraph('h3', 'H3', t3.id, '#8b5cf6', 80, 48, -1);
    p.graphs.h1.markers = [
      { trace: 'H1 emission', freq: 120, amp: 52 },
      { trace: 'H1 emission', freq: 200, amp: 41 },
    ];
    p.graphs.h2.zoomWindows = [{ name: 'Low band', xMin: 30, xMax: 500, yMin: 20, yMax: 60, visible: true, enabled: true }];
    LDV.addRun(p, t1.id, { views: { horizontal: 'h1' }, date: '2026-10-26T10:11:08.000Z' });
    LDV.addRun(p, t2.id, { views: { horizontal: 'h2' }, date: '2026-10-28T09:00:00.000Z' });
    LDV.addRun(p, t3.id, { views: { horizontal: 'h3' }, date: '2026-10-29T09:00:00.000Z' });
    p.currentGraphId = 'h1';
    tgResetForProject();
    loadGraphIntoUI('h1');
    p.graphs.h1.defaultViewport = LDV.sanitizeViewport({ xMin: 50, xMax: 800, yMin: 5, yMax: 70 });
    syncDefaultViewportInputs();
    renderTabBar();
    tgRender();
    return { t1: t1.id, t2: t2.id, t3: t3.id };
  })()`);

  // Open Coverage from the keyboard, pick the three horizontal cells, open Compare.
  await page.eval("window.__cmpA11y.focus('#tg-coverage-open-strip')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  await page.eval("window.__cmpA11y.focus('#tg-compare-mode')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(180);
  for (const key of ['t1', 't2', 't3']) {
    await page.eval(`window.__cmpA11y.focus('[data-tg-cell="${ids[key]}"][data-tg-cell-view="horizontal"]')`);
    await press(page, 'Enter', 'Enter', 13);
    await sleep(120);
  }
  await page.eval("window.__cmpA11y.focus('#tg-compare-run')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(700);

  const opened = await page.eval(`(() => {
    const card = document.getElementById('tg-compare-card');
    const title = document.getElementById('tg-compare-title');
    return {
      open: !card.hidden,
      role: card.getAttribute('role'),
      labelledby: card.getAttribute('aria-labelledby'),
      titleId: title && title.id,
      titleTabindex: title && title.getAttribute('tabindex'),
      active: window.__cmpA11y.active(),
      chart: !!tgUi.compareChart,
    };
  })()`);
  check('opening Compare shows a named region and moves focus to its heading',
    opened.open && opened.chart && opened.role === 'region'
      && opened.labelledby === 'tg-compare-title' && opened.titleId === 'tg-compare-title'
      && opened.titleTabindex === '-1' && opened.active.id === 'tg-compare-title',
    JSON.stringify(opened));

  // --- table semantics ------------------------------------------------------
  const tables = await page.eval('window.__cmpA11y.tables()');
  check('all four comparison tables carry accessible names',
    tables.length === 4
      && tables[0].label === 'Measurement comparison'
      && tables[1].label === 'Report zoom windows'
      && tables[2].label === 'Automated limit exceedance peaks'
      && tables[3].label === 'User selected points',
    JSON.stringify(tables.map((t) => [t.id, t.label])));
  check('every table header cell is scoped to its column and the swatch column is named',
    tables.every((t) => t.headCount > 0 && t.headScope.every((s) => s === 'col'))
      && tables[0].headNames[0] === 'Colour' && tables[0].headNames[1] === 'Measurement',
    JSON.stringify(tables.map((t) => [t.headNames, t.headScope])));
  check('each data row identifies its measurement with a row header',
    tables[0].rowCount === 3 && tables[0].rowHeads === 3 && /With Variac/.test(tables[0].rowHeadText)
      && tables[1].rowCount === 1 && tables[1].rowHeads === 1 && /With Variac/.test(tables[1].rowHeadText)
      && tables[2].rowCount === 3 && tables[2].rowHeads === 3 && /Without Variac/.test(tables[2].rowHeadText)
      && tables[3].rowCount === 2 && tables[3].rowHeads === 2 && /Without Variac/.test(tables[3].rowHeadText),
    JSON.stringify(tables.map((t) => [t.rowCount, t.rowHeads, t.rowHeadText.slice(0, 60)])));

  const sections = await page.eval('window.__cmpA11y.sections()');
  check('the three management panels are named regions linked to their headings',
    sections.length === 3
      && sections.every((s) => s.labelledby && s.name.length > 5)
      && sections[0].name === 'Report Zoom Windows'
      && sections[1].name === 'Automated Limit Exceedance Peaks'
      && sections[2].name === 'User Selected Points',
    JSON.stringify(sections));

  // --- control names and chart description ----------------------------------
  const canvas = await page.eval('window.__cmpA11y.canvas()');
  check('the comparison canvas is a focusable image with a named description',
    canvas.role === 'img' && canvas.tabindex === '0'
      && canvas.label === 'Overlaid comparison chart'
      && canvas.describedby === 'tg-compare-chart-desc' && canvas.descHidden
      && canvas.haspopup === 'menu' && canvas.controls === 'compare-context-menu'
      && canvas.expanded === 'false',
    JSON.stringify({ role: canvas.role, tab: canvas.tabindex, label: canvas.label, db: canvas.describedby }));
  check('the chart description names every measurement, the frame and keyboard access',
    /Comparison chart with 3 measurements/.test(canvas.descText)
      && /Without Variac \(H\)/.test(canvas.descText) && /With Variac \(H\)/.test(canvas.descText)
      && /Full Load run \(H\)/.test(canvas.descText)
      && /50\.0 MHz to 800\.0 MHz/.test(canvas.descText)
      && /5\.0 to 70\.0 dBµV\/m/.test(canvas.descText)
      && /Shift\+F10 or the Menu key/.test(canvas.descText),
    canvas.descText);
  check('the visible hint also names the keyboard route to the menu',
    /Shift\+F10/.test(canvas.hint), canvas.hint);

  const panelControls = await page.eval('window.__cmpA11y.panelControls()');
  const names = panelControls.map((c) => c.name);
  check('window panel checkboxes and Focus view buttons name the window and measurement',
    names.some((n) => /^Box for Low band on EUT A \/ Small Load — With Variac$/.test(n))
      && names.some((n) => /^Print Low band for EUT A \/ Small Load — With Variac$/.test(n))
      && names.some((n) => /^Focus view on Low band for EUT A \/ Small Load — With Variac$/.test(n)),
    JSON.stringify(names));
  check('point Delete buttons name the point, frequency and measurement',
    names.filter((n) => /^Delete point at /.test(n)).length === 2
      && names.some((n) => /^Delete point at 120\.0000 MHz on EUT A \/ Small Load — Without Variac$/.test(n))
      && names.some((n) => /^Delete point at 200\.0000 MHz on EUT A \/ Small Load — Without Variac$/.test(n)),
    JSON.stringify(names.filter((n) => /^Delete /.test(n))));
  const controls = await page.eval('window.__cmpA11y.controls()');
  check('every visible control in the comparison has a specific accessible name',
    controls.bad.length === 0, controls.count + ' controls; ' + JSON.stringify(controls.bad));

  // --- keyboard context menu ------------------------------------------------
  await page.eval("window.__cmpA11y.focus('#tg-compare-chart')");
  await press(page, 'F10', 'F10', 121, { shift: true });
  await sleep(220);
  const menuOpen = await page.eval(`(() => ({
    canvas: window.__cmpA11y.canvas().expanded,
    active: window.__cmpA11y.active(),
    menu: window.__cmpA11y.menu(),
  }))()`);
  check('Shift+F10 on the chart opens the menu, focuses its first item and reports expanded',
    menuOpen.menu.display === 'block' && menuOpen.canvas === 'true'
      && menuOpen.active.inMenu,
    JSON.stringify(menuOpen.active));
  check('menu items are real buttons with menuitem roles and hidden check glyphs',
    menuOpen.menu.role === 'menu'
      && menuOpen.menu.items.every((i) => i.tag === 'BUTTON' && i.tabindex === '-1')
      && menuOpen.menu.items[0].role === 'menuitem' && menuOpen.menu.items[0].name === '🔄 Reset view (viewport range)'
      && menuOpen.menu.items[1].role === 'menuitemcheckbox'
      && menuOpen.menu.items[1].name === 'Zoom windows 1'
      && menuOpen.menu.items[1].checked === 'true' && menuOpen.menu.items[2].checked === 'false'
      && menuOpen.menu.items[3].checked === 'true'
      && menuOpen.menu.items.slice(1, 4).every((i) => i.glyphHidden)
      && menuOpen.menu.submenuHidden === true,
    JSON.stringify(menuOpen.menu.items));

  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const arrowDown = await page.eval('window.__cmpA11y.active().name');
  await press(page, 'ArrowUp', 'ArrowUp', 38);
  const arrowUp = await page.eval('window.__cmpA11y.active().name');
  await press(page, 'End', 'End', 35);
  const endFocus = await page.eval('window.__cmpA11y.active().name');
  await press(page, 'Home', 'Home', 36);
  const homeFocus = await page.eval('window.__cmpA11y.active().name');
  check('arrow keys, Home and End move through the visible menu items',
    /Zoom windows/.test(arrowDown) && /Reset view/.test(arrowUp)
      && /Save chart as image/.test(endFocus) && /Reset view/.test(homeFocus),
    JSON.stringify({ arrowDown, arrowUp, endFocus, homeFocus }));

  // Toggle the Zoom windows layer with the keyboard; the menu stays open and keeps focus.
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const layerOff = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    menu: window.__cmpA11y.menu(),
    annotations: Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length,
  }))()`);
  check('Enter on a layer checkbox toggles it, keeps the menu open and keeps focus on that item',
    layerOff.menu.display === 'block' && layerOff.active.inMenu
      && /Zoom windows/.test(layerOff.active.name)
      && layerOff.menu.items[1].checked === 'false' && layerOff.annotations === 0,
    JSON.stringify({ active: layerOff.active.name, checked: layerOff.menu.items[1].checked, annotations: layerOff.annotations }));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const layerOn = await page.eval(`(() => ({
    checked: window.__cmpA11y.menu().items[1].checked,
    annotations: Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length,
    active: window.__cmpA11y.active(),
  }))()`);
  check('Enter toggles the layer back on and still holds the menu item focus',
    layerOn.checked === 'true' && layerOn.annotations === 1 && layerOn.active.inMenu,
    JSON.stringify(layerOn));

  // Save opens the format submenu and moves focus into it; Escape closes only the submenu.
  await press(page, 'End', 'End', 35);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(180);
  const submenu = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    hidden: document.getElementById('compare-save-submenu').hidden,
    saveExpanded: document.querySelector('#compare-context-menu [data-compare-action="save"]').getAttribute('aria-expanded'),
    menu: window.__cmpA11y.menu(),
  }))()`);
  check('opening Save reveals the PNG/JPEG submenu and focuses its first item',
    !submenu.hidden && /PNG Image/.test(submenu.active.name) && submenu.saveExpanded === 'true'
      && submenu.menu.items.filter((i) => /Image/.test(i.name)).every((i) => i.visible),
    JSON.stringify({ active: submenu.active.name, hidden: submenu.hidden, expanded: submenu.saveExpanded }));
  await press(page, 'ArrowDown', 'ArrowDown', 40);
  const subNext = await page.eval('window.__cmpA11y.active().name');
  check('ArrowDown moves from PNG to JPEG inside the submenu', /JPEG Image/.test(subNext), subNext);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(180);
  const subClosed = await page.eval(`(() => ({
    hidden: document.getElementById('compare-save-submenu').hidden,
    active: window.__cmpA11y.active().name,
    menuDisplay: window.__cmpA11y.menu().display,
    saveExpanded: document.querySelector('#compare-context-menu [data-compare-action="save"]').getAttribute('aria-expanded'),
    compareOpen: tgUi.compareOpen,
  }))()`);
  check('Escape closes the submenu, returns focus to Save and leaves Compare open',
    subClosed.hidden && /Save chart as image/.test(subClosed.active)
      && subClosed.menuDisplay === 'block' && subClosed.saveExpanded === 'false'
      && subClosed.compareOpen,
    JSON.stringify(subClosed));

  // Escape closes the menu, returns focus to the canvas, and does not close Compare.
  await press(page, 'Escape', 'Escape', 27);
  await sleep(180);
  const menuClosed = await page.eval(`(() => ({
    display: window.__cmpA11y.menu().display,
    active: window.__cmpA11y.active().id,
    expanded: window.__cmpA11y.canvas().expanded,
    compareOpen: tgUi.compareOpen,
  }))()`);
  check('Escape closes the menu, returns focus to the canvas and keeps Compare open',
    menuClosed.display === 'none' && menuClosed.active === 'tg-compare-chart'
      && menuClosed.expanded === 'false' && menuClosed.compareOpen,
    JSON.stringify(menuClosed));

  // The Menu key opens it as well.
  await press(page, 'ContextMenu', 'ContextMenu', 93);
  await sleep(180);
  const contextKey = await page.eval(`({
    display: window.__cmpA11y.menu().display,
    active: window.__cmpA11y.active(),
    expanded: window.__cmpA11y.canvas().expanded,
  })`);
  check('the Menu key opens the comparison menu from the focused chart',
    contextKey.display === 'block' && contextKey.expanded === 'true' && contextKey.active.inMenu,
    JSON.stringify(contextKey));
  await press(page, 'Escape', 'Escape', 27);
  await sleep(160);

  // Reset from the menu returns focus to the canvas and restores the viewport.
  await page.eval(`window.__cmpA11y.focus('#tg-compare-chart')`);
  await press(page, 'F10', 'F10', 121, { shift: true });
  await sleep(160);
  await page.eval(`(() => { tgCompareApplyView(100, 400, 10, 60); })()`);
  await page.eval("window.__cmpA11y.focus('#compare-context-menu [data-compare-action=\"reset\"]')");
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const resetFromMenu = await page.eval(`(() => ({
    active: window.__cmpA11y.active().id,
    x: [tgUi.compareChart.options.scales.x.min, tgUi.compareChart.options.scales.x.max],
    y: [tgUi.compareChart.options.scales.y.min, tgUi.compareChart.options.scales.y.max],
    display: window.__cmpA11y.menu().display,
  }))()`);
  check('menu Reset view restores the frame, closes the menu and returns focus to the canvas',
    resetFromMenu.display === 'none' && resetFromMenu.active === 'tg-compare-chart'
      && Math.abs(resetFromMenu.x[0] - 50) < 1e-6 && Math.abs(resetFromMenu.x[1] - 800) < 1e-6
      && Math.abs(resetFromMenu.y[0] - 5) < 1e-6 && Math.abs(resetFromMenu.y[1] - 70) < 1e-6,
    JSON.stringify(resetFromMenu));

  // --- panel controls: keyboard + focus retention ---------------------------
  await page.eval(`window.__cmpA11y.focus('#tg-compare-windows-table [data-compare-window-visible]')`);
  await press(page, ' ', 'Space', 32);
  await sleep(250);
  const boxOff = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    checked: document.querySelector('#tg-compare-windows-table [data-compare-window-visible]').checked,
    annotations: Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length,
  }))()`);
  check('Space on Box hides the window and returns focus to the replacement checkbox',
    boxOff.checked === false && boxOff.annotations === 0
      && boxOff.active.dataset.compareWindowVisible === '0:0',
    JSON.stringify({ checked: boxOff.checked, active: boxOff.active.dataset }));
  await press(page, ' ', 'Space', 32);
  await sleep(250);
  const boxOn = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    checked: document.querySelector('#tg-compare-windows-table [data-compare-window-visible]').checked,
    annotations: Object.keys(tgUi.compareChart.options.plugins.annotation.annotations || {}).length,
  }))()`);
  check('Space on Box shows the window again and keeps focus across the re-render',
    boxOn.checked === true && boxOn.annotations === 1
      && boxOn.active.dataset.compareWindowVisible === '0:0',
    JSON.stringify({ checked: boxOn.checked, active: boxOn.active.dataset }));

  await page.eval(`window.__cmpA11y.focus('#tg-compare-windows-table [data-compare-window-print]')`);
  await press(page, ' ', 'Space', 32);
  await sleep(180);
  const printToggle = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    checked: document.querySelector('#tg-compare-windows-table [data-compare-window-print]').checked,
  }))()`);
  check('Space on Print toggles the print flag and keeps focus on that checkbox',
    printToggle.checked === false && printToggle.active.dataset.compareWindowPrint === '0:0',
    JSON.stringify(printToggle));

  await page.eval(`window.__cmpA11y.focus('#tg-compare-windows-table [data-compare-window-focus]')`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const focusView = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    x: [tgUi.compareChart.options.scales.x.min, tgUi.compareChart.options.scales.x.max],
    y: [tgUi.compareChart.options.scales.y.min, tgUi.compareChart.options.scales.y.max],
  }))()`);
  check('Enter on Focus view frames the window and leaves focus on the button',
    focusView.active.dataset.compareWindowFocus === '0:0'
      && Math.abs(focusView.x[0] - 30) < 1e-6 && Math.abs(focusView.x[1] - 500) < 1e-6
      && Math.abs(focusView.y[0] - 20) < 1e-6 && Math.abs(focusView.y[1] - 60) < 1e-6,
    JSON.stringify({ active: focusView.active.dataset, x: focusView.x, y: focusView.y }));

  // Capture current view rebuilds the panels; focus must come back to Capture.
  await page.eval(`window.__cmpA11y.focus('#tg-compare-capture')`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(300);
  const captured = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    rows: document.querySelectorAll('#tg-compare-windows-table tbody tr').length,
    h1: projectState.project.graphs.h1.zoomWindows.length,
    h2: projectState.project.graphs.h2.zoomWindows.length,
    h3: projectState.project.graphs.h3.zoomWindows.length,
  }))()`);
  check('Capture current view adds the frame to every view and returns focus to Capture',
    captured.active.id === 'tg-compare-capture' && captured.rows === 3
      && captured.h1 === 1 && captured.h2 === 1 && captured.h3 === 1,
    JSON.stringify(captured));

  await page.eval(`window.__cmpA11y.focus('#tg-compare-points-table [data-compare-point-delete]')`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const deleted = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    rows: document.querySelectorAll('#tg-compare-points-table tbody tr').length,
    markers: projectState.project.graphs.h1.markers.length,
  }))()`);
  check('Delete removes the point and moves focus to the next Delete button',
    deleted.markers === 1 && deleted.rows === 1
      && !!deleted.active.dataset.comparePointDelete,
    JSON.stringify({ markers: deleted.markers, active: deleted.active.dataset }));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const deletedLast = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    markers: projectState.project.graphs.h1.markers.length,
    empty: /No user selected points/.test(document.getElementById('tg-compare-points-table').innerText),
  }))()`);
  check('deleting the last point falls focus back to the chart instead of the body',
    deletedLast.markers === 0 && deletedLast.empty && deletedLast.active.id === 'tg-compare-chart',
    JSON.stringify(deletedLast));

  // --- header actions: reset, print name, back + Escape focus return ---------
  await page.eval(`(() => { tgCompareApplyView(100, 300, 10, 50); })()`);
  await page.eval(`window.__cmpA11y.focus('#tg-compare-reset-view')`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const resetButton = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    x: [tgUi.compareChart.options.scales.x.min, tgUi.compareChart.options.scales.x.max],
    printName: window.__cmpA11y.active && document.getElementById('tg-compare-print').getAttribute('aria-label'),
  }))()`);
  check('Reset view restores the viewport frame and keeps focus on the Reset button',
    resetButton.active.id === 'tg-compare-reset-view'
      && Math.abs(resetButton.x[0] - 50) < 1e-6 && Math.abs(resetButton.x[1] - 800) < 1e-6,
    JSON.stringify({ active: resetButton.active.id, x: resetButton.x }));
  check('the Print comparison and Back buttons have explicit names',
    resetButton.printName === 'Print comparison'
      && await page.eval("document.getElementById('tg-compare-back').getAttribute('aria-label') === 'Back to Coverage'"));

  await page.eval(`window.__cmpA11y.focus('#tg-compare-back')`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(250);
  const afterBack = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    compareHidden: document.getElementById('tg-compare-card').hidden,
    coverageShown: !document.getElementById('tg-coverage-card').hidden,
    chips: document.querySelectorAll('#tg-compare-chips .tg-compare-chip').length,
  }))()`);
  check('Back returns to Coverage, keeps the picks and returns focus to Compare',
    afterBack.compareHidden && afterBack.coverageShown && afterBack.chips === 3
      && afterBack.active.id === 'tg-compare-run',
    JSON.stringify(afterBack));

  // Reopen and check Escape returns focus to the Compare button too.
  await press(page, 'Enter', 'Enter', 13);
  await sleep(500);
  await page.eval(`window.__cmpA11y.focus('#tg-compare-title')`);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(200);
  const afterEscape = await page.eval(`(() => ({
    active: window.__cmpA11y.active(),
    compareHidden: document.getElementById('tg-compare-card').hidden,
    coverageShown: !document.getElementById('tg-coverage-card').hidden,
  }))()`);
  check('Escape closes Compare and returns focus to the Compare button in Coverage',
    afterEscape.compareHidden && afterEscape.coverageShown
      && afterEscape.active.id === 'tg-compare-run',
    JSON.stringify(afterEscape));

  check('no uncaught page errors during the walkthrough', page.errors.length === 0, JSON.stringify(page.errors));
} finally {
  await browser?.close();
  server.close();
}

if (failures) {
  console.error(`\n${failures} compare accessibility check(s) failed`);
  process.exit(1);
}
console.log('\nAll Compare view accessibility checks passed.');
