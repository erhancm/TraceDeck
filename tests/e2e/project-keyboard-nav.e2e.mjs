// End-to-end keyboard walkthrough of the Projects ("Open Project") dialog and the
// Views tab strip: tab semantics and Arrow/Home/End navigation for the storage tabs,
// keyboard-activatable folder breadcrumbs, per-row accessible names, dialog role and
// focus return, and visible focus rings on the tab controls.
//
//   node tests/e2e/project-keyboard-nav.e2e.mjs
//   PORT=8843 CDP_PORT=9443 node tests/e2e/project-keyboard-nav.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8843);
const CDP_PORT = Number(process.env.CDP_PORT || 9443);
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
  // Buttons only fire click on Enter/Space when the key produces text, as a real keyboard does.
  const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: text ? 'keyDown' : 'rawKeyDown', key, code, text,
    windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(120);
}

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

  // Seed two views (so the Views tab strip has a close button and an active rename
  // button) and two local folders nested under Root for breadcrumb navigation.
  await page.eval(`(() => {
    function makeGraph(id, name) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 100; i++) {
        freqs.push(30 * Math.pow(1000 / 30, i / 100));
        amps.push(35 + 4 * Math.sin(i / 19));
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
      projectState.project.graphs[id] = g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Keyboard walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    makeGraph('g1', 'Horizontal view');
    makeGraph('g2', 'Vertical view');
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    updateProjectDisplay();
    localStorage.setItem('labviewer:localFolders', JSON.stringify([
      { id: 'fa', name: 'Archive', parentId: null },
      { id: 'fb', name: 'Deep', parentId: 'fa' },
    ]));
    return true;
  })()`);
  await page.waitFor(`emcChart && emcChart.data`, { timeoutMs: 8000 });

  // ---- 1. Open Project dialog from the More menu using only the keyboard ----
  await page.eval(`document.getElementById('btn-file-menu').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  for (let i = 0; i < 8; i++) {
    if (await page.eval(`document.activeElement && document.activeElement.id === 'btn-project-load'`)) break;
    await press(page, 'ArrowDown', 'ArrowDown', 40);
  }
  check('the keyboard reaches the Open Project item',
    await page.eval(`document.activeElement && document.activeElement.id === 'btn-project-load'`));
  await press(page, 'Enter', 'Enter', 13);
  await sleep(150);
  const dialogInfo = await page.eval(`(() => {
    const overlay = document.getElementById('project-modal-overlay');
    const dialog = document.getElementById('project-modal-dialog');
    const active = document.activeElement;
    return {
      open: overlay.classList.contains('active'),
      role: dialog.getAttribute('role'),
      modal: dialog.getAttribute('aria-modal'),
      labelledby: dialog.getAttribute('aria-labelledby'),
      titleId: document.getElementById('project-modal-title') && document.getElementById('project-modal-title').id,
      focusedId: active ? active.id : null,
      inDialog: !!active && dialog.contains(active),
    };
  })()`);
  check('Enter opens the Open Project dialog', dialogInfo.open, JSON.stringify(dialogInfo));
  check('the Project dialog exposes role=dialog, aria-modal and a label',
    dialogInfo.role === 'dialog' && dialogInfo.modal === 'true'
    && dialogInfo.labelledby === dialogInfo.titleId, JSON.stringify(dialogInfo));
  check('focus starts on the dialog heading so its title and purpose are announced',
    dialogInfo.inDialog && dialogInfo.focusedId === 'project-modal-title', JSON.stringify(dialogInfo));
  const descInfo = await page.eval(`(() => {
    const d = document.getElementById('project-modal-dialog');
    const id = d.getAttribute('aria-describedby');
    return { id, text: (document.getElementById(id) || {}).textContent || '',
      tabIndex: document.getElementById('project-modal-title').tabIndex };
  })()`);
  check('the dialog is described and its heading is programmatically focusable',
    descInfo.id === 'project-modal-desc' && descInfo.text.trim().length > 20 && descInfo.tabIndex === -1,
    JSON.stringify(descInfo));
  await press(page, 'Tab', 'Tab', 9);
  check('Tab from the heading reaches the active storage tab',
    await page.eval(`document.activeElement && document.activeElement.id === 'proj-tab-recent'`));

  // ---- 2. Storage tabs are a proper tablist with roving tabindex ----
  const tabs = await page.eval(`Array.from(document.querySelectorAll('#proj-tabs .proj-tab')).map(t => ({
    id: t.id, role: t.getAttribute('role'), selected: t.getAttribute('aria-selected'),
    controls: t.getAttribute('aria-controls'), tabIndex: t.tabIndex,
  }))`);
  check('the storage tabs form a labelled tablist',
    await page.eval(`document.getElementById('proj-tabs').getAttribute('role') === 'tablist'`)
    && tabs.length === 3 && tabs.every(t => t.role === 'tab' && t.controls), JSON.stringify(tabs));
  check('the active storage tab is selected and in the tab order',
    tabs[0].selected === 'true' && tabs[0].tabIndex === 0
    && tabs[1].selected === 'false' && tabs[1].tabIndex === -1, JSON.stringify(tabs[0]));

  await press(page, 'ArrowRight', 'ArrowRight', 39);
  const afterRight = await page.eval(`(() => ({
    focused: document.activeElement && document.activeElement.id,
    active: Array.from(document.querySelectorAll('#proj-tabs .proj-tab.active')).map(t => t.id),
    selected: Array.from(document.querySelectorAll('#proj-tabs .proj-tab[aria-selected="true"]')).map(t => t.id),
    panel: Array.from(document.querySelectorAll('.proj-tab-panel.active')).map(p => p.id),
    tabIndexes: Array.from(document.querySelectorAll('#proj-tabs .proj-tab')).map(t => t.tabIndex),
  }))()`);
  check('ArrowRight switches to This Device and moves focus with the selection',
    afterRight.focused === 'proj-tab-local' && afterRight.active.join() === 'proj-tab-local'
    && afterRight.selected.join() === 'proj-tab-local' && afterRight.panel.join() === 'proj-panel-local'
    && afterRight.tabIndexes.join() === '-1,0,-1', JSON.stringify(afterRight));

  await press(page, 'End', 'End', 35);
  const afterEnd = await page.eval(`({
    focused: document.activeElement.id,
    panel: Array.from(document.querySelectorAll('.proj-tab-panel.active')).map(p => p.id).join(),
  })`);
  check('End jumps to the Cloud tab', afterEnd.focused === 'proj-tab-cloud' && afterEnd.panel === 'proj-panel-cloud',
    JSON.stringify(afterEnd));
  await press(page, 'Home', 'Home', 36);
  const afterHome = await page.eval(`({
    focused: document.activeElement.id,
    panel: Array.from(document.querySelectorAll('.proj-tab-panel.active')).map(p => p.id).join(),
  })`);
  check('Home jumps back to the Recent tab', afterHome.focused === 'proj-tab-recent' && afterHome.panel === 'proj-panel-recent',
    JSON.stringify(afterHome));
  check('the focused storage tab shows a visible focus ring', await page.eval(`(() => {
    const s = getComputedStyle(document.getElementById('proj-tab-recent'));
    return s.outlineStyle === 'solid' && parseFloat(s.outlineWidth) >= 2;
  })()`));

  // ---- 3. Breadcrumb trail is keyboard-operable ----
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  await page.waitFor(`document.querySelector('#local-browser-list [data-action="open"]')`, { timeoutMs: 4000 });
  const rowLabels = await page.eval(`(() => {
    const row = document.querySelector('#local-browser-list .proj-list-item');
    return Array.from(row.querySelectorAll('button')).map(b => ({
      action: b.dataset.action, label: b.getAttribute('aria-label'),
    }));
  })()`);
  check('folder row buttons carry the folder name in their accessible labels',
    rowLabels.some(b => b.action === 'open' && b.label === 'Open folder Archive')
    && rowLabels.some(b => b.action === 'menu' && /More actions for folder Archive/.test(b.label || '')),
    JSON.stringify(rowLabels));

  await page.eval(`document.querySelector('#local-browser-list [data-action="open"]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await page.waitFor(`document.querySelectorAll('#local-breadcrumb .crumb').length === 2`, { timeoutMs: 4000 });
  const trail = await page.eval(`Array.from(document.querySelectorAll('#local-breadcrumb .crumb')).map(c => ({
    tag: c.tagName, id: c.dataset.folderId, text: c.textContent.trim(),
    current: c.getAttribute('aria-current'), tabIndex: c.tagName === 'BUTTON' ? c.tabIndex : null,
  }))`);
  check('ancestor breadcrumb is a real button and the current folder is marked aria-current',
    trail[0].tag === 'BUTTON' && trail[0].id === '' && trail[0].tabIndex === 0
    && trail[1].tag === 'SPAN' && trail[1].current === 'page' && trail[1].id === 'fa', JSON.stringify(trail));

  await page.eval(`document.querySelector('#local-breadcrumb .crumb[data-folder-id=""]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await page.waitFor(`document.querySelectorAll('#local-breadcrumb .crumb').length === 1`, { timeoutMs: 4000 });
  const backAtRoot = await page.eval(`(() => ({
    crumbs: Array.from(document.querySelectorAll('#local-breadcrumb .crumb')).map(c => ({
      tag: c.tagName, current: c.getAttribute('aria-current'),
    })),
    folders: Array.from(document.querySelectorAll('#local-browser-list [data-action="open"]'))
      .map(b => b.getAttribute('aria-label')),
  }))()`);
  check('Enter on the Root breadcrumb returns to the root folder listing',
    backAtRoot.crumbs.length === 1 && backAtRoot.crumbs[0].current === 'page'
    && backAtRoot.folders.includes('Open folder Archive'), JSON.stringify(backAtRoot));

  // ---- 4. Escape closes the dialog and returns focus to the More button ----
  await press(page, 'Escape', 'Escape', 27);
  const afterEscape = await page.eval(`(() => ({
    open: document.getElementById('project-modal-overlay').classList.contains('active'),
    focused: document.activeElement && document.activeElement.id,
  }))()`);
  check('Escape closes the Project dialog and hands focus back to the More button',
    !afterEscape.open && afterEscape.focused === 'btn-file-menu', JSON.stringify(afterEscape));

  // ---- 5. Views tab strip: labels on nested controls and visible focus ring ----
  const viewTabs = await page.eval(`Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab')).map(t => ({
    label: t.getAttribute('aria-label'),
    close: t.querySelector('.tab-close') && t.querySelector('.tab-close').getAttribute('aria-label'),
    rename: t.querySelector('.tab-rename') && t.querySelector('.tab-rename').getAttribute('aria-label'),
  }))`);
  check('the Views strip is a tablist with per-view control labels',
    await page.eval(`document.getElementById('graph-tab-bar').getAttribute('role') === 'tablist'`)
    && viewTabs.length === 2
    && viewTabs[0].close === 'Close view Horizontal view'
    && viewTabs[0].rename === 'Rename view Horizontal view', JSON.stringify(viewTabs));

  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab.active').focus(); true`);
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  const viewFocus = await page.eval(`(() => {
    const t = document.querySelector('#graph-tab-bar .graph-tab.active');
    const s = getComputedStyle(t);
    return {
      current: projectState.project.currentGraphId,
      focused: document.activeElement === t,
      focusVisible: t.matches(':focus-visible'),
      outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth,
    };
  })()`);
  check('ArrowRight moves to the next view tab with a visible focus ring',
    viewFocus.current === 'g2' && viewFocus.focused && viewFocus.focusVisible
    && viewFocus.outlineStyle === 'solid' && parseFloat(viewFocus.outlineWidth) >= 2, JSON.stringify(viewFocus));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll project/view keyboard accessibility checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
