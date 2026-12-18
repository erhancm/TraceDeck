// Browser walkthrough of the left sidebar cards' accessibility: programmatic labels on
// Report Documentation fields, accessible names for Viewport Range and Active Layer Order
// inputs, keyboard-operable Manage Fields toggle, Tests card role buttons (with Enter
// opening the chosen view rather than the default), and a visible 2px focus ring on every
// sidebar control in both light and dark themes.
//
//   node tests/e2e/sidebar-a11y.e2e.mjs
//   PORT=8856 CDP_PORT=9456 node tests/e2e/sidebar-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8856);
const CDP_PORT = Number(process.env.CDP_PORT || 9456);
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
  await sleep(120);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,1300'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 1300, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(URL_PAGE, { waitMs: 1000 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(URL_PAGE, { waitMs: 1400 });

  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Sidebar a11y walkthrough', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    p.euts['e1'] = { id: 'e1', name: 'EUT A', serial: '001' };
    p.modes['m1'] = { id: 'm1', eutId: 'e1', name: 'Mode 1', condition: '120V' };
    p.tests['t1'] = { id: 't1', name: 'Radiated emissions', standard: 'CISPR 32', category: 'radiated',
      rangeMin: 30, rangeMax: 1000, expectedPols: ['H','V'], order: 0, runIds: [], limitKeys: {},
      selectedRunByView: {}, notes: '', eutId: 'e1', modeId: 'm1' };
    function makeGraph(id, name, viewKind) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = 't1';
      g.viewKind = viewKind;
      const freqs = [], amps = [];
      for (let i = 0; i <= 60; i++) { freqs.push(30 * Math.pow(1000/30, i/60)); amps.push(35 + 4*Math.sin(i/9)); }
      g.traces = [{ id: id+'-t', label: name+' emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
      p.graphs[id] = g;
    }
    makeGraph('g1', 'Horizontal', 'horizontal');
    makeGraph('g2', 'Vertical', 'vertical');
    p.currentGraphId = 'g1';
    p.currentTestId = 't1';
    p.graphs.g1.doc.customFields = { 'Ambient temp': '22' };
    projectState.project = p;
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(700);

  // ---- 1. Report Documentation: labels are programmatically tied to their controls ----
  const docFields = await page.eval(`Array.from(document.querySelectorAll('#meta-fields-container input, #meta-fields-container textarea')).map(el => ({
    id: el.id,
    labels: Array.from(el.labels || []).map(l => l.textContent.trim().replace(/\\s+/g, ' ').slice(0, 60)),
  }))`);
  check('every Report Documentation field has exactly one programmatic label',
    docFields.length >= 5 && docFields.every(f => f.labels.length === 1),
    JSON.stringify(docFields));
  const customField = docFields.find(f => f.id === 'meta-field-custom-Ambient-temp' || /Ambient temp|ambient/i.test(f.labels[0] || ''));
  check('a custom field keeps its user name as the label', !!customField, JSON.stringify(docFields));

  // ---- 2. Viewport Range inputs have names and a unit description ----
  const vpFields = await page.eval(`['xmin','xmax','ymin','ymax'].map(id => {
    const el = document.getElementById(id);
    const desc = el.getAttribute('aria-describedby');
    return { id, name: el.getAttribute('aria-label') || '', desc: desc || '',
      descText: desc ? (document.getElementById(desc)?.textContent || '') : '' };
  })`);
  check('the four Viewport Range inputs have distinct accessible names',
    vpFields.every(f => /^(Minimum|Maximum) (frequency|amplitude)$/.test(f.name))
    && new Set(vpFields.map(f => f.name)).size === 4, JSON.stringify(vpFields));
  check('Viewport Range inputs describe their group and units',
    vpFields.filter(f => /frequency/.test(f.name)).every(f => /MHz/.test(f.descText))
    && vpFields.filter(f => /amplitude/.test(f.name)).every(f => /Amplitude Limits/.test(f.descText)), JSON.stringify(vpFields));

  // ---- 3. Active Layer Order inputs and buttons are named per trace ----
  const traceControls = await page.eval(`(() => {
    const item = document.querySelector('#active-files .file-item');
    if (!item) return null;
    return Array.from(item.querySelectorAll('input, button')).map(el => ({
      tag: el.tagName.toLowerCase(), type: el.type || '',
      name: el.getAttribute('aria-label') || '',
      labels: el.labels ? Array.from(el.labels).map(l => l.textContent.trim()) : [],
    }));
  })()`);
  check('Active Layer Order controls carry the trace name in their accessible names',
    !!traceControls && traceControls.length >= 4
    && traceControls.every(c => (c.name && /Horizontal emission/.test(c.name)) || c.labels.some(l => /Horizontal emission/.test(l))),
    JSON.stringify(traceControls));

  // ---- 4. Manage Fields is a keyboard-operable disclosure button ----
  const manage = await page.eval(`(() => {
    const b = document.getElementById('btn-meta-manage');
    return { tag: b.tagName, tabIndex: b.tabIndex, expanded: b.getAttribute('aria-expanded'),
      controls: b.getAttribute('aria-controls'), panelId: 'meta-manage-panel' };
  })()`);
  check('Manage Fields is a focusable button wired to its panel with aria-expanded',
    manage.tag === 'BUTTON' && manage.tabIndex === 0 && manage.expanded === 'false'
    && manage.controls === manage.panelId, JSON.stringify(manage));
  await page.eval(`document.getElementById('btn-meta-manage').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  const opened = await page.eval(`({
    active: document.getElementById('meta-manage-panel').classList.contains('active'),
    expanded: document.getElementById('btn-meta-manage').getAttribute('aria-expanded'),
    shared: Array.from(document.querySelectorAll('#meta-builtin-toggles .meta-shared-toggle input')).map(i => i.getAttribute('aria-label')),
    newName: document.getElementById('meta-custom-field-name').getAttribute('aria-label'),
    addBtn: document.getElementById('btn-meta-add-custom').getAttribute('aria-label'),
    removeLabels: Array.from(document.querySelectorAll('#meta-custom-fields-list .remove-btn')).map(b => b.getAttribute('aria-label')),
  })`);
  check('Enter opens the Manage Fields panel and updates aria-expanded',
    opened.active && opened.expanded === 'true', JSON.stringify(opened));
  check('Manage Fields controls name the field they act on',
    opened.shared.length > 0 && opened.shared.every(n => /^Share .+ across all views$/.test(n || ''))
    && opened.newName === 'New custom field name' && opened.addBtn === 'Add custom field'
    && opened.removeLabels.length === 1 && opened.removeLabels[0] === 'Remove custom field Ambient temp',
    JSON.stringify(opened));
  await press(page, ' ', 'Space', 32);
  const closed = await page.eval(`({
    active: document.getElementById('meta-manage-panel').classList.contains('active'),
    expanded: document.getElementById('btn-meta-manage').getAttribute('aria-expanded'),
  })`);
  check('Space closes the panel again', !closed.active && closed.expanded === 'false', JSON.stringify(closed));

  // ---- 5. Tests card: accessible names on the row and role buttons ----
  const tests = await page.eval(`Array.from(document.querySelectorAll('#tg-test-list .tg-test-row')).map(row => ({
    label: row.getAttribute('aria-label') || '',
    buttons: Array.from(row.querySelectorAll('.tg-hv-btn')).map(b => ({
      view: b.dataset.openView, label: b.getAttribute('aria-label') || '', disabled: b.disabled,
    })),
  }))`);
  check('test rows expose a clean accessible name',
    tests.length >= 1 && tests.every(t => t.label.indexOf('Radiated emissions') !== -1), JSON.stringify(tests));
  check('every H/V role button names its view, status and test',
    tests.every(t => t.buttons.length === 2 && t.buttons.every(b =>
      /^(Horizontal|Vertical): .+ — Radiated emissions$/.test(b.label))), JSON.stringify(tests));

  // ---- 6. Enter on a role button opens that view, not the row's default ----
  const beforeEnter = await page.eval(`projectState.project.currentGraphId`);
  await page.eval(`document.querySelector('#tg-test-list .tg-hv-btn[data-open-view="vertical"]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  await sleep(300);
  const afterEnter = await page.eval(`({
    current: projectState.project.currentGraphId,
    view: projectState.currentGraph && projectState.currentGraph.viewKind,
    focusedView: document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.openView || null : null,
  })`);
  check('Enter on the Vertical role button opens the Vertical view',
    afterEnter.view === 'vertical' && afterEnter.current === 'g2', `${JSON.stringify(beforeEnter)} -> ${JSON.stringify(afterEnter)}`);

  // ---- 7. Every sidebar control shows a 2px accent focus ring in light and dark ----
  const ringColours = { light: 'rgb(37, 99, 235)', dark: 'rgb(59, 130, 246)' };
  for (const theme of ['light', 'dark']) {
    await page.eval(`document.documentElement.setAttribute('data-theme', '${theme}'); document.getElementById('btn-file-menu').focus(); true`);
    await sleep(120);
    const stops = [];
    const seen = new Set();
    for (let i = 0; i < 220; i++) {
      await press(page, 'Tab', 'Tab', 9);
      const info = await page.eval(`(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return null;
        const key = a.tagName + '#' + (a.id || '') + '|' + (a.getAttribute('aria-label') || '') + '|' + (a.textContent || '').trim().slice(0, 18);
        const inSide = !!a.closest('.sidebar');
        const cs = getComputedStyle(a);
        return { key, inSide,
          label: a.id || a.getAttribute('aria-label') || (a.textContent || '').trim().slice(0, 18),
          outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineColor: cs.outlineColor };
      })()`);
      if (!info) continue;
      if (seen.has(info.key)) break;
      seen.add(info.key);
      if (info.inSide) stops.push(info);
    }
    const bad = stops.filter(s => !(s.outlineStyle === 'solid' && parseFloat(s.outlineWidth) >= 2 && s.outlineColor === ringColours[theme]));
    check(`${theme} theme: focus rings are 2px accent on all ${stops.length} sidebar stops`,
      stops.length >= 25 && bad.length === 0, JSON.stringify(bad.slice(0, 6)));
    const ids = stops.map(s => s.label);
    check(`${theme} theme: Tab reaches Manage Fields, Report fields and Viewport inputs`,
      ids.includes('btn-meta-manage') && ids.includes('meta-field-eut') && ids.includes('xmin'),
      JSON.stringify(ids.filter(x => /btn-meta|meta-field-eut|xmin/.test(x))));
  }

  // ---- 8. No visible sidebar form control is left without an accessible name ----
  const unnamed = await page.eval(`(() => {
    const out = [];
    for (const el of document.querySelectorAll('.sidebar input, .sidebar select, .sidebar textarea')) {
      const visible = el.offsetParent !== null;
      if (!visible) continue;
      const labelled = (el.labels && el.labels.length > 0) || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby');
      if (!labelled) out.push({ tag: el.tagName, type: el.type, id: el.id, ph: el.placeholder || '' });
    }
    return out;
  })()`);
  check('no visible sidebar form control lacks a label', unnamed.length === 0, JSON.stringify(unnamed));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll sidebar accessibility checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
