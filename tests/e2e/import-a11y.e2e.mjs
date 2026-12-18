// Browser walkthrough of the Import Workspace and TIL import modal accessibility:
// dialog labelling and focus, file-card and tab semantics, keyboard tab switching,
// named object checkboxes and picker controls, focus kept across the workspace's
// re-renders, labelled staged-import controls, TIL combo/select-all/none commit
// controls and live selection status.
//
//   node tests/e2e/import-a11y.e2e.mjs
//   PORT=8874 CDP_PORT=9454 node tests/e2e/import-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8874);
const CDP_PORT = Number(process.env.CDP_PORT || 9454);
const TIL_A = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const TIL_B = join(repo, 'data/examples/03 - Sample A, Horizontal, 30-1000 MHz.TIL');
const TIL_NAME_A = '01 - Sample A, Vertical, 30-1000 MHz.TIL';
const TIL_NAME_B = '03 - Sample A, Horizontal, 30-1000 MHz.TIL';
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
  await sleep(120);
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
  return a ? { id: a.id || '', cls: typeof a.className === 'string' ? a.className : '', key: (a.dataset || {}).focusKey || '', name: window.__axName(a), tag: a.tagName } : null;
};`;

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(AX_HELPERS);

  // Open the workspace from its real button, so focus return has a real opener.
  await page.eval(`document.getElementById('btn-import-traces').focus()`);
  await page.click('#btn-import-traces');
  await sleep(350);

  const dlg = await page.eval(`(() => { const d = document.getElementById('import-ws-dialog'); return {
    role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'),
    labelledby: d.getAttribute('aria-labelledby'), describedby: d.getAttribute('aria-describedby'),
    name: window.__axName(d), activeId: document.activeElement && document.activeElement.id
  }; })()`);
  check('Import Workspace is a labelled modal dialog and focuses its heading',
    dlg.role === 'dialog' && dlg.modal === 'true' && dlg.labelledby === 'import-ws-title'
      && dlg.describedby === 'iws-subtitle' && /Import Workspace/.test(dlg.name),
    JSON.stringify(dlg));
  check('the dialog heading takes focus on open', dlg.activeId === 'import-ws-title', JSON.stringify(dlg));

  await setFileInput(page, '#import-ws-input', [TIL_A, TIL_B]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 2`, { timeoutMs: 60000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 2`, { timeoutMs: 60000 });

  const cards = await page.eval(`Array.from(document.querySelectorAll('#iws-file-list .iws-file')).map(box => {
    const toggle = box.querySelector('.iws-file-toggle');
    const del = box.querySelector('.iws-icon-btn');
    const name = box.querySelector('.iws-file-name').textContent;
    return { name, toggleName: window.__axName(toggle), toggleExpanded: toggle.getAttribute('aria-expanded'),
      delName: window.__axName(del), headExpanded: box.querySelector('.iws-file-head').getAttribute('aria-expanded') };
  })`);
  check('each file card names its expand control and its remove control',
    cards.length === 2 && cards.every(c =>
      c.toggleName === 'Expand file ' + c.name && c.toggleExpanded === 'false'
      && c.delName.startsWith('Remove file ' + c.name)),
    JSON.stringify(cards.slice(0, 1)));

  // ---- Open the first card with its toggle and keep focus there ----
  await page.eval(`(() => { const t = document.querySelector('.iws-file-toggle'); t.focus(); t.click(); })()`);
  await sleep(300);
  let st = await page.eval(`(() => { const b = document.querySelector('.iws-file-list .iws-file') || document.querySelector('#iws-file-list .iws-file'); const toggle = b.querySelector('.iws-file-toggle'); const box = b; return {
    active: window.__desc(), toggleName: window.__axName(toggle), toggleExpanded: toggle.getAttribute('aria-expanded'),
    expanded: box.classList.contains('iws-file-expanded')
  }; })()`);
  check('opening a card keeps focus on its toggle and updates its name/state',
    st.expanded && st.toggleExpanded === 'true' && /^Collapse file /.test(st.toggleName)
      && st.active.key.startsWith('file-toggle:'),
    JSON.stringify(st));

  // ---- Tabs: labelled tablist/tabpanel and arrow-key switching ----
  st = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    const list = box.querySelector('[role="tablist"]');
    const tabs = Array.from(box.querySelectorAll('[role="tab"]'));
    const active = tabs.find(t => t.getAttribute('aria-selected') === 'true');
    const panel = box.querySelector('[role="tabpanel"]');
    return { listName: window.__axName(list), tabs: tabs.map(t => ({ tab: t.dataset.tab, selected: t.getAttribute('aria-selected'),
      controls: t.getAttribute('aria-controls'), tabIndex: t.tabIndex })), panelId: panel && panel.id, panelLabel: panel && panel.getAttribute('aria-labelledby'),
      activeId: active && active.id, panelTab: panel && panel.dataset.tab };
  })()`);
  check('file tabs are a named tablist with a linked tabpanel and roving tabindex',
    /01 - Sample A/.test(st.listName) && st.tabs.length === 2
      && st.tabs.every(t => t.controls === st.panelId)
      && st.panelLabel === st.activeId
      && st.tabs.find(t => t.selected === 'true').tabIndex === 0
      && st.tabs.find(t => t.selected !== 'true').tabIndex === -1,
    JSON.stringify(st));

  await page.eval(`document.querySelector('#iws-file-list .iws-file-expanded .iws-file-tab[data-tab="auto"]').focus()`);
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  await sleep(250);
  st = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    const panel = box.querySelector('[role="tabpanel"]');
    const active = box.querySelector('.iws-file-tab-active');
    return { activeTab: active && active.dataset.tab, panelTab: panel && panel.dataset.tab,
      activeId: active && active.id, panelLabel: panel && panel.getAttribute('aria-labelledby'),
      active: window.__desc() };
  })()`);
  check('ArrowRight switches to Manual import, updates the tabpanel label and keeps focus on the tab',
    st.activeTab === 'manual' && st.panelTab === 'manual' && st.panelLabel === st.activeId
      && st.active.key.endsWith(':manual'),
    JSON.stringify(st));

  // ---- Picker labels, checkboxes, select all/clear and focus preservation ----
  st = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    const filter = box.querySelector('#iws-trace-filter');
    const chip = Array.from(box.querySelectorAll('#iws-type-filter .iws-type-chip')).find(c => c.textContent.startsWith('Traces'));
    const cb = box.querySelector('.iws-trace-row input[type="checkbox"]:not(:disabled)');
    const disabled = box.querySelector('.iws-trace-row input[type="checkbox"]:disabled');
    const eye = box.querySelector('.iws-trace-row .iws-eye');
    const pickAll = box.querySelector('#iws-pick-all');
    const pickNone = box.querySelector('#iws-pick-none');
    return { filterName: window.__axName(filter), chipPressed: chip && chip.getAttribute('aria-pressed'),
      cbName: window.__axName(cb), disabledName: window.__axName(disabled), eyeName: window.__axName(eye),
      pickAllName: window.__axName(pickAll), pickNoneName: window.__axName(pickNone) };
  })()`);
  check('object filter and type chips carry names and pressed state',
    /Filter objects in 01 - Sample A/.test(st.filterName) && st.chipPressed === 'false', JSON.stringify(st));
  check('object checkboxes, preview buttons, Select all and Clear selection are named',
    st.cbName.startsWith('Select ') && /not importable/.test(st.disabledName)
      && st.eyeName.startsWith('Preview ') && /^Select all importable objects shown in /.test(st.pickAllName)
      && /^Clear the selected objects in /.test(st.pickNoneName),
    JSON.stringify(st));

  // Toggle one trace via its checkbox: focus must come back to the rebuilt checkbox.
  st = await page.eval(`(() => { const cb = document.querySelector('#iws-file-list .iws-file-expanded .iws-trace-row input[type="checkbox"]:not(:disabled)');
    cb.focus(); cb.click(); return true; })()`);
  await sleep(250);
  const afterCb = await page.eval(`(() => ({ active: window.__desc(), checked: document.querySelector('#iws-file-list .iws-file-expanded .iws-trace-row input[type="checkbox"]:not(:disabled)').checked,
    pick: document.getElementById('iws-pick-count').textContent, pickLive: document.getElementById('iws-pick-count').getAttribute('aria-live') }))()`);
  check('ticking a trace checkbox keeps focus on it and announces the selection count',
    afterCb.active.key.startsWith('obj:') && afterCb.checked && afterCb.pick === '1 selected' && afterCb.pickLive === 'polite',
    JSON.stringify(afterCb));

  // Filter by type to traces, then Select all / Clear selection preserve focus on those buttons.
  await page.eval(`(() => { const chip = Array.from(document.querySelectorAll('#iws-type-filter .iws-type-chip')).find(c => c.textContent.startsWith('Traces')); chip.focus(); chip.click(); })()`);
  await sleep(200);
  st = await page.eval(`(() => ({ pressed: Array.from(document.querySelectorAll('#iws-type-filter .iws-type-chip')).find(c => c.textContent.startsWith('Traces')).getAttribute('aria-pressed'),
    active: window.__desc() }))()`);
  check('type filter chips report aria-pressed and keep focus when they repaint the list',
    st.pressed === 'true' && st.active.cls.includes('iws-type-chip'), JSON.stringify(st));

  await page.eval(`(() => { document.getElementById('iws-pick-all').focus(); document.getElementById('iws-pick-all').click(); })()`);
  await sleep(200);
  st = await page.eval(`(() => ({ active: window.__desc(), pick: document.getElementById('iws-pick-count').textContent,
    count: document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-trace-row input[type="checkbox"]:not(:disabled)').length }))()`);
  check('Select all keeps focus on its button and selects the shown traces',
    st.active.id === 'iws-pick-all' && st.pick === st.count + ' selected', JSON.stringify(st));

  await page.eval(`(() => { document.getElementById('iws-pick-none').focus(); document.getElementById('iws-pick-none').click(); })()`);
  await sleep(200);
  st = await page.eval(`(() => ({ active: window.__desc(), pick: document.getElementById('iws-pick-count').textContent }))()`);
  check('Clear selection keeps focus on its button', st.active.id === 'iws-pick-none' && /^all 8 traces/.test(st.pick), JSON.stringify(st));

  // ---- Stage a combined import; check rule controls, selection and announcements ----
  await page.eval(`document.getElementById('iws-pick-all').click()`);
  await sleep(200);
  await page.eval(`document.getElementById('iws-add-merge').click()`);
  await sleep(300);
  st = await page.eval(`(() => {
    const rule = document.querySelector('#iws-rule-list .iws-rule');
    const del = rule.querySelector('.iws-icon-btn');
    const name = rule.querySelector('.iws-rule-name-input');
    const dest = rule.querySelector('.iws-dest-select');
    const selectBtn = Array.from(rule.querySelectorAll('button')).find(b => b.dataset.focusKey && b.dataset.focusKey.startsWith('rule-select:'));
    const up = Array.from(rule.querySelectorAll('button')).find(b => b.dataset.focusKey && b.dataset.focusKey.startsWith('rule-up:'));
    const down = Array.from(rule.querySelectorAll('button')).find(b => b.dataset.focusKey && b.dataset.focusKey.startsWith('rule-down:'));
    return { role: rule.getAttribute('role'), label: rule.getAttribute('aria-label'), delName: window.__axName(del),
      nameName: window.__axName(name), destName: window.__axName(dest), selectName: selectBtn && window.__axName(selectBtn),
      selectPressed: selectBtn && selectBtn.getAttribute('aria-pressed'), upName: up && window.__axName(up), downName: down && window.__axName(down),
      status: document.getElementById('iws-status').textContent, stage: document.getElementById('iws-stage-count').textContent };
  })()`);
  check('a merge rule is a named group with named remove/name/landing controls',
    st.role === 'group' && /^Staged import: combined trace/.test(st.label)
      && st.delName.startsWith('Remove staged import combined trace')
      && /^Combined trace name for import from/.test(st.nameName)
      && /^Landing view for combined trace/.test(st.destName)
      && st.upName && st.downName,
    JSON.stringify(st));
  check('staging announces the rule in the status region and stage count',
    /^Staged combined trace/.test(st.status) && /^1 staged$/.test(st.stage), JSON.stringify({ status: st.status, stage: st.stage }));

  // Selecting the merge rule via its new button restores focus and updates aria-pressed.
  await page.eval(`(() => { const b = Array.from(document.querySelectorAll('#iws-rule-list .iws-rule button')).find(x => x.dataset.focusKey && x.dataset.focusKey.startsWith('rule-select:') ); b.focus(); b.click(); })()`);
  await sleep(250);
  st = await page.eval(`(() => { const b = Array.from(document.querySelectorAll('#iws-rule-list .iws-rule button')).find(x => x.dataset.focusKey && x.dataset.focusKey.startsWith('rule-select:') ); return { active: window.__desc(), pressed: b && b.getAttribute('aria-pressed') }; })()`);
  check('the merge rule has a keyboard Select control with aria-pressed that keeps focus',
    st.pressed === 'false' && st.active.key.startsWith('rule-select:'), JSON.stringify(st));

  // Stage a second (individual) import so rule deletion has a next rule to hand focus to.
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(250);
  const ruleCount = await page.eval(`document.querySelectorAll('#iws-rule-list .iws-rule').length`);
  const firstDeleteKey = await page.eval(`(() => { const r = document.querySelector('#iws-rule-list .iws-rule'); const b = r.querySelector('.iws-icon-btn'); b.focus(); return b.dataset.focusKey; })()`);
  await page.eval(`document.activeElement.click()`);
  await sleep(250);
  st = await page.eval(`(() => ({ active: window.__desc(), count: document.querySelectorAll('#iws-rule-list .iws-rule').length,
    status: document.getElementById('iws-status').textContent }))()`);
  check('deleting a staged import hands focus to the next remaining rule and announces removal',
    ruleCount === 2 && st.count === 1 && st.active.key.startsWith('rule-remove:')
      && /^Removed staged import/.test(st.status),
    JSON.stringify({ ruleCount, ...st }));

  // ---- Removing a file hands focus to the next queued file ----
  await page.eval(`(() => { const b = document.querySelector('#iws-file-list .iws-file .iws-icon-btn'); b.focus(); b.click(); })()`);
  await sleep(300);
  st = await page.eval(`(() => ({ active: window.__desc(), files: document.querySelectorAll('#iws-file-list .iws-file').length,
    left: document.querySelector('#iws-file-list .iws-file-name').textContent,
    status: document.getElementById('iws-status').textContent }))()`);
  check('removing a file hands focus to the next file toggle and announces the removal',
    st.files === 1 && st.active.key.startsWith('file-toggle:') && st.status.startsWith('Removed file 01 - Sample A'),
    JSON.stringify(st));

  // Escape closes the workspace and returns focus to the button that opened it.
  await press(page, 'Escape', 'Escape', 27);
  await sleep(250);
  st = await page.eval(`({ activeId: document.activeElement && document.activeElement.id })`);
  check('Escape closes Import Workspace and returns focus to its opener',
    st.activeId === 'btn-import-traces', JSON.stringify(st));

  // ---- TIL import modal ----
  await page.eval(`(async () => {
    const res = await fetch('/data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
    const buf = new Uint8Array(await res.arrayBuffer());
    window.__tilParsed = LDV.parseTILBinary(buf);
    const btn = document.createElement('button');
    btn.id = 'til-test-trigger';
    btn.textContent = 'Open TIL modal';
    btn.addEventListener('click', () => {
      const q = window.__tilParsed;
      showTILImportPanel('sample-test.TIL', q.objects, q.pngUrl, q.metaCandidates);
    });
    document.body.appendChild(btn);
    return true;
  })()`);
  await page.eval(`document.getElementById('til-test-trigger').focus()`);
  await page.click('#til-test-trigger');
  await sleep(450);

  const til = await page.eval(`(() => {
    const d = document.getElementById('til-modal-dialog');
    const metaCb = d.querySelector('.til-meta-cb');
    const metaVal = d.querySelector('.til-meta-value');
    const filter = document.getElementById('til-name-filter-input');
    const cb = d.querySelector('.til-object-row .til-cb');
    const name = d.querySelector('.til-object-row .til-name-input');
    const eye = d.querySelector('.til-object-row .til-icon-btn');
    const combo = document.getElementById('til-combine-name');
    return { role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), label: d.getAttribute('aria-labelledby'),
      desc: d.getAttribute('aria-describedby'), metaCbName: window.__axName(metaCb), metaValName: window.__axName(metaVal),
      filterName: window.__axName(filter), cbName: window.__axName(cb), nameName: window.__axName(name),
      eyeName: window.__axName(eye), comboName: window.__axName(combo),
      activeId: document.activeElement && document.activeElement.id,
      selection: document.getElementById('til-selection-count').textContent,
      selectionLive: document.getElementById('til-selection-count').getAttribute('aria-live'),
      importDisabled: document.getElementById('btn-til-import').disabled,
      importText: document.getElementById('btn-til-import').textContent,
      enabled: d.querySelectorAll('.til-cb:not(:disabled)').length };
  })()`);
  check('TIL modal is a labelled, described dialog and focuses its heading',
    til.role === 'dialog' && til.modal === 'true' && til.label === 'til-modal-title'
      && til.desc === 'til-modal-filename' && til.activeId === 'til-modal-title',
    JSON.stringify(til));
  check('TIL modal filter, metadata, object rows and combined-name field are named',
    /Filter objects by name/.test(til.filterName) && til.metaCbName && /^Value for /.test(til.metaValName)
      && til.cbName.startsWith('Select ') && til.nameName.startsWith('Name for ')
      && til.eyeName.startsWith('Preview ') && /Combined trace name/.test(til.comboName),
    JSON.stringify(til));
  check('TIL modal starts with an empty live selection count and a disabled Import button',
    til.selection === '0 selected' && til.selectionLive === 'polite'
      && til.importDisabled && til.importText === '⬇ Import Selected',
    JSON.stringify({ selection: til.selection, importText: til.importText }));

  await page.eval(`(() => { const b = document.getElementById('til-select-all'); b.focus(); b.click(); })()`);
  await sleep(120);
  let sel = await page.eval(`(() => ({ checked: document.querySelectorAll('#til-modal-objects .til-cb:checked').length,
    enabled: document.querySelectorAll('#til-modal-objects .til-cb:not(:disabled)').length,
    selection: document.getElementById('til-selection-count').textContent,
    disabled: document.getElementById('btn-til-import').disabled,
    text: document.getElementById('btn-til-import').textContent,
    activeId: document.activeElement && document.activeElement.id }))()`);
  check('Select all ticks every importable object, announces the count and names the commit button',
    sel.checked === sel.enabled && sel.checked > 0 && sel.selection === sel.enabled + ' selected'
      && !sel.disabled && sel.text === '⬇ Import ' + sel.enabled + ' selected' && sel.activeId === 'til-select-all',
    JSON.stringify(sel));

  await page.eval(`(() => { const b = document.getElementById('til-select-none'); b.focus(); b.click(); })()`);
  await sleep(120);
  sel = await page.eval(`(() => ({ checked: document.querySelectorAll('#til-modal-objects .til-cb:checked').length,
    selection: document.getElementById('til-selection-count').textContent,
    disabled: document.getElementById('btn-til-import').disabled,
    text: document.getElementById('btn-til-import').textContent, activeId: document.activeElement && document.activeElement.id }))()`);
  check('None clears the selection, disables Import and announces zero selected',
    sel.checked === 0 && sel.selection === '0 selected' && sel.disabled && sel.text === '⬇ Import Selected' && sel.activeId === 'til-select-none',
    JSON.stringify(sel));

  sel = await page.eval(`(() => { const cb = document.querySelector('#til-modal-objects .til-cb:not(:disabled)').click(); return {
    selection: document.getElementById('til-selection-count').textContent,
    text: document.getElementById('btn-til-import').textContent, disabled: document.getElementById('btn-til-import').disabled }; })()`);
  check('ticking one TIL row updates the live count and commit button',
    sel.selection === '1 selected' && sel.text === '⬇ Import 1 selected' && !sel.disabled, JSON.stringify(sel));

  await press(page, 'Escape', 'Escape', 27);
  await sleep(250);
  st = await page.eval(`({ activeId: document.activeElement && document.activeElement.id, overlay: document.getElementById('til-modal-overlay').classList.contains('active') })`);
  check('Escape closes the TIL modal and returns focus to its opener',
    !st.overlay && st.activeId === 'til-test-trigger', JSON.stringify(st));
} catch (err) {
  console.error('ERROR', err);
  failures++;
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
