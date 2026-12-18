// End-to-end check of the File → Export interactive HTML… option.
//
// The export is the viewer itself with the project's snapshot and every vendor library
// inlined, so the downloaded file must open from a file:// path with no server behind it and
// still be the same interactive viewer: the graph draws, wheel zoom works, view tabs switch,
// and the printed report (a separate window that fetches nothing) draws its figures.
//
//   node tests/e2e/html-export.e2e.mjs
//
// Everything asserted is read out of the running viewer and then out of the exported file's
// own window. The downloaded file is the real one the button handed the browser.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);
import { vendorHash, versionVendorHtml } from '../../server/src/lib/vendor-assets.js';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURE = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const HTTP_PORT = Number(process.env.PORT || 8802);
const CDP_PORT = Number(process.env.CDP_PORT || 9394);
const APP = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;

// Serve the shell exactly like the Worker does: every vendor script tag carries its
// content hash, so the export has to inline and fetch `/vendor/<file>?v=<hash>` URLs.
const vendorHashes = {};
for (const name of readdirSync(join(repo, 'vendor'))) {
  vendorHashes[name] = vendorHash(await readFile(join(repo, 'vendor', name), 'utf8'));
}
const VERSIONED_SHELL = versionVendorHtml(await readFile(join(repo, 'graph_viewer.html'), 'utf8'), vendorHashes);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = (path === '/' || path === '/graph_viewer.html')
        ? VERSIONED_SHELL
        : await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(HTTP_PORT, '127.0.0.1', () => ok(server));
  });
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const server = await startServer();
const downloads = mkdtempSync(join(tmpdir(), 'tracedeck-html-export-'));
const stressDownloads = mkdtempSync(join(tmpdir(), 'tracedeck-html-export-stress-'));
const browser = await launch({ port: CDP_PORT });

try {
  const page = await browser.newPage(APP);
  await page.goto(APP, { waitMs: 1200 });
  await page.eval('localStorage.clear()');
  await page.goto(APP, { waitMs: 1200 });
  await page.waitFor("!!document.getElementById('btn-import-traces')", { timeoutMs: 20000 });

  // ---- import the small example and commit one graph ----
  await page.eval("document.getElementById('btn-import-traces').click()");
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box) return false;
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return box.querySelectorAll('.iws-graph-chip').length > 0;
  })()`, { timeoutMs: 60000 });
  await page.eval("document.querySelector('#iws-file-list .iws-graph-chip').click()");
  await page.waitFor("document.getElementById('iws-graph-preview-overlay').classList.contains('active')", { timeoutMs: 30000 });
  await page.eval("document.getElementById('iws-graph-preview-add').click()");
  await page.waitFor("!document.getElementById('iws-graph-preview-overlay').classList.contains('active')", { timeoutMs: 15000 });
  await page.click('#iws-commit');
  await page.waitFor("window.__labProject && window.__labProject.currentGraph.traces.length > 0", { timeoutMs: 30000 });
  await sleep(600);
  await page.eval("window.__labProject.project.name = 'Export Test'");
  const source = await page.eval(`(() => {
    const c = Chart.getChart(document.getElementById('emcChart'));
    return {
      traces: window.__labProject.currentGraph.traces.length,
      storedPoints: window.__labProject.currentGraph.traces[0].amps.length,
      axis: [c.scales.x.min, c.scales.x.max],
      labels: window.__labProject.currentGraph.traces.map(t => t.label),
    };
  })()`);
  check('the example imported and the editor has traces', source.traces > 0 && source.storedPoints >= 2,
    JSON.stringify({ traces: source.traces, points: source.storedPoints }));

  // ---- the real File-menu item, through the browser's own download path ----
  await page.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await page.eval("document.getElementById('btn-project-export-html').click()");

  // The export asks which limit lines travel with it before it builds the file.
  await page.waitFor("document.getElementById('export-modal-overlay').classList.contains('active')", { timeoutMs: 10000 });
  const picker = await page.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('#export-limit-list .export-limit-row'));
    return {
      rows: rows.length,
      labels: rows.map(r => r.querySelector('.export-limit-name').textContent),
      keys: rows.map(r => r.querySelector('input').dataset.limitKey),
      checked: rows.filter(r => r.querySelector('input').checked).length,
      shown: rows.filter(r => r.querySelector('.export-limit-state.is-shown')).length,
      count: document.getElementById('export-limit-count').textContent,
      groups: Array.from(document.querySelectorAll('.export-limit-view')).map(g => g.textContent),
    };
  })()`);
  check('export asks which limit lines to carry, with every line listed and selected',
    picker.rows > 0 && picker.rows === picker.labels.length && picker.labels.every(Boolean)
      && picker.checked === picker.rows && picker.count === picker.rows + ' of ' + picker.rows + ' selected',
    JSON.stringify({ rows: picker.rows, count: picker.count, groups: picker.groups }));

  const bulk = await page.eval(`(() => {
    const count = () => document.getElementById('export-limit-count').textContent;
    document.querySelector('[data-export-limits="none"]').click();
    const none = count();
    document.querySelector('[data-export-limits="enabled"]').click();
    const enabled = count();
    document.querySelector('[data-export-limits="all"]').click();
    return {
      none,
      enabled,
      all: count(),
      shown: document.querySelectorAll('.export-limit-state.is-shown').length,
    };
  })()`);
  check('the picker can keep only the lines a view draws',
    bulk.none === '0 of ' + picker.rows + ' selected'
      && bulk.enabled === bulk.shown + ' of ' + picker.rows + ' selected'
      && bulk.all === picker.rows + ' of ' + picker.rows + ' selected',
    JSON.stringify(bulk));

  // Cancel has to leave the export startable again: the in-flight guard must not stick.
  await page.eval("document.getElementById('btn-export-cancel').click()");
  await page.waitFor("!document.getElementById('export-modal-overlay').classList.contains('active')", { timeoutMs: 5000 });
  await page.eval("document.getElementById('btn-project-export-html').click()");
  const reopened = await page.waitFor("document.getElementById('export-modal-overlay').classList.contains('active')", { timeoutMs: 5000 });
  check('cancelling the picker leaves the export startable', !!reopened, JSON.stringify({ reopened }));

  // Leave one currently-drawn line out. It must be absent from the file, not merely hidden
  // in it — the export has no way to add a definition it was not given.
  const activeGraphId = await page.eval("window.__labProject.project.currentGraphId");
  const dropped = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#export-limit-list .export-limit-row'))
      .find(r => r.querySelector('.export-limit-state.is-shown')
        && r.querySelector('input').dataset.graphId === ${JSON.stringify(activeGraphId)});
    if (!row) return null;
    row.querySelector('input').click();
    return {
      key: row.querySelector('input').dataset.limitKey,
      graphId: row.querySelector('input').dataset.graphId,
      label: row.querySelector('.export-limit-name').textContent,
      count: document.getElementById('export-limit-count').textContent,
    };
  })()`);
  check('unchecking one line keeps it out of the export',
    !!dropped && dropped.count === (picker.rows - 1) + ' of ' + picker.rows + ' selected',
    JSON.stringify(dropped));

  await page.eval("document.getElementById('btn-export-confirm').click()");
  let file = null;
  for (let i = 0; i < 160; i++) {
    const names = readdirSync(downloads).filter((n) => !n.endsWith('.crdownload'));
    if (names.length) { file = join(downloads, names[0]); break; }
    await sleep(250);
  }
  check('the menu item saves one named .html file', !!file && file.endsWith('Export Test.html'),
    file ? `${basename(file)} (${(statSync(file).size / 1024).toFixed(0)} KiB)` : 'no file');
  if (!file) throw new Error('the export never downloaded');

  // ---- open that file with no server, and use it ----
  const exported = await browser.newPage('about:blank');
  // A desktop window: the export's wide-screen shell (columns scroll on their own) is only
  // meant to apply above 1150px, and the limit editor is checked at the width it is built for.
  await exported.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await exported.goto(pathToFileURL(file).href, { waitMs: 1800 });
  await exported.waitFor("document.title.includes('Export Test')", { timeoutMs: 30000 });
  await exported.waitFor("!!window.Chart && !!Chart.getChart(document.getElementById('emcChart'))", { timeoutMs: 20000 });
  await sleep(500);
  const view = await exported.eval(`(() => {
    const c = Chart.getChart(document.getElementById('emcChart'));
    return {
      url: location.href,
      title: document.title,
      viewOnly: document.body.classList.contains('view-only'),
      banner: (document.getElementById('view-only-banner') || {}).textContent,
      projectBar: getComputedStyle(document.getElementById('project-bar')).display !== 'none',
      labels: c.data.datasets.map(d => d.label),
      drawnPoints: c.data.datasets.reduce((n, d) => n + (d.data || []).length, 0),
      storedPoints: window.__labProject.currentGraph.traces[0].amps.length,
      axis: [c.scales.x.min, c.scales.x.max],
    };
  })()`);
  check('it opens from a file:// path with the project title',
    view.url.startsWith('file://') && view.title === 'Export Test — TraceDeck', JSON.stringify({ url: view.url, title: view.title }));
  check('it is view-only and says it is an offline export',
    view.viewOnly && /Offline interactive export/.test(view.banner) && !view.projectBar,
    JSON.stringify({ viewOnly: view.viewOnly, banner: view.banner, projectBar: view.projectBar }));
  const droppedOut = await exported.eval(`(() => {
    const graph = window.__labProject.project.graphs[${JSON.stringify(activeGraphId)}];
    const chart = Chart.getChart(document.getElementById('emcChart'));
    return {
      inGraph: !!(graph && graph.limits && graph.limits[${JSON.stringify(dropped.key)}]),
      inEditor: Array.from(document.querySelectorAll('.limit-edit-row')).some(r => r.dataset.limitKey === ${JSON.stringify(dropped.key)}),
      visibleInChart: chart.data.datasets.some(d => d.label === ${JSON.stringify(dropped.label)} && d.hidden !== true),
    };
  })()`);
  check('a line left out of the picker is not in the exported file',
    !droppedOut.inGraph && !droppedOut.inEditor && !droppedOut.visibleInChart,
    JSON.stringify(droppedOut));
  const sourceStillHas = await page.eval(`!!window.__labProject.currentGraph.limits[${JSON.stringify(dropped.key)}]`);
  check('exporting does not remove the line from the project', sourceStillHas, JSON.stringify({ dropped: dropped.key }));

  check('the traces and the viewport are the ones that were exported',
    view.drawnPoints > 0 && view.storedPoints === source.storedPoints
      && Math.abs(view.axis[0] - source.axis[0]) < 0.01 && Math.abs(view.axis[1] - source.axis[1]) < 0.01,
    JSON.stringify({ labels: view.labels, storedPoints: view.storedPoints, axis: view.axis }));

  const before = await exported.eval("(() => { const c = Chart.getChart(document.getElementById('emcChart')); return [c.scales.x.min, c.scales.x.max]; })()");
  await exported.eval(`(() => {
    const cv = document.getElementById('emcChart');
    const r = cv.getBoundingClientRect();
    cv.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
  })()`);
  await sleep(700);
  const after = await exported.eval("(() => { const c = Chart.getChart(document.getElementById('emcChart')); return [c.scales.x.min, c.scales.x.max]; })()");
  check('wheel zoom works with no server behind the page', after[0] > before[0] && after[1] < before[1],
    JSON.stringify({ before, after }));

  // ---- the report window has its own copy of Chart.js, not a /vendor request ----
  await exported.eval(`(() => {
    window.__reportWin = null;
    const orig = window.open;
    window.open = function () { const w = orig.apply(this, arguments); window.__reportWin = w; return w; };
    document.getElementById('btn-print-current').click();
  })()`);
  await sleep(2200);
  const report = await exported.eval(`(() => {
    const w = window.__reportWin;
    if (!w) return { opened: false };
    const d = w.document;
    const canvases = Array.from(d.querySelectorAll('canvas'));
    return {
      opened: true,
      ready: d.readyState,
      chartJs: typeof w.Chart,
      pages: d.querySelectorAll('.a4-page').length,
      drawn: canvases.filter((c) => !!w.Chart.getChart(c)).length,
    };
  })()`);
  check('Print Current opens a complete report with its figures drawn',
    report.opened && report.ready === 'complete' && report.chartJs === 'function'
      && report.pages >= 1 && report.drawn >= 1,
    JSON.stringify(report));

  // ---- limit lines can be edited inside the export, and only there ----
  const limits = await exported.eval(`(() => {
    const graph = window.__labProject.currentGraph;
    const rows = Array.from(document.querySelectorAll('.limit-edit-row'));
    return {
      rows: rows.length,
      keys: Object.keys(graph.limits || {}),
      checked: rows.filter(r => r.querySelector('input[type=checkbox]').checked).map(r => r.dataset.limitKey),
      names: rows.map(r => r.querySelector('.limit-edit-name').value),
    };
  })()`);
  check('the export lists every saved limit line with an editor',
    limits.rows > 0 && limits.rows === limits.keys.length && limits.checked.length > 0,
    JSON.stringify(limits));

  // The name is the only way to tell one anonymous limit line from another, and it used to
  // collapse to a 12px sliver (a global `input { width:100% }` beating the flex basis), so
  // every row rendered as an empty box. Assert the field is actually wide and holds the name.
  const nameFields = await exported.eval(`Array.from(document.querySelectorAll('.limit-edit-row')).map(row => {
    const input = row.querySelector('.limit-edit-name');
    const box = input.getBoundingClientRect();
    return {
      key: row.dataset.limitKey,
      value: input.value,
      width: Math.round(box.width),
      height: Math.round(box.height),
      label: window.__labProject.currentGraph.limits[row.dataset.limitKey].label,
    };
  })`);
  check('every limit line shows its name in a field wide enough to read it',
    nameFields.length > 0 && nameFields.every(f => f.value && f.value === f.label && f.width >= 100 && f.height >= 16),
    JSON.stringify(nameFields.map(f => ({ value: f.value, width: f.width }))));

  // The panel sits far down the sidebar; on a wide screen the sidebar scrolls on its own so
  // the graph is still on screen while a line is shifted. A whole-document scroll would take
  // the chart away and make the live edit invisible.
  await exported.eval("document.getElementById('all-limit-lines').closest('.card').scrollIntoView({ block: 'start' })");
  await sleep(300);
  const editorLayout = await exported.eval(`(() => {
    const sidebar = document.querySelector('.sidebar');
    const chart = document.getElementById('emcChart').getBoundingClientRect();
    return {
      innerWidth, innerHeight,
      sidebarScrolled: sidebar.scrollTop,
      pageY: window.scrollY,
      chart: { top: Math.round(chart.top), bottom: Math.round(chart.bottom), height: Math.round(chart.height) },
      sidebarScrolls: sidebar.scrollHeight > sidebar.clientHeight,
    };
  })()`);
  check('reaching the limit editor scrolls the sidebar, not the graph off the page',
    editorLayout.innerWidth > 1150 && editorLayout.sidebarScrolls && editorLayout.sidebarScrolled > 0
      && editorLayout.pageY === 0
      && editorLayout.chart.height > 100 && editorLayout.chart.top >= 0 && editorLayout.chart.bottom <= editorLayout.innerHeight,
    JSON.stringify(editorLayout));

  const jump = await exported.eval(`(() => {
    const sidebar = document.querySelector('.sidebar');
    sidebar.scrollTop = 0;
    const btn = document.getElementById('btn-export-limit-jump');
    if (!btn) return { found: false };
    btn.click();
    return { found: true };
  })()`);
  await exported.waitFor("document.querySelector('.sidebar').scrollTop > 0", { timeoutMs: 5000 });
  check('the export header has a button that jumps to the editable limit lines',
    jump.found, JSON.stringify(jump));

  const base = await exported.eval(`(() => {
    const row = document.querySelector('.limit-edit-row');
    const key = row.dataset.limitKey;
    const def = window.__labProject.currentGraph.limits[key];
    return { key, label: def.label, ys: def.data.map(p => p.y) };
  })()`);

  await exported.eval(`(() => {
    const input = document.querySelector('.limit-edit-row .limit-edit-name');
    input.value = 'Customer limit';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(500);
  const renamed = await exported.eval(`(() => {
    const key = document.querySelector('.limit-edit-row').dataset.limitKey;
    const chart = Chart.getChart(document.getElementById('emcChart'));
    return {
      label: window.__labProject.currentGraph.limits[key].label,
      inLegend: chart.data.datasets.some(d => d.label === 'Customer limit'),
    };
  })()`);
  check('a limit line can be renamed and the chart follows',
    renamed.label === 'Customer limit' && renamed.inLegend, JSON.stringify(renamed));

  await exported.eval(`(() => {
    const input = document.querySelector('.limit-edit-row .limit-edit-offset');
    input.value = '3';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await exported.waitFor(`(() => {
    const key = document.querySelector('.limit-edit-row').dataset.limitKey;
    const def = window.__labProject.currentGraph.limits[key];
    const chart = Chart.getChart(document.getElementById('emcChart'));
    const ds = chart.data.datasets.find(d => d.label === 'Customer limit');
    return def.offsetDb === 3 && !!ds && ds.data.some(p => Math.abs(p.y - (${JSON.stringify(Math.max(...base.ys))} + 3)) < 1e-6);
  })()`, { timeoutMs: 8000 });
  const shifted = await exported.eval(`(() => {
    const key = document.querySelector('.limit-edit-row').dataset.limitKey;
    const def = window.__labProject.currentGraph.limits[key];
    const chart = Chart.getChart(document.getElementById('emcChart'));
    const ds = chart.data.datasets.find(d => d.label === 'Customer limit');
    const ys = ds ? ds.data.map(p => p.y).filter(Number.isFinite) : [];
    return {
      offsetDb: def.offsetDb,
      deltas: def.data.map((p, i) => +(p.y - ${JSON.stringify(base.ys)}[i]).toFixed(6)),
      chartMin: ys.length ? Math.min(...ys) : null,
      chartMax: ys.length ? Math.max(...ys) : null,
    };
  })()`);
  check('adding dB shifts the model and the drawn line',
    shifted.offsetDb === 3
      && shifted.deltas.every(d => Math.abs(d - 3) < 1e-6)
      && shifted.chartMin !== null
      && Math.abs(shifted.chartMax - (Math.max(...base.ys) + 3)) < 1e-6,
    JSON.stringify(shifted));

  await exported.eval("document.querySelector('.limit-edit-row .limit-edit-copy').click()");
  await exported.waitFor(`(() => {
    const row = Array.from(document.querySelectorAll('.limit-edit-row')).find(r => r.dataset.limitKey.startsWith('limit-copy-'));
    if (!row) return false;
    const chart = Chart.getChart(document.getElementById('emcChart'));
    return chart.data.datasets.some(d => d.label === row.querySelector('.limit-edit-name').value);
  })()`, { timeoutMs: 8000 });
  const copied = await exported.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('.limit-edit-row'));
    const row = rows.find(r => r.dataset.limitKey.startsWith('limit-copy-'));
    const graph = window.__labProject.currentGraph;
    const chart = Chart.getChart(document.getElementById('emcChart'));
    return {
      rows: rows.length,
      key: row && row.dataset.limitKey,
      label: row && row.querySelector('.limit-edit-name').value,
      checked: row ? (graph.limitCheckedStates || {})[row.dataset.limitKey] === true : false,
      inLegend: row ? chart.data.datasets.some(d => d.label === row.querySelector('.limit-edit-name').value) : false,
    };
  })()`);
  check('copying a limit line adds a checked, drawn line',
    copied.rows === limits.rows + 1 && !!copied.key && /\(copy\)$/.test(copied.label || '')
      && copied.checked && copied.inLegend,
    JSON.stringify(copied));

  await exported.eval(`(() => {
    const row = Array.from(document.querySelectorAll('.limit-edit-row')).find(r => r.dataset.limitKey.startsWith('limit-copy-'));
    const color = row.querySelector('.limit-edit-color');
    color.value = '#00ff00';
    color.dispatchEvent(new Event('input', { bubbles: true }));
    const dash = row.querySelector('.limit-edit-dash');
    dash.value = 'solid';
    dash.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await exported.waitFor(`(() => {
    const row = Array.from(document.querySelectorAll('.limit-edit-row')).find(r => r.dataset.limitKey.startsWith('limit-copy-'));
    const chart = Chart.getChart(document.getElementById('emcChart'));
    const ds = row && chart.data.datasets.find(d => d.label === row.querySelector('.limit-edit-name').value);
    return !!ds && ds.borderColor === '#00ff00' && Array.isArray(ds.borderDash) && ds.borderDash.length === 0;
  })()`, { timeoutMs: 8000 });
  const styled = await exported.eval(`(() => {
    const row = Array.from(document.querySelectorAll('.limit-edit-row')).find(r => r.dataset.limitKey.startsWith('limit-copy-'));
    const def = window.__labProject.currentGraph.limits[row.dataset.limitKey];
    const chart = Chart.getChart(document.getElementById('emcChart'));
    const ds = chart.data.datasets.find(d => d.label === row.querySelector('.limit-edit-name').value);
    return {
      color: def.color,
      dashType: def.dashType,
      borderColor: ds && ds.borderColor,
      borderDash: ds && ds.borderDash,
    };
  })()`);
  check('a limit line can be restyled and the chart follows',
    styled.color === '#00ff00' && styled.dashType === 'solid'
      && styled.borderColor === '#00ff00' && Array.isArray(styled.borderDash) && styled.borderDash.length === 0,
    JSON.stringify(styled));

  await exported.eval("Array.from(document.querySelectorAll('.limit-edit-row')).find(r => r.dataset.limitKey.startsWith('limit-copy-')).querySelector('.limit-edit-remove').click()");
  await sleep(400);
  const afterRemove = await exported.eval("document.querySelectorAll('.limit-edit-row').length");
  check('a copied line can be removed again', afterRemove === limits.rows, JSON.stringify({ afterRemove, before: limits.rows }));

  // The edits are a local overlay: reopening the file restores the snapshot's own lines.
  await exported.goto(pathToFileURL(file).href, { waitMs: 1800 });
  await exported.waitFor("!!window.__labProject && !!window.Chart", { timeoutMs: 30000 });
  await sleep(500);
  const reloaded = await exported.eval(`(() => {
    const graph = window.__labProject.currentGraph;
    const def = graph.limits[${JSON.stringify(base.key)}];
    return { label: def && def.label, offsetDb: def && def.offsetDb, rows: document.querySelectorAll('.limit-edit-row').length };
  })()`);
  check('reloading the export restores the original limit lines',
    reloaded.label === base.label && reloaded.offsetDb === undefined,
    JSON.stringify(reloaded));

  // ---- a project with 100+ views collapses the same line into one picker row ----
  const stress = await page.eval(`(() => {
    saveCurrentGraphState();
    const project = window.__labProject.project;
    const baseId = project.currentGraphId;
    const base = project.graphs[baseId];
    const states = base.limitCheckedStates || {};
    const baseShown = {};
    Object.keys(base.limits).forEach(key => {
      baseShown[key] = Object.prototype.hasOwnProperty.call(states, key)
        ? states[key] === true
        : !!(base.limits[key] && base.limits[key].defaultChecked === true);
    });
    const isA = def => (def.label || '') === 'CISPR 11 Class A (3m)';
    let shownInstances = 0;
    let cisprAShown = 0;
    let baseAShown = 0;
    const shownLabels = {};
    Object.keys(base.limits).forEach(key => {
      const label = base.limits[key].label || key;
      if (baseShown[key]) { shownInstances++; shownLabels[label] = true; }
      if (isA(base.limits[key]) && baseShown[key]) baseAShown = 1;
    });
    window.__stressGraphIds = [];
    window.__stressRecordIds = { euts: [], modes: [], tests: [] };
    project.euts = project.euts || {};
    project.modes = project.modes || {};
    project.tests = project.tests || {};
    const stressEuts = [1, 2, 3].map(n => {
      const eut = {
        id: 'stress_eut_' + n, name: 'Stress EUT ' + n, model: '', serial: '',
        config: '', firmware: '', customer: '', notes: '', order: n, modeIds: [],
      };
      project.euts[eut.id] = eut;
      window.__stressRecordIds.euts.push(eut.id);
      return eut;
    });
    const combos = [0, 1, 2].map(() => []);
    for (let k = 0; k < 3; k++) {
      for (let m = 0; m < 2; m++) {
        const eut = stressEuts[k];
        const mode = {
          id: 'stress_mode_' + k + '_' + m, eutId: eut.id,
          name: 'Mode ' + (m + 1), condition: '', notes: '', order: m,
        };
        project.modes[mode.id] = mode;
        eut.modeIds.push(mode.id);
        window.__stressRecordIds.modes.push(mode.id);
        const test = {
          id: 'stress_test_' + k + '_' + m, eutId: eut.id, modeId: mode.id,
          name: 'Stress test ' + k + '_' + m, category: 'radiated', standard: '',
          rangeMin: 30, rangeMax: 1000, antenna: '', distance: '', detector: '',
          limitKey: '', expectedPols: ['H', 'V'], limitKeys: {}, notes: '',
          order: 0, runIds: [], selectedRunByView: {},
        };
        project.tests[test.id] = test;
        window.__stressRecordIds.tests.push(test.id);
        combos[k][m] = { mode, test };
      }
    }
    for (let i = 0; i < 120; i++) {
      const gid = 'stress_graph_' + i;
      const clone = JSON.parse(JSON.stringify(base));
      clone.id = gid;
      clone.name = 'Stress view ' + i;
      clone.traces = [];
      clone.testId = combos[i % 3][Math.floor(i / 3) % 2].test.id;
      clone.category = 'radiated';
      delete clone.runId;
      const limits = {};
      const checks = {};
      Object.keys(base.limits).forEach(key => {
        const newKey = 'stress_' + i + '_' + key;
        limits[newKey] = JSON.parse(JSON.stringify(base.limits[key]));
        const label = base.limits[key].label || key;
        const shown = isA(base.limits[key]) ? (i % 2 === 0) : !!baseShown[key];
        checks[newKey] = shown;
        if (shown) {
          shownInstances++;
          shownLabels[label] = true;
          if (isA(base.limits[key])) cisprAShown++;
        }
      });
      clone.limits = limits;
      clone.limitCheckedStates = checks;
      project.graphs[gid] = clone;
      window.__stressGraphIds.push(gid);
    }
    return {
      baseId,
      totalViews: 121,
      totalInstances: 121 * Object.keys(base.limits).length,
      shownInstances,
      shownLines: Object.keys(shownLabels).length,
      cisprAShownTotal: cisprAShown + baseAShown,
    };
  })()`);

  await page.eval("document.getElementById('btn-project-export-html').click()");
  await page.waitFor("document.getElementById('export-modal-overlay').classList.contains('active')", { timeoutMs: 10000 });
  const GROUP_A = 'CISPR 11 Class A (3m)';
  const grouped = await page.eval(`(() => {
    const rows = Array.from(document.querySelectorAll('#export-limit-list .export-limit-row'));
    const byLabel = {};
    rows.forEach(row => {
      const label = row.querySelector('.export-limit-name').textContent;
      const context = row.querySelector('.export-limit-context');
      byLabel[label] = {
        meta: row.querySelector('.export-limit-meta').textContent,
        context: context ? context.textContent : '',
        contextTitle: context ? context.title : '',
        expand: (row.querySelector('.export-limit-expand') || {}).textContent || '',
        checked: row.querySelector('input').checked,
      };
    });
    return {
      groups: document.querySelectorAll('#export-limit-list .export-limit-group').length,
      rows: rows.length,
      labels: rows.map(r => r.querySelector('.export-limit-name').textContent),
      byLabel,
      count: document.getElementById('export-limit-count').textContent,
      instances: document.querySelectorAll('#export-limit-list .export-limit-instance').length,
    };
  })()`);
  check('120 more views with the same limits collapse into one row per distinct line',
    grouped.groups === 6 && grouped.rows === 6 && new Set(grouped.labels).size === 6,
    JSON.stringify({ groups: grouped.groups, rows: grouped.rows, labels: grouped.labels }));
  check('each grouped row says how many views use it, how many show it, and its range',
    grouped.byLabel[GROUP_A]
      && grouped.byLabel[GROUP_A].expand === '121 views'
      && grouped.byLabel[GROUP_A].meta.includes('on 121 views')
      && grouped.byLabel[GROUP_A].meta.includes('shown on ' + stress.cisprAShownTotal)
      && grouped.byLabel[GROUP_A].meta.includes('MHz'),
    JSON.stringify(grouped.byLabel[GROUP_A]));
  check('each grouped row names the EUTs and operating modes behind it',
    grouped.byLabel[GROUP_A]
      && /EUTs?:/.test(grouped.byLabel[GROUP_A].context)
      && /Modes?:/.test(grouped.byLabel[GROUP_A].context)
      && ['Stress EUT 1', 'Stress EUT 2', 'Stress EUT 3', 'Mode 1', 'Mode 2']
        .every(name => grouped.byLabel[GROUP_A].contextTitle.includes(name)),
    JSON.stringify(grouped.byLabel[GROUP_A]));
  check('the count reports distinct lines as well as per-view placements',
    grouped.count === '6 of 6 lines · ' + stress.totalInstances + ' of ' + stress.totalInstances + ' view lines',
    JSON.stringify({ count: grouped.count, stress }));

  const expanded = await page.eval(`(() => {
    const findGroup = () => Array.from(document.querySelectorAll('#export-limit-list .export-limit-group'))
      .find(g => g.querySelector('.export-limit-name').textContent === ${JSON.stringify(GROUP_A)});
    const group = findGroup();
    const btn = group.querySelector('.export-limit-expand');
    btn.click();
    const details = group.querySelector('.export-limit-instances');
    const rows = Array.from(details.querySelectorAll('.export-limit-instance'));
    const cb = group.querySelector('.export-limit-row input');
    cb.click();
    const afterOff = {
      checked: cb.checked,
      indeterminate: cb.indeterminate,
      selected: rows.filter(r => r.querySelector('input').checked).length,
      count: document.getElementById('export-limit-count').textContent,
    };
    cb.click();
    const afterOn = {
      checked: cb.checked,
      indeterminate: cb.indeterminate,
      selected: rows.filter(r => r.querySelector('input').checked).length,
      count: document.getElementById('export-limit-count').textContent,
    };
    const stressRow = rows.find(r => r.querySelector('.export-limit-instance-name').textContent === 'Stress view 119');
    return {
      aria: btn.getAttribute('aria-expanded'),
      hidden: details.hidden,
      instances: rows.length,
      hasStressView: !!stressRow,
      stressContext: stressRow ? stressRow.querySelector('.export-limit-instance-context').textContent : '',
      afterOff,
      afterOn,
    };
  })()`);
  check('a grouped line can be expanded to its per-view checkboxes',
    expanded.aria === 'true' && !expanded.hidden && expanded.instances === 121 && expanded.hasStressView,
    JSON.stringify({ aria: expanded.aria, hidden: expanded.hidden, instances: expanded.instances, hasStressView: expanded.hasStressView }));
  check('each per-view row shows its EUT, operating mode and test',
    expanded.stressContext === 'EUT: Stress EUT 3 · Mode: Mode 2 · Test: Stress test 2_1',
    JSON.stringify({ stressContext: expanded.stressContext }));
  check('unchecking a grouped line toggles every view that uses it',
    expanded.afterOff.checked === false && expanded.afterOff.indeterminate === false
      && expanded.afterOff.selected === 0
      && expanded.afterOff.count === '5 of 6 lines · ' + (stress.totalInstances - 121) + ' of ' + stress.totalInstances + ' view lines'
      && expanded.afterOn.checked && !expanded.afterOn.indeterminate && expanded.afterOn.selected === 121
      && expanded.afterOn.count === '6 of 6 lines · ' + stress.totalInstances + ' of ' + stress.totalInstances + ' view lines',
    JSON.stringify({ afterOff: expanded.afterOff, afterOn: expanded.afterOn }));

  const onlyShown = await page.eval(`(() => {
    document.querySelector('[data-export-limits="enabled"]').click();
    const group = Array.from(document.querySelectorAll('#export-limit-list .export-limit-group'))
      .find(g => g.querySelector('.export-limit-name').textContent === ${JSON.stringify(GROUP_A)});
    const cb = group.querySelector('.export-limit-row input');
    return {
      count: document.getElementById('export-limit-count').textContent,
      cispr: {
        checked: cb.checked,
        indeterminate: cb.indeterminate,
        selected: Array.from(group.querySelectorAll('.export-limit-instances input')).filter(i => i.checked).length,
      },
    };
  })()`);
  check('Only shown picks the drawn view placements and leaves mixed rows indeterminate',
    onlyShown.count === stress.shownLines + ' of 6 lines · ' + stress.shownInstances + ' of ' + stress.totalInstances + ' view lines'
      && !onlyShown.cispr.checked && onlyShown.cispr.indeterminate
      && onlyShown.cispr.selected === stress.cisprAShownTotal,
    JSON.stringify({ onlyShown, stress }));

  const filtered = await page.eval(`(() => {
    const search = document.getElementById('export-limit-search');
    const setSearch = value => {
      search.value = value;
      search.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setSearch('CISPR 11 Class A');
    const visible = Array.from(document.querySelectorAll('#export-limit-list .export-limit-group')).filter(g => !g.hidden);
    const noneBtn = document.querySelector('[data-export-limits="none"]');
    const title = noneBtn.title;
    noneBtn.click();
    const afterNone = {
      visible: visible.length,
      emptyHidden: document.getElementById('export-limit-empty').hidden,
      title,
      cisprSelected: visible[0].querySelectorAll('.export-limit-instances input:checked').length,
      count: document.getElementById('export-limit-count').textContent,
    };
    setSearch('Stress view 119');
    const viewGroups = Array.from(document.querySelectorAll('#export-limit-list .export-limit-group')).filter(g => !g.hidden);
    const viewFilter = {
      visibleGroups: viewGroups.length,
      openDetails: viewGroups.filter(g => !g.querySelector('.export-limit-instances').hidden).length,
      visiblePerGroup: viewGroups.map(g => Array.from(g.querySelectorAll('.export-limit-instance')).filter(r => !r.hidden)
        .map(r => r.querySelector('.export-limit-instance-name').textContent)),
    };
    setSearch('Mode 2');
    const identityGroups = Array.from(document.querySelectorAll('#export-limit-list .export-limit-group')).filter(g => !g.hidden);
    const visibleIdentityContexts = identityGroups.flatMap(g => Array.from(g.querySelectorAll('.export-limit-instance'))
      .filter(r => !r.hidden)
      .map(r => r.querySelector('.export-limit-instance-context').textContent));
    const identityFilter = {
      visibleGroups: identityGroups.length,
      openDetails: identityGroups.filter(g => !g.querySelector('.export-limit-instances').hidden).length,
      contexts: visibleIdentityContexts.length,
      allMode2: visibleIdentityContexts.length > 0 && visibleIdentityContexts.every(c => c.includes('Mode: Mode 2')),
    };
    setSearch('');
    const cleared = {
      visibleGroups: Array.from(document.querySelectorAll('#export-limit-list .export-limit-group')).filter(g => !g.hidden).length,
      emptyHidden: document.getElementById('export-limit-empty').hidden,
    };
    document.querySelector('[data-export-limits="none"]').click();
    setSearch('No such line anywhere');
    const empty = {
      visibleGroups: Array.from(document.querySelectorAll('#export-limit-list .export-limit-group')).filter(g => !g.hidden).length,
      emptyHidden: document.getElementById('export-limit-empty').hidden,
      emptyText: document.getElementById('export-limit-empty').textContent,
    };
    setSearch('');
    document.querySelector('[data-export-limits="all"]').click();
    const allCount = document.getElementById('export-limit-count').textContent;
    setSearch('CISPR 11 Class A');
    document.querySelector('[data-export-limits="none"]').click();
    const exportCount = document.getElementById('export-limit-count').textContent;
    setSearch('');
    return { afterNone, viewFilter, identityFilter, cleared, empty, allCount, exportCount };
  })()`);
  check('filtering narrows the list and bulk buttons act on the matches only',
    filtered.afterNone.visible === 1 && filtered.afterNone.emptyHidden
      && /1 matching limit line/.test(filtered.afterNone.title)
      && filtered.afterNone.cisprSelected === 0
      && filtered.afterNone.count === (stress.shownLines - 1) + ' of 6 lines · ' + (stress.shownInstances - stress.cisprAShownTotal) + ' of ' + stress.totalInstances + ' view lines',
    JSON.stringify({ afterNone: filtered.afterNone, stress }));
  check('filtering by a view opens the grouped rows to that view',
    filtered.viewFilter.visibleGroups === 6 && filtered.viewFilter.openDetails === 6
      && filtered.viewFilter.visiblePerGroup.every(names => names.length === 1 && names[0] === 'Stress view 119'),
    JSON.stringify(filtered.viewFilter));
  check('filtering by an operating mode opens the rows to the views in that mode',
    filtered.identityFilter.visibleGroups === 6 && filtered.identityFilter.openDetails === 6
      && filtered.identityFilter.contexts > 0 && filtered.identityFilter.allMode2,
    JSON.stringify(filtered.identityFilter));
  check('clearing the filter restores the list and with no match it says so',
    filtered.cleared.visibleGroups === 6 && filtered.cleared.emptyHidden
      && filtered.empty.visibleGroups === 0 && !filtered.empty.emptyHidden
      && /No limit lines match/.test(filtered.empty.emptyText),
    JSON.stringify({ cleared: filtered.cleared, empty: filtered.empty }));
  check('the picker can select all again and leave just one grouped line out',
    filtered.allCount === '6 of 6 lines · ' + stress.totalInstances + ' of ' + stress.totalInstances + ' view lines'
      && filtered.exportCount === '5 of 6 lines · ' + (stress.totalInstances - 121) + ' of ' + stress.totalInstances + ' view lines',
    JSON.stringify({ allCount: filtered.allCount, exportCount: filtered.exportCount }));

  await page.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: stressDownloads });
  await page.eval("document.getElementById('btn-export-confirm').click()");
  let stressFile = null;
  for (let i = 0; i < 160; i++) {
    const names = readdirSync(stressDownloads).filter((n) => !n.endsWith('.crdownload'));
    if (names.length) { stressFile = join(stressDownloads, names[0]); break; }
    await sleep(250);
  }
  if (!stressFile) throw new Error('the grouped-line export never downloaded');
  await page.waitFor("!document.getElementById('btn-project-export-html').disabled", { timeoutMs: 15000 });
  const stressHtml = await readFile(stressFile, 'utf8');
  const embedded = stressHtml.match(/window\.__TD_HTML_EXPORT__ = \{ snapshot: "([^"]+)"/);
  const stressSnapshot = embedded ? JSON.parse(gunzipSync(Buffer.from(embedded[1], 'base64')).toString()) : null;
  const stressGraphs = stressSnapshot ? Object.entries(stressSnapshot.project.graphs) : [];
  const keptLabels = grouped.labels.filter(l => l !== GROUP_A).sort();
  const droppedEverywhere = stressGraphs.length === 121 && stressGraphs.every(([, graph]) => {
    const limits = graph.limits || {};
    const labels = Object.values(limits).map(d => d.label || '').sort();
    const states = graph.limitCheckedStates || {};
    return labels.length === keptLabels.length
      && labels.every((l, i) => l === keptLabels[i])
      && Object.keys(states).every(k => Object.prototype.hasOwnProperty.call(limits, k));
  });
  check('leaving out a grouped line removes it from every view in the exported file',
    !!embedded && droppedEverywhere
      && !(stressSnapshot.limits || []).some(line => (line.def && line.def.label) === GROUP_A),
    JSON.stringify({ graphs: stressGraphs.length, embedded: !!embedded, keptLabels }));
  const sourceKept = await page.eval(`(() => {
    const project = window.__labProject.project;
    const ids = (window.__stressGraphIds || []).slice();
    const stillHas = ids.every(id => {
      const limits = project.graphs[id] && project.graphs[id].limits;
      return !!limits && Object.values(limits).some(d => (d.label || '') === ${JSON.stringify(GROUP_A)});
    });
    ids.forEach(id => { delete project.graphs[id]; });
    window.__stressGraphIds = [];
    const records = window.__stressRecordIds || { euts: [], modes: [], tests: [] };
    records.tests.forEach(id => { if (project.tests) delete project.tests[id]; });
    records.modes.forEach(id => { if (project.modes) delete project.modes[id]; });
    records.euts.forEach(id => { if (project.euts) delete project.euts[id]; });
    window.__stressRecordIds = null;
    return { stillHas, remaining: Object.keys(project.graphs).filter(id => id.startsWith('stress_graph_')).length };
  })()`);
  check('the grouped export selection still leaves the source project untouched',
    sourceKept.stillHas && sourceKept.remaining === 0, JSON.stringify(sourceKept));

  check('the exported file raised no page errors', exported.errors.length === 0, JSON.stringify(exported.errors.slice(0, 3)));
  check('and loaded nothing from a server', exported.logs.filter((l) => /Failed to load|net::ERR/.test(l)).length === 0,
    JSON.stringify(exported.logs.slice(-3)));
} catch (err) {
  console.error('TEST ERROR:', (err && err.stack) || err);
  failures++;
} finally {
  await browser.close();
  await new Promise((ok) => server.close(ok));
  rmSync(downloads, { recursive: true, force: true });
  rmSync(stressDownloads, { recursive: true, force: true });
  console.log(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
