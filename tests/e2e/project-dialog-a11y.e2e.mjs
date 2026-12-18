// Browser accessibility walkthrough of the Project Open / Save As dialog:
// named dialog + description, heading focus, tab/panel semantics and announcements,
// recent/local/cloud row list semantics, breadcrumb names, focus across re-renders,
// live loading/error status and labelled name inputs.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/project-dialog-a11y.e2e.mjs
//   PORT=8882 CDP_PORT=9472 node tests/e2e/project-dialog-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8882);
const CDP_PORT = Number(process.env.CDP_PORT || 9472);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

let cloudFail = false;
let cloudDelay = 0;

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const path = decodeURIComponent(url.pathname);
      if (path === '/__delay') { cloudDelay = Number(url.searchParams.get('ms') || 0) || 0; res.writeHead(200).end('ok'); return; }
      if (path === '/__cloud-fail') { cloudFail = url.searchParams.get('on') === '1'; res.writeHead(200).end('ok'); return; }
      if (path === '/api/v2/folders') {
        if (cloudDelay) await sleep(cloudDelay);
        if (cloudFail) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'offline' })); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ folders: [
          { id: 'cf1', name: 'Cloud Folder', parent_id: null, children: [
            { id: 'cf2', name: 'Nested', parent_id: 'cf1', children: [] },
          ] },
        ] }));
        return;
      }
      if (path === '/api/v2/projects') {
        if (cloudDelay) await sleep(cloudDelay);
        if (cloudFail) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'offline' })); return; }
        const folder = url.searchParams.get('folder');
        const projects = folder === 'cf1'
          ? [{ id: 'cp2', name: 'Nested Project', folder_id: 'cf1', size: 2048, updated_at: '2026-12-01 10:00:00' }]
          : [{ id: 'cp1', name: 'Cloud One', folder_id: null, size: 4096, updated_at: '2026-12-01 10:00:00' }];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects }));
        return;
      }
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
  await sleep(140);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1000'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`(() => {
    localStorage.clear();
    localStorage.setItem('labviewer:recentProjects', JSON.stringify([
      { id: 'rp1', name: 'Recent One', folderId: null, updatedAt: Date.now() },
    ]));
    localStorage.setItem('labviewer:localFolders', JSON.stringify([
      { id: 'lf1', name: 'Local Folder', parentId: null },
    ]));
    localStorage.setItem('labviewer:myProjects', JSON.stringify([
      { id: 'lp1', name: 'Local One', folderId: null, graphCount: 1, traceCount: 2, updatedAt: Date.now() },
      { id: 'lp2', name: 'Filed Project', folderId: 'lf1', graphCount: 2, traceCount: 4, updatedAt: Date.now() },
    ]));
    return true;
  })()`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.waitFor(`!!document.getElementById('btn-file-menu')`, { timeoutMs: 15000 });

  // ---- 1. Open dialog: name, description, heading focus ----
  await page.eval(`(() => {
    const opener = document.getElementById('btn-file-menu');
    opener.focus();
    opener.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    openProjectModal('open');
    return true;
  })()`);
  await page.waitFor(`document.getElementById('project-modal-overlay').classList.contains('active')`, { timeoutMs: 4000 });
  await sleep(200);
  const dialogInfo = await page.eval(`(() => {
    const ov = document.getElementById('project-modal-overlay');
    const d = document.getElementById('project-modal-dialog');
    const title = document.getElementById('project-modal-title');
    const descId = d.getAttribute('aria-describedby');
    const desc = descId ? document.getElementById(descId) : null;
    const a = document.activeElement;
    return {
      open: ov.classList.contains('active'),
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'),
      labelledby: d.getAttribute('aria-labelledby'), titleText: title.textContent.trim(),
      descId, descText: desc ? desc.textContent.trim() : '',
      descVisible: !!desc && desc.getClientRects().length > 0,
      activeId: a ? a.id : '', activeTag: a ? a.tagName : '', activeTabIndex: a ? a.tabIndex : null,
      activeInside: !!a && d.contains(a),
    };
  })()`);
  check('the Project dialog opens with role=dialog and aria-modal',
    dialogInfo.open && dialogInfo.role === 'dialog' && dialogInfo.modal === 'true', JSON.stringify(dialogInfo));
  check('the dialog is labelled by its visible title and described by its purpose',
    dialogInfo.labelledby === 'project-modal-title' && /Open Project/.test(dialogInfo.titleText)
    && dialogInfo.descId === 'project-modal-desc' && /open/i.test(dialogInfo.descText)
    && /browser|cloud/i.test(dialogInfo.descText) && dialogInfo.descVisible, JSON.stringify(dialogInfo));
  check('focus enters on the programmatically focusable heading',
    dialogInfo.activeInside && dialogInfo.activeId === 'project-modal-title'
    && dialogInfo.activeTag === 'H2' && dialogInfo.activeTabIndex === -1, JSON.stringify(dialogInfo));

  // ---- 2. Tabs: semantics, keyboard switching, live panel summary ----
  const tabInfo = await page.eval(`(() => {
    const tl = document.getElementById('proj-tabs');
    const tabs = Array.from(tl.querySelectorAll('[role="tab"]'));
    const panels = Array.from(document.querySelectorAll('.proj-tab-panel'));
    return {
      listRole: tl.getAttribute('role'), listLabel: tl.getAttribute('aria-label'),
      tabs: tabs.map(t => ({ id: t.id, selected: t.getAttribute('aria-selected'), controls: t.getAttribute('aria-controls'), tabIndex: t.tabIndex })),
      panels: panels.map(p => ({ id: p.id, role: p.getAttribute('role'), labelledby: p.getAttribute('aria-labelledby') })),
      status: document.getElementById('proj-modal-status').getAttribute('role'),
      statusLive: document.getElementById('proj-modal-status').getAttribute('aria-live'),
      errorRole: document.getElementById('proj-modal-error').getAttribute('role'),
    };
  })()`);
  check('the storage switcher is a labelled tablist with three controlled tabs',
    tabInfo.listRole === 'tablist' && tabInfo.listLabel === 'Project sources' && tabInfo.tabs.length === 3
    && tabInfo.tabs.every(t => t.controls && t.selected) && tabInfo.tabs[0].tabIndex === 0
    && tabInfo.tabs.slice(1).every(t => t.tabIndex === -1), JSON.stringify(tabInfo));
  check('each tab panel exposes role=tabpanel tied back to its tab',
    tabInfo.panels.length === 3 && tabInfo.panels.every(p => p.role === 'tabpanel' && p.labelledby), JSON.stringify(tabInfo.panels));
  check('the dialog has polite status and assertive error live regions',
    tabInfo.status === 'status' && tabInfo.statusLive === 'polite' && tabInfo.errorRole === 'alert', JSON.stringify(tabInfo));

  await press(page, 'Tab', 'Tab', 9);
  check('Tab from the heading reaches the active storage tab',
    await page.eval(`document.activeElement && document.activeElement.id === 'proj-tab-recent'`));
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  await sleep(120);
  const afterLocalTab = await page.eval(`({
    focused: document.activeElement.id,
    selected: document.querySelector('#proj-tabs .proj-tab.active').id,
    panel: document.querySelector('.proj-tab-panel.active').id,
    status: document.getElementById('proj-modal-status').textContent,
  })`);
  check('ArrowRight switches to This Device and announces the panel contents',
    afterLocalTab.focused === 'proj-tab-local' && afterLocalTab.selected === 'proj-tab-local'
    && afterLocalTab.panel === 'proj-panel-local' && /Local projects in Root: 2 items/.test(afterLocalTab.status), JSON.stringify(afterLocalTab));

  // ---- 3. Recent list semantics ----
  await press(page, 'Home', 'Home', 36);
  await sleep(120);
  const recentInfo = await page.eval(`(() => {
    const list = document.getElementById('proj-recent-list');
    const row = list.querySelector('[role="listitem"]');
    const btn = row && row.querySelector('[data-action="load"]');
    return {
      focused: document.activeElement.id,
      role: list.getAttribute('role'), label: list.getAttribute('aria-label'),
      rowRole: row && row.getAttribute('role'), rowText: row ? row.textContent.replace(/\\s+/g, ' ').trim() : '',
      btnLabel: btn && btn.getAttribute('aria-label'),
      status: document.getElementById('proj-modal-status').textContent,
    };
  })()`);
  check('the Recent pane is a named list with a listitem row and named Load button',
    recentInfo.role === 'list' && recentInfo.label === 'Recent projects'
    && recentInfo.rowRole === 'listitem' && /Recent One/.test(recentInfo.rowText)
    && recentInfo.btnLabel === 'Load project Recent One', JSON.stringify(recentInfo));
  check('switching to Recent announces its item count',
    recentInfo.focused === 'proj-tab-recent' && /Recent projects: 1 item/.test(recentInfo.status), JSON.stringify(recentInfo));

  // ---- 4. Local browser: labels, breadcrumb navigation, focus restoration ----
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  await sleep(150);
  const localRoot = await page.eval(`(() => {
    const list = document.getElementById('local-browser-list');
    const crumb = document.getElementById('local-breadcrumb');
    const rows = Array.from(list.querySelectorAll('[role="listitem"]'));
    const cur = crumb.querySelector('.crumb.current');
    return {
      role: list.getAttribute('role'), label: list.getAttribute('aria-label'),
      rows: rows.map(r => ({ text: r.textContent.replace(/\\s+/g, ' ').trim(),
        buttons: Array.from(r.querySelectorAll('button')).map(b => b.getAttribute('aria-label')).filter(Boolean) })),
      navRole: crumb.getAttribute('role'), navLabel: crumb.getAttribute('aria-label'),
      curTag: cur && cur.tagName, curCurrent: cur && cur.getAttribute('aria-current'), curTab: cur && cur.tabIndex,
      status: document.getElementById('proj-modal-status').textContent,
    };
  })()`);
  check('the local pane is a named list of listitem folder and project rows',
    localRoot.role === 'list' && localRoot.label === 'Local projects in Root' && localRoot.rows.length === 2
    && localRoot.rows.every(r => r.buttons.length >= 1)
    && localRoot.rows[0].buttons.includes('Open folder Local Folder')
    && localRoot.rows[1].buttons.includes('Load project Local One')
    && localRoot.rows[1].buttons.includes('More actions for project Local One'), JSON.stringify(localRoot));
  check('the breadcrumb is a named folder path whose current segment is focusable and marked current',
    localRoot.navRole === 'navigation' && localRoot.navLabel === 'Folder path'
    && localRoot.curTag === 'SPAN' && localRoot.curCurrent === 'page' && localRoot.curTab === -1, JSON.stringify(localRoot));
  check('switching to This Device announces its item count',
    /Local projects in Root: 2 items/.test(localRoot.status), JSON.stringify(localRoot));

  await page.eval(`document.querySelector('#local-browser-list [data-action="open"]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await page.waitFor(`document.querySelectorAll('#local-breadcrumb .crumb').length === 2`, { timeoutMs: 4000 });
  await sleep(120);
  const localInside = await page.eval(`(() => {
    const crumb = document.getElementById('local-breadcrumb');
    const cur = crumb.querySelector('.crumb.current');
    const up = crumb.querySelector('button.crumb');
    const list = document.getElementById('local-browser-list');
    const a = document.activeElement;
    return {
      focusedId: a ? a.id : '', focusedClass: a ? a.className : '', focusedText: a ? a.textContent.trim() : '',
      focusedInDialog: !!a && document.getElementById('project-modal-dialog').contains(a),
      curText: cur && cur.textContent.trim(), curTab: cur && cur.tabIndex,
      upLabel: up && up.getAttribute('aria-label'),
      label: list.getAttribute('aria-label'), rowText: list.textContent.replace(/\\s+/g, ' ').trim(),
      status: document.getElementById('proj-modal-status').textContent,
    };
  })()`);
  check('opening a folder re-renders and returns focus to the new current breadcrumb',
    localInside.focusedInDialog && localInside.focusedId === '' && /crumb current/.test(localInside.focusedClass)
    && localInside.curText === 'Local Folder' && localInside.curTab === -1 && localInside.focusedText === 'Local Folder',
    JSON.stringify(localInside));
  check('the nested folder lists its project and names the ancestor breadcrumb',
    localInside.label === 'Local projects in Local Folder' && /Filed Project/.test(localInside.rowText)
    && localInside.upLabel === 'Go to folder 📁 Root', JSON.stringify(localInside));
  check('navigating into a folder announces the new folder and count',
    /Local folder Local Folder: 1 item\./.test(localInside.status), JSON.stringify(localInside));

  await press(page, 'Tab', 'Tab', 9);
  check('Tab from the restored breadcrumb moves on to the folder search field',
    await page.eval(`document.activeElement && document.activeElement.id === 'local-search-input'`));

  // Search with no hits announces an empty state and removes list semantics.
  await page.eval(`(() => {
    const input = document.getElementById('local-search-input');
    input.value = 'zzz'; input.dispatchEvent(new Event('input', { bubbles: true })); return true;
  })()`);
  await sleep(320);
  const localEmpty = await page.eval(`(() => {
    const list = document.getElementById('local-browser-list');
    return { role: list.getAttribute('role'), text: list.textContent.trim(),
      status: document.getElementById('proj-modal-status').textContent };
  })()`);
  check('a search with no matches shows and announces No matches without list role',
    localEmpty.role === null && localEmpty.text === 'No matches.'
    && /Local folder Local Folder: No matches\./.test(localEmpty.status), JSON.stringify(localEmpty));

  await page.eval(`(() => {
    const input = document.getElementById('local-search-input');
    input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); return true;
  })()`);
  await sleep(320);
  await page.eval(`document.querySelector('#local-breadcrumb button.crumb').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await page.waitFor(`document.querySelectorAll('#local-breadcrumb .crumb').length === 1`, { timeoutMs: 4000 });
  await sleep(120);
  const localBack = await page.eval(`(() => {
    const crumb = document.getElementById('local-breadcrumb');
    const cur = crumb.querySelector('.crumb.current');
    const a = document.activeElement;
    return { focusedClass: a ? a.className : '', curText: cur && cur.textContent.trim(),
      label: document.getElementById('local-browser-list').getAttribute('aria-label'),
      status: document.getElementById('proj-modal-status').textContent };
  })()`);
  check('Enter on the Root breadcrumb returns to Root and focuses its current crumb',
    /crumb current/.test(localBack.focusedClass) && localBack.curText === '📁 Root'
    && localBack.label === 'Local projects in Root' && /Local folder Root: 2 items\./.test(localBack.status),
    JSON.stringify(localBack));

  // ---- 5. Cloud browser: list names, async folder navigation, focus, loading, error ----
  await page.eval(`document.getElementById('proj-tab-cloud').focus(); true`);
  await press(page, 'End', 'End', 35);
  await page.waitFor(`document.querySelector('#cloud-browser-list [data-action="open"]')`, { timeoutMs: 5000 });
  await sleep(150);
  const cloudRoot = await page.eval(`(() => {
    const list = document.getElementById('cloud-browser-list');
    const rows = Array.from(list.querySelectorAll('[role="listitem"]'));
    return {
      focused: document.activeElement.id,
      role: list.getAttribute('role'), label: list.getAttribute('aria-label'),
      rows: rows.map(r => ({ text: r.textContent.replace(/\\s+/g, ' ').trim(),
        buttons: Array.from(r.querySelectorAll('button')).map(b => b.getAttribute('aria-label')).filter(Boolean) })),
      status: document.getElementById('proj-modal-status').textContent,
    };
  })()`);
  check('the cloud pane is a named list of listitem folder and project rows',
    cloudRoot.role === 'list' && cloudRoot.label === 'Cloud projects in Root' && cloudRoot.rows.length === 2
    && cloudRoot.rows[0].buttons.includes('Open folder Cloud Folder')
    && cloudRoot.rows[1].buttons.includes('Load project Cloud One')
    && cloudRoot.rows[1].buttons.includes('More actions for project Cloud One'), JSON.stringify(cloudRoot));
  check('the settled cloud pane announces its folder and count',
    /Cloud projects in Root: 2 items\./.test(cloudRoot.status), JSON.stringify(cloudRoot));

  await page.eval(`document.querySelector('#cloud-browser-list [data-action="open"]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await page.waitFor(`document.querySelectorAll('#cloud-breadcrumb .crumb').length === 2
    && /Nested Project/.test(document.getElementById('cloud-browser-list').textContent)`, { timeoutMs: 5000 });
  await sleep(150);
  const cloudInside = await page.eval(`(() => {
    const crumb = document.getElementById('cloud-breadcrumb');
    const cur = crumb.querySelector('.crumb.current');
    const up = crumb.querySelector('button.crumb');
    const a = document.activeElement;
    return {
      focusedClass: a ? a.className : '', focusedText: a ? a.textContent.trim() : '',
      focusedInDialog: !!a && document.getElementById('project-modal-dialog').contains(a),
      curText: cur && cur.textContent.trim(), upLabel: up && up.getAttribute('aria-label'),
      label: document.getElementById('cloud-browser-list').getAttribute('aria-label'),
      rowText: document.getElementById('cloud-browser-list').textContent.replace(/\\s+/g, ' ').trim(),
      status: document.getElementById('proj-modal-status').textContent,
    };
  })()`);
  check('async cloud folder navigation restores focus to the new current breadcrumb',
    cloudInside.focusedInDialog && /crumb current/.test(cloudInside.focusedClass)
    && cloudInside.curText === 'Cloud Folder' && cloudInside.focusedText === 'Cloud Folder', JSON.stringify(cloudInside));
  check('the cloud subfolder lists its folder and project with a named ancestor breadcrumb',
    cloudInside.label === 'Cloud projects in Cloud Folder' && /Nested/.test(cloudInside.rowText)
    && /Nested Project/.test(cloudInside.rowText) && cloudInside.upLabel === 'Go to folder 📁 Root',
    JSON.stringify(cloudInside));
  check('cloud folder navigation announces the folder and count',
    /Cloud folder Cloud Folder: 2 items\./.test(cloudInside.status), JSON.stringify(cloudInside));

  runDelayTest: {
    await page.eval(`fetch('/__delay?ms=350').then(r => r.text()).then(() => {
      document.getElementById('proj-tab-cloud').focus();
      cloudFoldersCache = null;
      cloudNavigateTo(null);
      return true;
    })`);
    await sleep(80);
    const loadingStatus = await page.eval(`document.getElementById('proj-modal-status').textContent`);
    check('reloading the cloud list announces Loading before data arrives',
      /Loading cloud projects/.test(loadingStatus), loadingStatus);
    await page.waitFor(`/Loading…/.test(document.getElementById('cloud-browser-list').textContent)`, { timeoutMs: 2000 }).catch(() => {});
    const loadingRow = await page.eval(`document.getElementById('cloud-browser-list').textContent.trim()`);
    check('the cloud list shows a visible Loading placeholder while fetching',
      /Loading…/.test(loadingRow), loadingRow);
    await page.waitFor(`/Cloud folder Root: 2 items\./.test(document.getElementById('proj-modal-status').textContent)`, { timeoutMs: 5000 });
    await page.eval(`fetch('/__delay?ms=0').then(r => r.text()).then(() => true)`);
  }

  await page.eval(`fetch('/__cloud-fail?on=1').then(r => r.text()).then(() => {
    document.getElementById('proj-tab-cloud').focus();
    cloudFoldersCache = null;
    cloudNavigateTo(null);
    return true;
  })`);
  await sleep(250);
  await page.waitFor(`document.getElementById('proj-modal-error').textContent.length > 0`, { timeoutMs: 5000 });
  const cloudError = await page.eval(`(() => {
    const list = document.getElementById('cloud-browser-list');
    return {
      alert: document.getElementById('proj-modal-error').textContent,
      listText: list.textContent.trim(), role: list.getAttribute('role'),
      status: document.getElementById('proj-modal-status').textContent,
      focused: document.activeElement.id || document.activeElement.className,
    };
  })()`);
  check('a failed cloud load is announced in the assertive error region and shown in the list',
    /Could not reach cloud storage/.test(cloudError.alert) && /Could not reach cloud storage/.test(cloudError.listText)
    && cloudError.role === null, JSON.stringify(cloudError));
  check('the cloud error clears the stale Loading status and keeps focus on the tab',
    cloudError.status === '' && /proj-tab-cloud/.test(cloudError.focused || ''), JSON.stringify(cloudError));

  await page.eval(`fetch('/__cloud-fail?on=0').then(r => r.text()).then(() => {
    document.getElementById('proj-tab-cloud').focus();
    return true;
  })`);
  await press(page, 'Home', 'Home', 36);
  await sleep(80);
  await press(page, 'End', 'End', 35);
  await sleep(80);
  await page.eval(`cloudFoldersCache = null; cloudNavigateTo(null); true`);
  await page.waitFor(`document.querySelectorAll('#cloud-browser-list [role="listitem"]').length === 2`, { timeoutMs: 5000 });
  await page.waitFor(`document.getElementById('proj-modal-error').textContent === ''`, { timeoutMs: 3000 });
  check('a successful retry clears the error region and restores the rows',
    await page.eval(`document.getElementById('proj-modal-error').textContent === ''
      && document.getElementById('cloud-browser-list').getAttribute('role') === 'list'`));

  // ---- 6. Save As mode: dynamic heading/description, labelled inputs, Escape focus return ----
  await page.eval(`openProjectModal('saveAs', 'local'); true`);
  await sleep(250);
  const saveAs = await page.eval(`(() => {
    const title = document.getElementById('project-modal-title');
    const d = document.getElementById('project-modal-dialog');
    const desc = document.getElementById(d.getAttribute('aria-describedby'));
    const localName = document.getElementById('save-as-name-input-local');
    const cloudName = document.getElementById('save-as-name-input');
    const idInput = document.getElementById('proj-cloud-id-input');
    const localBtn = document.getElementById('btn-local-save-here');
    return {
      title: title.textContent.trim(),
      focused: document.activeElement && document.activeElement.id,
      desc: desc ? desc.textContent.trim() : '',
      localNameLabel: localName.getAttribute('aria-label'), localVisible: localName.getClientRects().length > 0,
      cloudNameLabel: cloudName.getAttribute('aria-label'), idLabel: idInput.getAttribute('aria-label'),
      localBtnText: localBtn.textContent.replace(/\\s+/g, ' ').trim(),
      activePanel: document.querySelector('.proj-tab-panel.active').id,
    };
  })()`);
  check('Save As (This Device) retitles the dialog and moves focus to the heading',
    /Save As — This Device/.test(saveAs.title) && saveAs.focused === 'project-modal-title', JSON.stringify(saveAs));
  check('the Save As description explains saving a copy and the local pane opens',
    /save a copy/i.test(saveAs.desc) && saveAs.activePanel === 'proj-panel-local', JSON.stringify(saveAs));
  check('the project name and cloud ID inputs have accessible labels',
    saveAs.localNameLabel === 'Project name' && saveAs.cloudNameLabel === 'Project name'
    && saveAs.idLabel === 'Project ID to load from cloud', JSON.stringify(saveAs));
  check('the Save As local action is prefilled as a copy action',
    saveAs.localVisible && /Save a copy here/.test(saveAs.localBtnText), JSON.stringify(saveAs));

  await press(page, 'Escape', 'Escape', 27);
  await sleep(150);
  const afterEscape = await page.eval(`({
    open: document.getElementById('project-modal-overlay').classList.contains('active'),
    focused: document.activeElement && document.activeElement.id,
  })`);
  check('Escape closes the dialog and returns focus to the opening control',
    !afterEscape.open && afterEscape.focused === 'btn-file-menu', JSON.stringify(afterEscape));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll project dialog accessibility checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
