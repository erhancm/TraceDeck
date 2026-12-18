// End-to-end check that a real .TIL's *limit lines* can be imported through the import
// workspace, alongside traces, with a per-row type indicator and a type quick filter.
//
// The regression this guards: the workspace queued only objects of type 'trace', so a
// .TIL's lim_Current / Max_Limit objects never reached the picker and could not be
// imported at all — the file looked like it held a fraction of what it does.
//
//   node tests/e2e/import-limits.e2e.mjs
//
// It also guards two things that were deliberately changed after that: a limit line takes no
// destination tab — it lands in the Limit Lines panel of the tab on screen, while a staged
// import's destination governs its traces — and every row keeps the per-object preview (👁)
// the single-file .TIL dialog had.
//
// Serves the checkout over http (Chrome blocks a blob: worker on file://) and drives the
// real UI: the real file input, the type chips, the staging buttons and Import. Everything
// asserted comes from the running app's own state — the picker's rows, badges and chips,
// the staged rule text, and what lands in each graph afterwards — never from a fixture we
// wrote ourselves.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL';
const HTTP_PORT = Number(process.env.PORT || 8797);
const CDP_PORT = Number(process.env.CDP_PORT || 9391);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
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
      if (!file.startsWith(repo)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(file);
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

/** Puts real files into a real <input type="file"> and lets its change handler run. */
async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no file input for ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/**
 * Queues the fixture .TIL and opens its object list.
 *
 * Cards arrive folded and open on the Auto import tab, so the picker this suite drives is
 * two deliberate actions away: click the row, then the Manual import tab.
 */
async function queueFixture(page) {
  await setFileInput(page, '#import-ws-input', [join(repo, TIL)]);
  await page.waitFor(`!!document.querySelector('#iws-file-list .iws-file')`, { timeoutMs: 30000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-head').click()`);
  await page.waitFor(`!!document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]')`, { timeoutMs: 30000 });
  await page.eval(`(() => {
    const btn = document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]');
    if (!btn.classList.contains('iws-file-tab-active')) btn.click();
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-trace-list .iws-trace-row').length > 0`, { timeoutMs: 30000 });
}

const picker = `(() => {
  const rows = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'));
  const nameOf = (r) => r.querySelector('.iws-trace-name').textContent;
  return {
    total: rows.length,
    traces: rows.filter(r => r.querySelector('.til-badge.trace')).length,
    limits: rows.filter(r => r.querySelector('.til-badge.limit')).length,
    cf: rows.filter(r => r.querySelector('.til-badge.cf')).length,
    other: rows.filter(r => r.querySelector('.til-badge.other')).length,
    names: rows.map(nameOf),
    limitNames: rows.filter(r => r.querySelector('.til-badge.limit')).map(nameOf).sort(),
    inert: rows.filter(r => r.classList.contains('iws-row-inert')).length,
    disabledBoxes: rows.filter(r => r.querySelector('input[type=checkbox]').disabled).length,
  };
})()`;

const chips = `Array.from(document.querySelectorAll('#iws-type-filter .iws-type-chip')).map(b => b.textContent)`;
const activeChip = `(document.querySelector('#iws-type-filter .iws-type-chip-active') || {}).textContent || ''`;

/** Clicks the type chip whose label starts with `label`. */
async function clickChip(page, label) {
  const ok = await page.eval(`(() => {
    const btn = Array.from(document.querySelectorAll('#iws-type-filter .iws-type-chip'))
      .find(b => b.textContent.startsWith(${JSON.stringify(label)}));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!ok) throw new Error(`no "${label}" type chip`);
  await sleep(150);
}

const importedLimits = `Object.keys(window.limitDefinitions)
  .filter(k => k.startsWith('limit-imported-'))
  .map(k => window.limitDefinitions[k].label).sort()`;

const graphImportedLimits = (graphId) => `(() => {
  const g = window.__labProject.project.graphs[${JSON.stringify(graphId)}];
  if (!g) return null;
  return Object.keys(g.limits).filter(k => k.startsWith('limit-imported-')).map(k => g.limits[k].label).sort();
})()`;

const limitPanelRows = `Array.from(document.querySelectorAll('#all-limit-lines label'))
  .map(l => l.textContent.trim()).filter(t => t.length > 0)`;

/** What the real Chart.js instance is drawing (limit lines are datasets with order 1000). */
const chartLabels = `(() => {
  const canvas = document.getElementById('emcChart');
  const chart = (typeof Chart !== 'undefined' && Chart.getChart) ? Chart.getChart(canvas) : null;
  return chart ? chart.data.datasets.map(d => d.label) : null;
})()`;

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });

  // ---- 1. Queue the real .TIL through the real file input ----
  await queueFixture(page);

  const queued = await page.eval(picker);
  check('every object with data is listed, limits included',
    queued.total === 15 && queued.traces === 8 && queued.limits === 3 && queued.cf === 3 && queued.other === 1,
    JSON.stringify({ total: queued.total, traces: queued.traces, limits: queued.limits, cf: queued.cf, other: queued.other }));
  check('the limit rows are the file\'s limit objects',
    JSON.stringify(queued.limitNames) === JSON.stringify(['Max_Limit', 'lim_Current', 'lim_Margin']),
    JSON.stringify(queued.limitNames));
  check('every row carries a type badge',
    queued.traces + queued.limits + queued.cf + queued.other === queued.total);

  // ---- 2. What cannot be imported says so instead of being silently dropped ----
  check('cf/container objects are listed but not pickable',
    queued.inert === 4 && queued.disabledBoxes === 4,
    `inert=${queued.inert} disabled=${queued.disabledBoxes}`);

  const header = await page.eval(`document.querySelector('#iws-file-list .iws-file .iws-hint').textContent`);
  check('the file header counts kinds, not just traces',
    /8 traces/.test(header) && /3 limit lines/.test(header) && /4 not importable/.test(header), header);

  // ---- 3. The type quick filter ----
  const chipLabels = await page.eval(chips);
  check('the quick filter offers a bucket per kind, with counts',
    JSON.stringify(chipLabels) === JSON.stringify(['All (15)', 'Traces (8)', 'Limits (3)', 'Other (4)']),
    JSON.stringify(chipLabels));

  await clickChip(page, 'Limits');
  const onlyLimits = await page.eval(picker);
  check('filtering to Limits shows exactly the limit rows',
    onlyLimits.total === 3 && onlyLimits.limits === 3, JSON.stringify({ total: onlyLimits.total }));
  check('the active chip is the one clicked', (await page.eval(activeChip)).startsWith('Limits'), await page.eval(activeChip));

  await clickChip(page, 'Traces');
  const onlyTraces = await page.eval(picker);
  check('filtering to Traces hides the limits',
    onlyTraces.total === 8 && onlyTraces.limits === 0 && onlyTraces.traces === 8,
    JSON.stringify({ total: onlyTraces.total, limits: onlyTraces.limits }));

  await clickChip(page, 'Other');
  const onlyOther = await page.eval(picker);
  check('filtering to Other shows the non-importable objects', onlyOther.total === 4 && onlyOther.inert === 4);
  // Staging under this filter must import nothing (and must not import what the filter hides).
  await page.eval(`document.getElementById('iws-add-each').click()`);
  check('staging with nothing importable shown stages nothing',
    (await page.eval(`document.querySelectorAll('#iws-rule-list .iws-rule').length`)) === 0);

  // ---- 4. Import one limit line for real ----
  await clickChip(page, 'Limits');
  const pickedOne = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => r.querySelector('.iws-trace-name').textContent === 'lim_Current');
    if (!row) return false;
    row.click();
    return true;
  })()`);
  check('a single limit row can be picked', pickedOne);
  const pickCount = await page.eval(`document.getElementById('iws-pick-count').textContent`);
  check('the pick count follows the selection', /1 selected/.test(pickCount), pickCount);

  await page.click('#iws-add-each');
  const staged = await page.eval(`document.getElementById('iws-target-hint').textContent + ' | ' + document.getElementById('iws-commit').textContent`);
  check('the footer says what will land', /1 limit line/.test(staged) && /Import 1 limit line/.test(staged), staged);

  await page.click('#iws-commit');
  await sleep(600);

  const landed = await page.eval(importedLimits);
  check('the picked limit line is in the graph model',
    JSON.stringify(landed) === JSON.stringify(['lim_Current']), JSON.stringify(landed));
  check('no trace was imported by the limits-only import',
    (await page.eval(`window.__labProject.currentGraph.traces.length`)) === 0);

  const panel = await page.eval(limitPanelRows);
  check('the Limit Lines panel lists it', panel.includes('lim_Current'), JSON.stringify(panel));

  const drawn = await page.eval(chartLabels);
  check('the chart draws it', Array.isArray(drawn) && drawn.includes('lim_Current'), JSON.stringify(drawn));

  // ---- 5. Traces still import, and a merge keeps its limits ----
  await queueFixture(page);
  await clickChip(page, 'All');
  await page.click('#iws-pick-all');
  await page.click('#iws-add-merge'); // combine every picked trace; limits ride along
  const mergeStaged = await page.eval(`document.querySelector('#iws-rule-list .iws-rule-meta').textContent + ' | ' + document.getElementById('iws-commit').textContent`);
  check('a merge counts one envelope plus the limit lines',
    /1 trace \+ 3 limit lines/.test(mergeStaged) && /Import 1 trace \+ 3 limit lines/.test(mergeStaged), mergeStaged);

  await page.click('#iws-commit');
  await sleep(900);
  const tracesAfter = await page.eval(`window.__labProject.currentGraph.traces.length`);
  const limitsAfter = await page.eval(importedLimits);
  check('the merge landed one combined trace and the limits', tracesAfter === 1, `traces=${tracesAfter}`);
  check('the merge added the two limits it had not imported yet, and refreshed the third',
    JSON.stringify(limitsAfter) === JSON.stringify(['Max_Limit', 'lim_Current', 'lim_Margin']),
    JSON.stringify(limitsAfter));
  check('the combined trace is named, not blank',
    ((await page.eval(`(window.__labProject.currentGraph.traces[0] || {}).label || ''`)) || '').length > 0);

  // ---- 6. A limit line takes no destination tab: it lands in the tab on screen ----
  await page.click('.graph-tab-add'); // an empty view becomes the tab on screen
  await sleep(400);
  await page.click('.graph-tab-add'); // a second one, to stand in for a chosen destination
  await sleep(400);
  const targetTabId = await page.eval(`window.__labProject.project.currentGraphId`);
  await page.click('.graph-tab-add'); // what is on screen now is where the limits must land
  await sleep(400);
  const onScreenTabId = await page.eval(`window.__labProject.project.currentGraphId`);
  check('the two tabs are different', targetTabId !== onScreenTabId, `${targetTabId} vs ${onScreenTabId}`);

  await queueFixture(page);
  await clickChip(page, 'Limits');
  await page.click('#iws-pick-all');
  await page.click('#iws-add-each');

  const limitDestUI = await page.eval(`(() => ({
    selects: document.querySelectorAll('#iws-rule-list .iws-dest-select').length,
    hint: (document.querySelector('#iws-rule-list .iws-limit-dest') || {}).textContent || '',
  }))()`);
  check('a limits-only staged import is offered no destination tab',
    limitDestUI.selects === 0, JSON.stringify(limitDestUI));
  check('and the row says where the limits go instead',
    /Limit Lines panel/.test(limitDestUI.hint), limitDestUI.hint);

  const limitFooter = await page.eval(`document.getElementById('iws-target-hint').textContent`);
  check('the footer counts the limits apart from any tab destination',
    /3 limit lines → Limit Lines panel/.test(limitFooter), limitFooter);

  await page.click('#iws-commit');
  await sleep(600);

  const afterOnScreen = await page.eval(graphImportedLimits(onScreenTabId));
  const afterInTarget = await page.eval(graphImportedLimits(targetTabId));
  check('the staged limits land in the Limit Lines panel of the tab on screen',
    afterOnScreen.length === 3, JSON.stringify(afterOnScreen));
  check('and never in another tab',
    afterInTarget.length === 0, JSON.stringify(afterInTarget));
  check('the tab on screen is still the one shown',
    (await page.eval(`window.__labProject.project.currentGraphId`)) === onScreenTabId);

  // ---- 7. Traces still take the destination they are pointed at ----
  await page.click('.graph-tab-add');
  await sleep(400);
  const traceTargetId = await page.eval(`window.__labProject.project.currentGraphId`);
  await page.click('.graph-tab-add');
  await sleep(400);
  const traceOnScreenId = await page.eval(`window.__labProject.project.currentGraphId`);

  await queueFixture(page);
  await clickChip(page, 'Traces');
  await page.click('#iws-pick-all');
  await page.click('#iws-add-merge');
  const traceDestUI = await page.eval(`(() => ({
    selects: document.querySelectorAll('#iws-rule-list .iws-dest-select').length,
    label: (document.querySelector('#iws-rule-list .iws-landing-sub') || {}).textContent || '',
    limitHint: (document.querySelector('#iws-rule-list .iws-limit-dest') || {}).textContent || '',
  }))()`);
  check('a traces-only staged import still offers a destination tab',
    traceDestUI.selects === 1 && traceDestUI.label === 'this import lands in', JSON.stringify(traceDestUI));
  check('and carries no limit-line note', traceDestUI.limitHint === '', traceDestUI.limitHint);

  const traceDestSet = await page.eval(`(() => {
    const sel = document.querySelector('#iws-rule-list .iws-dest-select');
    const option = Array.from(sel.options).find(o => o.value === ${JSON.stringify(traceTargetId)});
    if (!option) return false;
    sel.value = option.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  check('the destination tab is offered in the dropdown', traceDestSet);
  await sleep(200);
  await page.click('#iws-commit');
  await sleep(700);

  const tracesInTarget = await page.eval(`window.__labProject.project.graphs[${JSON.stringify(traceTargetId)}].traces.length`);
  const tracesOnScreen = await page.eval(`window.__labProject.project.graphs[${JSON.stringify(traceOnScreenId)}].traces.length`);
  check('the trace lands in the tab it was pointed at', tracesInTarget === 1, `traces=${tracesInTarget}`);
  check('and not in the tab that happened to be on screen', tracesOnScreen === 0, `traces=${tracesOnScreen}`);

  // ---- 8. A mixed import: the traces travel, the limits stay in the panel on screen ----
  await page.click('.graph-tab-add');
  await sleep(400);
  const mixedTargetId = await page.eval(`window.__labProject.project.currentGraphId`);
  await page.click('.graph-tab-add');
  await sleep(400);
  const mixedOnScreenId = await page.eval(`window.__labProject.project.currentGraphId`);

  await queueFixture(page);
  await clickChip(page, 'All');
  await page.click('#iws-pick-all');
  await page.click('#iws-add-merge'); // one envelope plus the three limits
  const mixedUI = await page.eval(`(() => ({
    label: (document.querySelector('#iws-rule-list .iws-landing-sub') || {}).textContent || '',
    hint: (document.querySelector('#iws-rule-list .iws-limit-dest') || {}).textContent || '',
  }))()`);
  check('a mixed staged import says its destination governs the traces',
    mixedUI.label === 'traces land in', mixedUI.label);
  check('and says where its limits go',
    /3 limit lines → Limit Lines panel/.test(mixedUI.hint), mixedUI.hint);

  await page.eval(`(() => {
    const sel = document.querySelector('#iws-rule-list .iws-dest-select');
    const option = Array.from(sel.options).find(o => o.value === ${JSON.stringify(mixedTargetId)});
    sel.value = option.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(200);
  await page.click('#iws-commit');
  await sleep(900);

  const mixedTraces = await page.eval(`window.__labProject.project.graphs[${JSON.stringify(mixedTargetId)}].traces.length`);
  const mixedLimitsThere = await page.eval(graphImportedLimits(mixedTargetId));
  const mixedLimitsHere = await page.eval(graphImportedLimits(mixedOnScreenId));
  check('the merged envelope lands in the destination tab', mixedTraces === 1, `traces=${mixedTraces}`);
  check('its limits do not travel with it', JSON.stringify(mixedLimitsThere) === '[]', JSON.stringify(mixedLimitsThere));
  check('they land in the Limit Lines panel of the tab on screen',
    mixedLimitsHere.length === 3, JSON.stringify(mixedLimitsHere));
  check('which is the tab left on screen',
    (await page.eval(`window.__labProject.project.currentGraphId`)) === mixedOnScreenId);

  // ---- 9. Every row can be previewed before anything is imported ----
  await queueFixture(page);
  await clickChip(page, 'All');
  const pickCountBeforePreview = await page.eval(`document.getElementById('iws-pick-count').textContent`);

  const opened = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => r.querySelector('.iws-trace-name').textContent === 'lim_Current');
    const eye = row && row.querySelector('.iws-eye');
    if (!eye) return false;
    eye.click();
    return true;
  })()`);
  check('a limit row carries the preview button the old single-file dialog had', opened);

  const preview = await page.eval(`(() => {
    const overlay = document.getElementById('til-preview-overlay');
    const title = document.getElementById('til-preview-title');
    const canvas = document.querySelector('#til-preview-content canvas');
    let painted = 0;
    if (canvas) {
      const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 250 || d[i + 1] < 250 || d[i + 2] < 250) painted++;
    }
    return {
      visible: !!overlay && getComputedStyle(overlay).display !== 'none',
      title: title ? title.textContent : '',
      canvas: !!canvas,
      painted,
    };
  })()`);
  check('the preview draws the object rather than opening empty',
    preview.visible && preview.canvas && preview.painted > 200, JSON.stringify(preview));
  check('and names the object it is showing', /lim_Current/.test(preview.title), preview.title);
  check('previewing does not pick the row',
    (await page.eval(`document.getElementById('iws-pick-count').textContent`)) === pickCountBeforePreview);

  // ---- 9b. The chart shows the frequency and amplitude it was given ----
  const chart = await page.eval(`(() => {
    const c = document.querySelector('#til-preview-content canvas');
    return c ? {
      xAxis: c.dataset.xAxis, xUnit: c.dataset.xUnit, yUnit: c.dataset.yUnit,
      points: c.dataset.points, range: c.dataset.range,
      readout: (document.querySelector('.iws-preview-readout') || {}).textContent || '',
    } : null;
  })()`);
  check('the axes carry the object\'s own units, not a bare squiggle',
    !!chart && chart.xUnit === 'MHz' && chart.yUnit === 'dBuV' &&
    /MHz/.test(chart.readout) && /dBµV/.test(chart.readout), JSON.stringify(chart));
  check('the frequency axis is logarithmic', !!chart && chart.xAxis === 'log', JSON.stringify(chart));
  check('the chart plots every point the row reported',
    !!chart && chart.points === '4' && chart.range.split(',').length === 4, JSON.stringify(chart));

  const hover = await page.eval(`(() => {
    const c = document.querySelectorAll('#til-preview-content canvas')[1];
    if (!c) return null;
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new MouseEvent('mousemove', {
      clientX: r.left + r.width * 0.5, clientY: r.top + r.height * 0.5, bubbles: true,
    }));
    return (document.querySelector('.iws-preview-readout') || {}).textContent || '';
  })()`);
  check('hovering reads the frequency and amplitude at that point',
    !!hover && / MHz · /.test(hover) && / dBµV$/.test(hover), String(hover));

  // A trace: same axes, and a log frequency axis over a much wider sweep.
  await page.eval(`document.querySelector('#til-preview-close-btn').click()`);
  await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => r.querySelector('.iws-trace-name').textContent === 'raw_quickscan');
    if (row) row.querySelector('.iws-eye').click();
  })()`);
  const traceChart = await page.eval(`(() => {
    const c = document.querySelector('#til-preview-content canvas');
    return c ? { xAxis: c.dataset.xAxis, points: Number(c.dataset.points),
      readout: (document.querySelector('.iws-preview-readout') || {}).textContent || '' } : null;
  })()`);
  check('a trace previews on the same logarithmic frequency axis',
    !!traceChart && traceChart.xAxis === 'log' && traceChart.points > 1000, JSON.stringify(traceChart));
  check('and its range is fitted to the sweep it holds',
    !!traceChart && traceChart.readout.startsWith(traceChart.points + ' pts'), traceChart ? traceChart.readout : '');

  // Dynamic scaling, literally: the chart follows the window instead of keeping the size it
  // was opened at.
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const resized = await page.eval(`(() => {
    const c = document.querySelector('#til-preview-content canvas');
    return c ? {
      width: Math.round(c.getBoundingClientRect().width),
      expected: Math.max(360, Math.min(1100, Math.round(window.innerWidth * 0.8))),
      points: c.dataset.points, xAxis: c.dataset.xAxis,
    } : null;
  })()`);
  check('the chart rescales with the window, redrawn from the same data',
    !!resized && resized.width === resized.expected && resized.xAxis === 'log' && Number(resized.points) > 1000,
    JSON.stringify(resized));
  await page.cdp.send('Emulation.clearDeviceMetricsOverride');
  await sleep(300);

  await page.click('#til-preview-text-btn');
  const asText = await page.eval(`(document.querySelector('#til-preview-content pre') || {}).textContent || ''`);
  check('the Text tab lists the object\'s own points',
    /Freq\(MHz\)/.test(asText) && asText.split('\n').length > 4, asText.split('\n').slice(0, 2).join(' | '));

  await page.click('#til-preview-close-btn');
  check('closing hides the preview',
    (await page.eval(`getComputedStyle(document.getElementById('til-preview-overlay')).display`)) === 'none');

  // A non-importable row previews too — that is how one tells what a cf_ object is — and
  // opening a trace again afterwards must bring the Image tab back with it.
  const cfOpened = await page.eval(`(() => {
    const row = document.querySelector('#iws-trace-list .iws-trace-row.iws-row-inert');
    const eye = row && row.querySelector('.iws-eye');
    if (!eye) return false;
    eye.click();
    return true;
  })()`);
  const cfPreview = await page.eval(`(() => ({
    text: !!document.querySelector('#til-preview-content pre'),
    imageHidden: (() => { const b = document.getElementById('til-preview-image-btn'); return !b || b.style.display === 'none'; })(),
  }))()`);
  check('a non-importable object previews in text mode',
    cfOpened && cfPreview.text && cfPreview.imageHidden, JSON.stringify(cfPreview));

  await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => r.querySelector('.iws-trace-name').textContent === 'lim_Current');
    row.querySelector('.iws-eye').click();
  })()`);
  const reopened = await page.eval(`(() => ({
    image: (() => { const b = document.getElementById('til-preview-image-btn'); return !!b && b.style.display !== 'none'; })(),
    canvas: !!document.querySelector('#til-preview-content canvas'),
  }))()`);
  check('previewing a trace again brings the Image tab back',
    reopened.image && reopened.canvas, JSON.stringify(reopened));
  await page.click('#til-preview-close-btn');

  // ---- 10. No uncaught errors along the way ----
  check('the page raised no uncaught exceptions', page.errors.length === 0, page.errors.slice(0, 2).join(' | '));

  // Last, because it re-filters the picker: SHOT=<path> saves how the badges and the type
  // chips look, which is the part of this feature no assertion can show.
  if (process.env.SHOT) {
    await queueFixture(page);
    // The default headless viewport is small enough to cut the object list off, and the
    // badges on those rows are the point of the picture.
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    await clickChip(page, 'All');
    await page.screenshot(process.env.SHOT);
    console.log(`     screenshot: ${process.env.SHOT}`);
    await clickChip(page, 'Limits');
    const limitsShot = process.env.SHOT.replace(/\.png$/, '-limits.png');
    await page.screenshot(limitsShot);
    console.log(`     screenshot: ${limitsShot}`);

    // The restored 👁, open on a limit line: "can I still preview before importing" is the
    // one thing about this feature no assertion can show.
    await page.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
        .find(r => r.querySelector('.iws-trace-name').textContent === 'lim_Current');
      if (row) row.querySelector('.iws-eye').click();
    })()`);
    await sleep(500);
    const previewShot = process.env.SHOT.replace(/\.png$/, '-preview.png');
    await page.screenshot(previewShot);
    console.log(`     screenshot: ${previewShot}`);

    // A full sweep as well: 10 000 points over three decades is where the log axis and the
    // fitted ranges have to prove themselves.
    await page.eval(`(() => { const b = document.getElementById('til-preview-close-btn'); if (b) b.click(); })()`);
    await clickChip(page, 'All'); // the picker is still filtered to Limits from the shot above
    await page.eval(`(() => {
      const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
        .find(r => r.querySelector('.iws-trace-name').textContent === 'raw_quickscan');
      if (row) row.querySelector('.iws-eye').click();
    })()`);
    await sleep(600);
    const traceShot = process.env.SHOT.replace(/\.png$/, '-preview-trace.png');
    await page.screenshot(traceShot);
    console.log(`     screenshot: ${traceShot}`);

    // What the destination row looks like now, for both kinds of staged import: the
    // limits-only one has no dropdown, the traces-only one still does. confirm() is stubbed
    // because Clear queue asks before discarding.
    const shotStaged = async (suffix, chip, stageButton) => {
      await page.eval(`(() => { window.confirm = () => true; document.getElementById('iws-clear').click(); })()`);
      await queueFixture(page);
      await clickChip(page, chip);
      await page.click('#iws-pick-all');
      await page.click(stageButton);
      await sleep(300);
      const shot = process.env.SHOT.replace(/\.png$/, '-' + suffix + '.png');
      await page.screenshot(shot);
      console.log(`     screenshot: ${shot}`);
    };
    await page.eval(`document.getElementById('til-preview-close-btn').click()`);
    await sleep(200);
    await shotStaged('staged-limits', 'Limits', '#iws-add-each');
    await shotStaged('staged-traces', 'Traces', '#iws-add-merge');
  }
} catch (err) {
  failures++;
  console.error('FAIL harness error:', err.message);
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
