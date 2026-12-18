// Browser walkthrough of the Share dialog and the Export interactive HTML picker:
// dialog naming/descriptions, heading focus, tab trap, Escape/focus return, control names,
// live status/error announcements and the post-generate link handoff.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/export-share-a11y.e2e.mjs
//   PORT=8881 CDP_PORT=9471 node tests/e2e/export-share-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8881);
const CDP_PORT = Number(process.env.CDP_PORT || 9471);
const TIL = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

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
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(PORT, '127.0.0.1', () => ok(s));
});

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

async function press(page, key, code, keyCode, { shift = false } = {}) {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: shift ? 8 : 0 };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(140);
}

const AX_HELPERS = `window.__axName = function(el) {
  if (!el) return '';
  const lb = el.getAttribute('aria-labelledby');
  if (lb) {
    return lb.split(/\\s+/).map(id => { const n = document.getElementById(id); return n ? n.textContent.trim() : ''; })
      .filter(Boolean).join(' ').trim();
  }
  const al = el.getAttribute('aria-label');
  if (al) return al.trim();
  if (el.labels && el.labels.length) return Array.from(el.labels).map(l => l.textContent.replace(/\\s+/g, ' ').trim()).join(' ').trim();
  return (el.textContent || '').replace(/\\s+/g, ' ').trim() || (el.getAttribute('title') || '').trim();
};
window.__desc = function() {
  const a = document.activeElement;
  return a ? { id: a.id || '', cls: typeof a.className === 'string' ? a.className : '', name: window.__axName(a),
    tag: a.tagName, text: (a.textContent || '').trim().slice(0, 60) } : null;
};`;

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(AX_HELPERS);

  // Import one example graph with its default limit lines.
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [TIL]);
  await page.waitFor(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box) return false;
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return box.querySelectorAll('.iws-graph-chip').length > 0;
  })()`, { timeoutMs: 60000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-graph-chip').click()`);
  await page.waitFor(`document.getElementById('iws-graph-preview-overlay').classList.contains('active')`, { timeoutMs: 30000 });
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await page.waitFor(`!document.getElementById('iws-graph-preview-overlay').classList.contains('active')`, { timeoutMs: 15000 });
  await page.click('#iws-commit');
  await page.waitFor(`window.__labProject && window.__labProject.currentGraph.traces.length > 0`, { timeoutMs: 30000 });
  await sleep(500);

  // ---- Share dialog ----------------------------------------------------------
  await page.eval(`document.getElementById('btn-share').focus(); document.getElementById('btn-share').click()`);
  await page.waitFor(`document.getElementById('share-modal-overlay').classList.contains('active')`, { timeoutMs: 5000 });
  await sleep(250);

  const shareView = await page.eval(`(() => {
    const ov = document.getElementById('share-modal-overlay');
    const d = ov.querySelector('[role="dialog"]');
    const titleId = d.getAttribute('aria-labelledby');
    const descId = d.getAttribute('aria-describedby');
    const labels = Array.from(ov.querySelectorAll('label')).filter(l => !l.htmlFor && !l.querySelector('input,select,textarea'));
    const buttons = Array.from(ov.querySelectorAll('button'));
    return {
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'),
      name: window.__axName(d), titleId, descText: (document.getElementById(descId) || {}).textContent || '',
      active: window.__desc(),
      orphanLabels: labels.map(l => l.textContent.trim().slice(0, 40)),
      myLinksRole: document.getElementById('share-my-links').getAttribute('role'),
      myLinksName: window.__axName(document.getElementById('share-my-links')),
      outputLabel: document.getElementById('share-link-output').getAttribute('aria-label'),
      errorRole: document.getElementById('share-error').getAttribute('role'),
      errorLive: document.getElementById('share-error').getAttribute('aria-live'),
      statusRole: document.getElementById('share-status').getAttribute('role'),
      statusLive: document.getElementById('share-status').getAttribute('aria-live'),
      resultRole: document.getElementById('share-result').getAttribute('role'),
      buttons: buttons.map(b => ({ id: b.id, name: window.__axName(b) })),
    };
  })()`);
  check('share dialog is a named modal labelled by its title', shareView.role === 'dialog' && shareView.modal === 'true'
    && /Share Read-Only View/.test(shareView.name), JSON.stringify({ role: shareView.role, name: shareView.name }));
  check('share dialog is described by its intro', /secret link that opens this exact view/i.test(shareView.descText));
  check('share dialog opens with focus on its heading', shareView.active.id === 'share-modal-title' && shareView.active.tag === 'H2', JSON.stringify(shareView.active));
  check('share dialog has no unassociated labels', shareView.orphanLabels.length === 0, JSON.stringify(shareView.orphanLabels));
  check('recent-links group is labelled', shareView.myLinksRole === 'group' && /My recent links/.test(shareView.myLinksName), shareView.myLinksName);
  check('shareable link input has a name', shareView.outputLabel === 'Shareable link', shareView.outputLabel);
  check('share error is a live alert', shareView.errorRole === 'alert' && shareView.errorLive === 'assertive');
  check('share status is a polite status region', shareView.statusRole === 'status' && shareView.statusLive === 'polite');
  check('share result is grouped under its title', shareView.resultRole === 'group');
  check('share copy button names its target', shareView.buttons.some(b => b.id === 'btn-share-copy' && b.name === 'Copy shareable link'));

  // Tab from the heading lands on the first field; the trap wraps both ways.
  await press(page, 'Tab', 'Tab', 9);
  let active = await page.eval('window.__desc()');
  check('Tab from the heading enters the first field', active.id === 'share-expiry', JSON.stringify(active));
  await page.eval(`document.getElementById('btn-share-close').focus()`);
  await press(page, 'Tab', 'Tab', 9);
  active = await page.eval('window.__desc()');
  check('Tab wraps from the last control to the first', active.id === 'share-expiry', JSON.stringify(active));
  await press(page, 'Tab', 'Tab', 9, { shift: true });
  active = await page.eval('window.__desc()');
  check('Shift+Tab wraps from the first control to the last', active.id === 'btn-share-close', JSON.stringify(active));

  // Stub the share backend so the dialog runs its whole success path offline.
  await page.eval(`(() => {
    window.__shareOpts = null;
    window.LabViewer.createShareLink = async (opts) => {
      window.__shareOpts = opts;
      return { token: 'tok-shr', url: 'https://lab.test/v/tok-shr#k=secret', expiresAt: Date.UTC(2026, 11, 25, 12, 0, 0), hasPassword: !!opts.password };
    };
    window.LabViewer.revokeShareLink = async () => {};
  })()`);
  await page.eval(`(() => {
    const exp = document.getElementById('share-expiry'); exp.value = '90';
    document.getElementById('share-password').value = 'pw-secret';
    document.getElementById('share-password').dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.eval(`document.getElementById('btn-share-generate').focus(); document.getElementById('btn-share-generate').click()`);
  await page.waitFor(`document.getElementById('share-result').classList.contains('active')`, { timeoutMs: 5000 });
  await page.waitFor(`/Share link created/.test(document.getElementById('share-status').textContent)`, { timeoutMs: 3000 });
  const shareResult = await page.eval(`(() => {
    const o = document.getElementById('share-link-output');
    return { opts: window.__shareOpts, value: o.value, selected: o.selectionStart === 0 && o.selectionEnd === o.value.length,
      active: window.__desc(), status: document.getElementById('share-status').textContent,
      expiry: document.getElementById('share-link-expiry').textContent,
      linksEmpty: document.getElementById('share-my-links').textContent.trim(),
      itemButtons: Array.from(document.querySelectorAll('#share-my-links button')).map(b => ({ text: b.textContent.trim(), name: window.__axName(b) })) };
  })()`);
  check('generation passes expiry and password through', shareResult.opts && shareResult.opts.expiryDays === 90 && shareResult.opts.password === 'pw-secret', JSON.stringify(shareResult.opts));
  check('generated link is focused and selected', shareResult.active.id === 'share-link-output' && shareResult.selected === true, JSON.stringify(shareResult.active));
  check('success status names the expiry and password state', /Share link created\. Expires/.test(shareResult.status) && /password-protected/.test(shareResult.status), shareResult.status);
  check('recent link copy/revoke buttons are named with the URL', shareResult.itemButtons.length === 2
    && shareResult.itemButtons.every(b => /tok-shr/.test(b.name)) && shareResult.itemButtons.every(b => b.name !== b.text), JSON.stringify(shareResult.itemButtons));

  // Copy feedback is announced through the status region.
  await page.eval(`document.getElementById('btn-share-copy').click()`);
  await page.waitFor(`/copied to clipboard/.test(document.getElementById('share-status').textContent)`, { timeoutMs: 3000 });
  let statusText = await page.eval(`document.getElementById('share-status').textContent`);
  check('copy announces that the link was copied', /Share link copied to clipboard\./.test(statusText), statusText);

  // Revoke removes the row and announces it.
  await page.eval(`document.querySelector('#share-my-links [data-act="revoke"]').click()`);
  await page.waitFor(`/No links created yet/.test(document.getElementById('share-my-links').textContent)`, { timeoutMs: 5000 });
  await page.waitFor(`/Share link revoked/.test(document.getElementById('share-status').textContent)`, { timeoutMs: 3000 });
  statusText = await page.eval(`document.getElementById('share-status').textContent`);
  check('revoke announces the removal and leaves the empty state', /Share link revoked\./.test(statusText), statusText);

  // Error path: live alert and focus back on the retry button once it re-enables.
  await page.eval(`window.LabViewer.createShareLink = async () => { throw new Error('Network down'); }`);
  await page.eval(`document.getElementById('btn-share-generate').focus(); document.getElementById('btn-share-generate').click()`);
  await page.waitFor(`document.getElementById('share-error').classList.contains('active')`, { timeoutMs: 5000 });
  await sleep(200);
  const shareError = await page.eval(`(() => ({
    text: document.getElementById('share-error').textContent,
    role: document.getElementById('share-error').getAttribute('role'),
    active: window.__desc(),
    disabled: document.getElementById('btn-share-generate').disabled,
    label: document.getElementById('btn-share-generate').textContent,
  }))()`);
  check('failed generation shows an alert and returns focus to the retry button', shareError.role === 'alert' && shareError.text === 'Network down'
    && shareError.active.id === 'btn-share-generate' && shareError.disabled === false && /Generate Link/.test(shareError.label), JSON.stringify(shareError));

  // Escape closes the share dialog and hands focus back to the Share button.
  await press(page, 'Escape', 'Escape', 27);
  await page.waitFor(`!document.getElementById('share-modal-overlay').classList.contains('active')`, { timeoutMs: 3000 });
  await sleep(200);
  active = await page.eval('window.__desc()');
  check('Escape closes the share dialog and restores the opener', active.id === 'btn-share', JSON.stringify(active));

  // Close button returns focus too.
  await page.eval(`document.getElementById('btn-share').click()`);
  await page.waitFor(`document.getElementById('share-modal-overlay').classList.contains('active')`, { timeoutMs: 3000 });
  await sleep(150);
  await page.eval(`document.getElementById('btn-share-close').click()`);
  await page.waitFor(`!document.getElementById('share-modal-overlay').classList.contains('active')`, { timeoutMs: 3000 });
  await sleep(200);
  active = await page.eval('window.__desc()');
  check('Close button also restores focus to the opener', active.id === 'btn-share', JSON.stringify(active));

  // ---- Export interactive HTML picker ---------------------------------------
  // Duplicate the view so each limit line appears on two views: this exercises the grouped
  // expand/collapse controls and per-view checkboxes.
  await page.eval(`document.querySelector('.graph-tab-add[title="Duplicate current view"]').click()`);
  await page.waitFor(`Object.keys(window.__labProject.project.graphs).length === 2`, { timeoutMs: 10000 });
  await sleep(500);

  await page.eval(`document.getElementById('btn-file-menu').focus(); document.getElementById('btn-file-menu').click()`);
  await page.waitFor(`document.getElementById('file-menu-dropdown').classList.contains('active')`, { timeoutMs: 3000 });
  await page.eval(`document.getElementById('btn-project-export-html').focus(); document.getElementById('btn-project-export-html').click()`);
  await page.waitFor(`document.getElementById('export-modal-overlay').classList.contains('active')`, { timeoutMs: 10000 });
  await sleep(300);

  const expView = await page.eval(`(() => {
    const ov = document.getElementById('export-modal-overlay');
    const d = document.getElementById('export-modal-dialog');
    const titleId = d.getAttribute('aria-labelledby');
    const descId = d.getAttribute('aria-describedby');
    const bulk = Array.from(ov.querySelectorAll('[data-export-limits]')).map(b => ({ mode: b.dataset.exportLimits, name: window.__axName(b), title: b.title }));
    const g = ov.querySelector('.export-limit-group');
    const expand = g && g.querySelector('.export-limit-expand');
    const gcb = g && g.querySelector('.export-limit-main input');
    const details = expand ? document.getElementById(expand.getAttribute('aria-controls')) : null;
    return {
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), name: window.__axName(d),
      desc: (document.getElementById(descId) || {}).textContent || '',
      active: window.__desc(),
      listRole: document.getElementById('export-limit-list').getAttribute('role'),
      listName: window.__axName(document.getElementById('export-limit-list')),
      toolbarRole: ov.querySelector('.export-limit-toolbar').getAttribute('role'),
      toolbarName: window.__axName(ov.querySelector('.export-limit-toolbar')),
      searchControls: document.getElementById('export-limit-search').getAttribute('aria-controls'),
      countRole: document.getElementById('export-limit-count').getAttribute('role'),
      countLive: document.getElementById('export-limit-count').getAttribute('aria-live'),
      countText: document.getElementById('export-limit-count').textContent,
      warningRole: document.getElementById('export-limit-warning').getAttribute('role'),
      emptyRole: document.getElementById('export-limit-empty').getAttribute('role'),
      filterStatusRole: document.getElementById('export-limit-status').getAttribute('role'),
      filterStatusLive: document.getElementById('export-limit-status').getAttribute('aria-live'),
      bulk,
      gcbName: gcb ? window.__axName(gcb) : '',
      expandName: expand ? window.__axName(expand) : '',
      expandExpanded: expand ? expand.getAttribute('aria-expanded') : null,
      expandControls: expand ? expand.getAttribute('aria-controls') : null,
      detailsId: details ? details.id : null,
      detailsRole: details ? details.getAttribute('role') : null,
      detailsName: details ? window.__axName(details) : '',
      detailsHidden: details ? details.hidden : null,
      instanceNames: Array.from(ov.querySelectorAll('.export-limit-instance input')).map(i => window.__axName(i)),
      groups: ov.querySelectorAll('.export-limit-group').length,
    };
  })()`);
  check('export picker is a named modal labelled by its title', expView.role === 'dialog' && expView.modal === 'true'
    && /Export interactive HTML/.test(expView.name), JSON.stringify({ role: expView.role, name: expView.name }));
  check('export picker is described by its lede', /Choose the limit lines this file carries/.test(expView.desc));
  check('export picker opens on its heading, not the Export button', expView.active.id === 'export-modal-title' && expView.active.tag === 'H2' && expView.active.id !== 'btn-export-confirm', JSON.stringify(expView.active));
  check('export list is a named group', expView.listRole === 'group' && /Limit lines to include/.test(expView.listName), expView.listName);
  check('export toolbar is a named group', expView.toolbarRole === 'group' && /Filter and bulk selection/.test(expView.toolbarName), expView.toolbarName);
  check('search field controls the limit list', expView.searchControls === 'export-limit-list');
  check('selection count and filter status are polite live regions', expView.countRole === 'status' && expView.countLive === 'polite'
    && expView.filterStatusRole === 'status' && expView.filterStatusLive === 'polite');
  check('warning and empty messages are status regions', expView.warningRole === 'status' && expView.emptyRole === 'status');
  check('bulk buttons have unambiguous names', expView.bulk.length === 3
    && expView.bulk.every(b => /^Select (all|only|no)/.test(b.name)) && new Set(expView.bulk.map(b => b.name)).size === 3, JSON.stringify(expView.bulk));
  check('group checkbox names the line and its view coverage', /^Include .+ on all 2 views$/.test(expView.gcbName), expView.gcbName);
  check('expand button controls its per-view group', /^Choose views for /.test(expView.expandName) && expView.expandExpanded === 'false'
    && expView.expandControls && expView.expandControls === expView.detailsId && expView.detailsRole === 'group' && /Views carrying/.test(expView.detailsName), JSON.stringify({ name: expView.expandName, controls: expView.expandControls, id: expView.detailsId, detailsName: expView.detailsName }));
  check('per-view checkboxes name both line and view', expView.instanceNames.length >= 2
    && expView.instanceNames.every(n => /^Include /.test(n)), JSON.stringify(expView.instanceNames.slice(0, 4)));

  // Expand one group and verify the state/visibility change.
  await page.eval(`(() => {
    const b = document.querySelector('#export-limit-list .export-limit-expand');
    b.focus(); b.click();
  })()`);
  await sleep(150);
  const expanded = await page.eval(`(() => {
    const b = document.querySelector('#export-limit-list .export-limit-expand');
    const d = document.getElementById(b.getAttribute('aria-controls'));
    return { expanded: b.getAttribute('aria-expanded'), hidden: d ? d.hidden : null, active: window.__desc() };
  })()`);
  check('expanding reveals the view list with aria-expanded=true', expanded.expanded === 'true' && expanded.hidden === false, JSON.stringify(expanded));

  // Tab trap wraps at both ends.
  await page.eval(`document.getElementById('btn-export-confirm').focus()`);
  await press(page, 'Tab', 'Tab', 9);
  active = await page.eval('window.__desc()');
  check('export Tab wraps from Export to the search field', active.id === 'export-limit-search', JSON.stringify(active));
  await press(page, 'Tab', 'Tab', 9, { shift: true });
  active = await page.eval('window.__desc()');
  check('export Shift+Tab wraps back to Export', active.id === 'btn-export-confirm', JSON.stringify(active));

  // Bulk None -> warning, count, live text and confirm button label.
  await page.eval(`document.querySelector('[data-export-limits="none"]').click()`);
  await sleep(150);
  const noneState = await page.eval(`(() => ({
    count: document.getElementById('export-limit-count').textContent,
    warningHidden: document.getElementById('export-limit-warning').hidden,
    warning: document.getElementById('export-limit-warning').textContent,
    confirm: document.getElementById('btn-export-confirm').textContent,
    aria: window.__axName(document.querySelector('[data-export-limits="none"]')),
  }))()`);
  check('None clears the selection and announces the consequence', /0 of 12 view lines/.test(noneState.count) && noneState.warningHidden === false
    && /No limit lines are selected/.test(noneState.warning) && noneState.confirm === 'Export without limits', JSON.stringify(noneState));

  // Filter no-match -> live filter status and empty state; filter action names say "matching".
  await page.fill('#export-limit-search', 'zzz-nothing');
  await sleep(200);
  const filtered = await page.eval(`(() => ({
    status: document.getElementById('export-limit-status').textContent,
    emptyHidden: document.getElementById('export-limit-empty').hidden,
    empty: document.getElementById('export-limit-empty').textContent,
    names: Array.from(document.querySelectorAll('[data-export-limits]')).map(b => window.__axName(b)),
  }))()`);
  check('no-match filter is announced in a live region', /No limit lines match “zzz-nothing”\./.test(filtered.status) && filtered.emptyHidden === false && /No limit lines match/.test(filtered.empty), JSON.stringify(filtered));
  check('filtered bulk actions say they act on matching lines', filtered.names.every(n => /matching/.test(n)), JSON.stringify(filtered.names));
  await page.fill('#export-limit-search', '');
  await sleep(150);
  await page.eval(`document.querySelector('[data-export-limits="all"]').click()`);
  await sleep(150);

  // Escape cancels the picker and returns focus to the visible menu button.
  await press(page, 'Escape', 'Escape', 27);
  await page.waitFor(`!document.getElementById('export-modal-overlay').classList.contains('active')`, { timeoutMs: 3000 });
  await sleep(250);
  active = await page.eval('window.__desc()');
  check('Escape closes the export picker and restores the menu button', active.id === 'btn-file-menu', JSON.stringify(active));

  // Reopen through a simulated keyboard path, then Cancel returns focus too.
  await page.eval(`document.getElementById('btn-file-menu').focus(); document.getElementById('btn-file-menu').click()`);
  await page.waitFor(`document.getElementById('file-menu-dropdown').classList.contains('active')`, { timeoutMs: 3000 });
  await page.eval(`document.getElementById('btn-project-export-html').click()`);
  await page.waitFor(`document.getElementById('export-modal-overlay').classList.contains('active')`, { timeoutMs: 10000 });
  await sleep(200);
  await page.eval(`document.getElementById('btn-export-cancel').click()`);
  await page.waitFor(`!document.getElementById('export-modal-overlay').classList.contains('active')`, { timeoutMs: 3000 });
  await sleep(250);
  active = await page.eval('window.__desc()');
  check('Cancel closes the export picker and restores the menu button', active.id === 'btn-file-menu', JSON.stringify(active));

  // No page errors along the way.
  const errors = (page.errors || []).slice();
  check('no uncaught page errors from the dialogs', errors.length === 0, JSON.stringify(errors));
} finally {
  await browser?.close?.().catch(() => {});
  server.close();
}
console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
