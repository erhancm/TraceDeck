// End-to-end check of the graph preview in the Import Workspace's Auto import tab.
//
// The regression this guards: an Auto-import chip staged on click. One click on a graph
// caption put the whole test — every trace and limit line of it — into "2 · Staged imports",
// sight unseen. A chip now opens a preview of that graph, and the graph reaches the staged
// imports only from the preview's own button.
//
//   node tests/e2e/import-graph-preview.e2e.mjs
//   BIG=1 node tests/e2e/import-graph-preview.e2e.mjs   # adds the 19 MB DO160D test
//
// Everything asserted is read out of the running app's own DOM: the chips the renderer
// built, the figure the preview drew from the real .TIL objects, the staged rows the real
// buttons produced. Serves the checkout over http because Chrome blocks a blob: worker on
// file://.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const FIXTURES = [
  join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'),
  join(repo, 'data/examples/03 - Sample A, Horizontal, 30-1000 MHz.TIL'),
];
// The owner's own DO160D test — the file we both look at when a graph is in question. Thirteen
// windows, twelve of them graphs (`QuickScan Peaks` is a table), 58 traces and 2 limit lines
// with data in them, 19 MB of parsing. Opt-in so the default run stays quick.
const BIG_FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const BIG_NAME = '20 - Radiated Emission TEST - DO160D.TIL';
const HTTP_PORT = Number(process.env.PORT || 8799);
const CDP_PORT = Number(process.env.CDP_PORT || 9393);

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

/** The counts iwsCountsText writes, pulled back out of a sentence. */
function countsIn(text) {
  const traces = /(\d+) traces?\b/.exec(text);
  const limits = /(\d+) limit lines?\b/.exec(text);
  return [(traces ? traces[1] : '0') + 't', (limits ? limits[1] : '0') + 'l'].join('+');
}

/** "7t+3l" as the number of objects it adds up to. */
function countsTotal(counts) {
  const m = /^(\d+)t\+(\d+)l$/.exec(counts);
  return m ? Number(m[1]) + Number(m[2]) : -1;
}

function startServer() {
  const server = createServer(async (req, res) => {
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

/** Opens the n-th queued card and waits for its Auto tab to hold its graph chips. */
const openCard = (index) => `(() => {
  const box = document.querySelectorAll('#iws-file-list .iws-file')[${index}];
  if (!box) return false;
  if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
  return true;
})()`;

/** What the Auto tab of the open card offers right now. */
const autoTabState = `(() => {
  const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
  if (!box) return null;
  const tabs = Array.from(box.querySelectorAll('.iws-file-tab'));
  const badge = (key) => {
    const t = tabs.find(x => x.dataset.tab === key);
    return t ? ((t.querySelector('.iws-file-tab-count') || {}).textContent || '0') : '0';
  };
  return {
    file: box.querySelector('.iws-file-name').textContent,
    chips: Array.from(box.querySelectorAll('.iws-graph-chip')).map(c => c.textContent),
    chipTitles: Array.from(box.querySelectorAll('.iws-graph-chip')).map(c => c.title),
    graphs: Number(badge('auto')),
    importable: Number(badge('manual')),
    note: (box.querySelector('.iws-graph-note') || {}).textContent || '',
  };
})()`;

/** The preview exactly as the browser has it: visibility, caption, figure, series, buttons. */
const previewState = `(() => {
  const overlay = document.getElementById('iws-graph-preview-overlay');
  const chart = document.getElementById('iws-graph-preview-chart');
  const figure = chart.querySelector('canvas.iws-gp-figure');
  const shot = chart.querySelector('canvas.iws-gp-shot');
  const canvas = figure || shot;
  const note = chart.querySelector('.iws-gp-shot-note');
  const boxRect = chart.getBoundingClientRect();
  const figRect = canvas ? canvas.getBoundingClientRect() : null;
  const add = document.getElementById('iws-graph-preview-add');
  const shotBtn = document.getElementById('iws-graph-preview-shot');
  const view = document.getElementById('iws-graph-preview-view');
  // What is actually painted, read back from the pixels rather than from the elements: ink for
  // "something was drawn", and the colours TILE's own render is made of — the cream legend
  // column, a red limit line, the dark blue trace mass.
  let ink = 0;
  let colors = 0;
  const tile = { cream: 0, red: 0, navy: 0, blue: 0, magenta: 0, green: 0, black: 0 };
  // Red ink read as a line rather than a dot: how many canvas columns inside the plot carry a
  // limit-line pixel, and how many pixels they hold. A limit drawn only at its breakpoints spans
  // a column or two; its staircase spans the band it covers. The legend column is left out, so
  // the red swatch there cannot stand in for the line.
  let redColumns = 0;
  let redInPlot = 0;
  // How many red lines one column of the plot carries, told apart by the height of the runs: a
  // limit line is *one* line, so a column holds one run — a staircase riser is a *taller* run,
  // not a second one. Two or more short runs in the same column is two lines drawn where the
  // graph has one, which is what painting every limit object of the file under every limit
  // caption did (the owner saw three: the standard's staircase, a Max_Limit and a margin curve).
  let redRuns = 0;
  let redPairs = 0;
  // The first column of the plot whose red ink spans a staircase riser, in measured-box columns.
  // The extent is taken rather than a single run: the -NdB copy of a limit line is dashed and
  // drawn over the same riser, which cuts the red run into pieces that never look tall. A limit
  // line that steps at the wrong frequency — the DO160D [H] graph's 100 MHz corner drawn where
  // TILE draws its own 108 MHz one — moves this column, and that is what the owner saw comparing
  // the figure with TILE's export.
  let redFirstRiser = -1;
  // Red ink in the bottom 45% of the measured box. A standard limit line is at the top of a
  // spectrum plot — fixture 01's sits at 40/47 dBµV on a 0–70 axis, and the box's own bottom
  // edge is the axis floor — while a lim_Margin curve, a limit object that graph does not
  // draw, sits down there. Ink here is a line the graph does not have.
  let redLow = 0;
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext('2d');
    const x0 = Math.round(canvas.width * 0.1);
    const y0 = Math.round(canvas.height * 0.15);
    const wide = Math.round(canvas.width * 0.7);
    const tall = Math.round(canvas.height * 0.65);
    const plot = ctx.getImageData(x0, y0, wide, tall).data;
    const hit = new Uint8Array(wide);
    const red = new Uint8Array(wide * tall);
    for (let i = 0; i < plot.length; i += 4) {
      const r = plot[i], g = plot[i + 1], b = plot[i + 2];
      if (r > 150 && r - g > 60 && r - b > 60 && g >= b) {
        const p = i / 4;
        red[p] = 1;
        hit[p % wide] = 1;
        redInPlot++;
        if (Math.floor(p / wide) > tall * 0.55) redLow++;
      }
    }
    for (let x = 0; x < wide; x++) {
      let runs = 0;
      let short = 0;
      let height = 0;
      let top = -1;
      let bottom = -1;
      for (let y = 0; y <= tall; y++) {
        const on = y < tall && red[y * wide + x] === 1;
        if (on) {
          if (top < 0) top = y;
          bottom = y;
          height++;
          continue;
        }
        if (height > 0) { runs++; if (height <= 8) short++; height = 0; }
      }
      if (runs > redRuns) redRuns = runs;
      if (runs >= 2 && short === runs) redPairs++;
      if (redFirstRiser < 0 && top >= 0 && bottom - top >= 60) redFirstRiser = x;
    }
    for (let x = 0; x < wide; x++) redColumns += hit[x];
  }
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext('2d');
    const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const seen = new Set();
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const lum = (r * 299 + g * 587 + b * 114) / 1000;
      if (lum < 200) ink++;
      if (seen.size < 5000) seen.add((r >> 4) + ',' + (g >> 4) + ',' + (b >> 4));
      // The cream of TILE's legend box is warm — white page is not, and the difference is the
      // red-over-blue margin the detector uses on the stored screenshots too.
      if (r > 240 && g > 235 && b > 225 && b < 250 && r - b >= 8) tile.cream++;
      else if (r > 150 && r - g > 60 && r - b > 60 && g >= b) tile.red++;
      else if (r < 40 && g < 40 && b > 90 && b < 150) tile.navy++;
      else if (b > 150 && b - r > 90 && b - g > 90) tile.blue++;
      else if (r > 150 && r - g > 60 && b - g > 60) tile.magenta++;
      else if (g > 90 && g - r > 40 && g - b > 40) tile.green++;
      else if (r < 30 && g < 30 && b < 30) tile.black++;
    }
    colors = seen.size;
  }
  return {
    open: overlay.classList.contains('active'),
    display: getComputedStyle(overlay).display,
    zIndex: getComputedStyle(overlay).zIndex,
    kind: figure ? 'drawn' : (shot ? 'stored' : 'none'),
    title: document.getElementById('iws-graph-preview-title').textContent,
    sub: document.getElementById('iws-graph-preview-sub').textContent,
    summary: document.getElementById('iws-graph-preview-summary').textContent,
    caveat: document.getElementById('iws-graph-preview-caveat').textContent,
    series: Array.from(document.querySelectorAll('#iws-graph-preview-legend .iws-gp-series-chip'))
      .map(c => c.textContent),
    seriesLabel: (document.querySelector('#iws-graph-preview-legend .iws-gp-series-label') || {}).textContent || '',
    setup: (document.getElementById('iws-graph-preview-setup') || {}).textContent || '',
    setupHidden: (() => { const el = document.getElementById('iws-graph-preview-setup'); return !el || getComputedStyle(el).display === 'none'; })(),
    hasChartSvg: !!chart.querySelector('svg'),
    canvasWidth: canvas ? canvas.width : 0,
    canvasHeight: canvas ? canvas.height : 0,
    canvasCssWidth: canvas ? Math.round(canvas.getBoundingClientRect().width) : 0,
    // The figure is shown as a page on a mat: it has to fit the box whole, caption included, and
    // it has to be centred on the room it does not fill.
    overflows: chart.scrollHeight > chart.clientHeight + 1 || chart.scrollWidth > chart.clientWidth + 1,
    noteBelowBox: note ? +(note.getBoundingClientRect().bottom - boxRect.bottom).toFixed(1) : 0,
    matLeft: figRect ? Math.round(figRect.left - boxRect.left) : -1,
    matRight: figRect ? Math.round(boxRect.right - figRect.right) : -1,
    ink,
    colors,
    tile,
    redColumns,
    redInPlot,
    redRuns,
    redPairs,
    redFirstRiser,
    redLow,
    note: note ? note.textContent : '',
    addDisabled: add.disabled,
    addLabel: add.textContent,
    shotShown: getComputedStyle(shotBtn).display !== 'none',
    viewShown: view ? getComputedStyle(view).display !== 'none' : false,
    viewLabel: view ? view.textContent : '',
  };
})()`;

const stagedState = `(() => ({
  rules: document.querySelectorAll('#iws-rule-list .iws-rule').length,
  meta: Array.from(document.querySelectorAll('#iws-rule-list .iws-rule-meta')).map(m => m.textContent),
  flashed: document.querySelectorAll('#iws-rule-list .iws-rule-flash').length,
  empty: !!document.querySelector('#iws-rule-list .iws-empty'),
  stageCount: (document.getElementById('iws-stage-count') || {}).textContent || '',
  commit: (document.getElementById('iws-commit') || {}).textContent || '',
}))()`;

const clickChip = (index) => `(() => {
  const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
  const chips = box ? box.querySelectorAll('.iws-graph-chip') : [];
  if (!chips[${index}]) return false;
  chips[${index}].click();
  return true;
})()`;

const server = await startServer();
let browser;
try {
  // A window the size of a real one, so the screenshots this test can take show the dialog as
  // a user would meet it rather than squeezed into the 800×600 default.
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);

  // ---- 1. Two real tests queued, the first one open on its Auto import tab ----
  await setFileInput(page, '#import-ws-input', FIXTURES);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 2`, { timeoutMs: 60000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 2`, { timeoutMs: 60000 });
  await page.eval(openCard(0));
  await sleep(500);

  const auto = await page.eval(autoTabState);
  check('the open card offers graph chips on its Auto tab',
    !!auto && auto.chips.length > 0,
    auto ? `${auto.chips.length} graph chips, ${auto.importable} importable objects` : 'no open card');
  check('a chip reads as a look, not as an import',
    auto.chips.every(c => c.includes('👁')) && auto.chipTitles.every(t => /Nothing is staged until/.test(t)),
    JSON.stringify(auto.chips.slice(0, 2)));

  // ---- 2. Clicking a graph previews it, and stages nothing ----
  check('clicking a graph chip can be done', await page.eval(clickChip(0)));
  // The figure is drawn synchronously, but the check waits for the canvas to have pixels rather
  // than for a fixed delay — the same rule the stored-picture crop needed.
  await page.waitFor(`(() => {
    const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeoutMs: 30000 });
  await sleep(300);
  const preview = await page.eval(previewState);
  if (process.env.SHOT) {
    await page.screenshot(process.env.SHOT);
    console.log(`     screenshot: ${process.env.SHOT}`);
  }
  const afterClick = await page.eval(stagedState);

  check('clicking a graph opens the preview instead of staging it',
    afterClick.rules === 0 && afterClick.empty,
    JSON.stringify({ rules: afterClick.rules, empty: afterClick.empty }));
  check('the preview is on screen, over the workspace dialog, and modal',
    preview.open && preview.display === 'flex' && Number(preview.zIndex) > 10000,
    JSON.stringify({ open: preview.open, display: preview.display, z: preview.zIndex }));
  check('the preview names the graph its chip named',
    preview.title.startsWith('📈 ') && auto.chips[0].includes(preview.title.slice(2).trim()),
    JSON.stringify({ chip: auto.chips[0], title: preview.title }));
  check('the preview says which file, and which of that file\'s graphs, it is showing',
    preview.sub.startsWith(auto.file)
      && (auto.graphs > 1 ? preview.sub.includes('graph 1 of ' + auto.graphs) : preview.sub === auto.file),
    JSON.stringify({ sub: preview.sub, graphs: auto.graphs }));

  // ---- 3. It draws the clicked graph in TILE's own style, at TILE's page size ----
  // The figure is this app's own drawing (the file's one screenshot is a button away), so the
  // checks are on the pixels: TILE's page size, the cream legend column, and enough ink for
  // curves. The axes are this graph's own stored ones (30 MHz – 1 GHz, Y to 70) — the same values
  // TILE's own render of this file is drawn on.
  check('the preview draws a figure of its own rather than a crop of the stored picture',
    preview.kind === 'drawn' && !preview.hasChartSvg,
    JSON.stringify({ kind: preview.kind, svg: preview.hasChartSvg }));
  check('the figure is drawn at TILE\'s own page size, 1600×1200',
    preview.canvasWidth === 1600 && preview.canvasHeight === 1200,
    JSON.stringify({ w: preview.canvasWidth, h: preview.canvasHeight }));
  // The fit measures the box it sits in, so a figure drawn before the dialog is on screen would
  // come out at the floor size — 120 px wide — instead of the room the dialog has.
  check('the figure is given the room the dialog has, not shrunk to its floor',
    preview.canvasCssWidth > 400,
    JSON.stringify({ cssWidth: preview.canvasCssWidth }));
  // The note is the figure's caption: it is part of the room the figure is fitted into, so a fit
  // taken before that text exists shows the figure whole and hides the caption behind a
  // scrollbar. The box must not scroll, and the caption must be inside it.
  check('the figure and its caption both fit the box, with nothing scrolled out of it',
    !preview.overflows && preview.noteBelowBox <= 0.5,
    JSON.stringify({ overflows: preview.overflows, noteBelowBox: preview.noteBelowBox }));
  // A page narrower than the box is centred on it: flush left, the mat to its right reads as
  // more of the figure, which is what "the preview is mostly empty space" looks like.
  check('the page is centred on the mat, not left against the box',
    preview.matLeft >= 0 && Math.abs(preview.matLeft - preview.matRight) <= 3,
    JSON.stringify({ left: preview.matLeft, right: preview.matRight }));
  check('the figure is painted, not blank, and carries curves',
    preview.ink > 2000 && preview.colors > 20,
    JSON.stringify({ ink: preview.ink, colors: preview.colors }));
  check('the legend column is the cream TILE paints it, at the box the record implies',
    preview.tile.cream > 20000,
    JSON.stringify(preview.tile));
  check('the curves are drawn in TILE\'s series colours',
    preview.tile.red + preview.tile.navy + preview.tile.blue + preview.tile.magenta
      + preview.tile.green > 1000,
    JSON.stringify(preview.tile));
  // Fixture 01's limit is the CISPR 11 Class B staircase: flat at 40 dBµV up to 230 MHz, 47 above
  // it. Drawn as a line it crosses 650 of the plot's 1120 columns; drawn only where its
  // breakpoints land — the bug this locks — it was a single column of step at the band edge.
  check('the limit line is a line across its band, not the step at its edge alone',
    preview.redColumns > 300 && preview.redInPlot > 300,
    JSON.stringify({ columns: preview.redColumns, pixels: preview.redInPlot, red: preview.tile.red }));
  // One line, not one line per limit object. Fixture 01's file holds three limit lines
  // (`lim_Current`, `Max_Limit`, `lim_Margin`) and the figure used to paint all three under the
  // single `Limit` caption, where TILE's own render of this graph has one: the standard's
  // staircase. Two of those are told apart by ink, and the third by where it sits — a limit line
  // at 40/47 dBµV is nowhere near the bottom of the plot, and the margin curve is.
  check('the figure draws the graph\'s one limit line, not a line per limit object the file holds',
    preview.redPairs < 20 && preview.redLow === 0,
    JSON.stringify({ runs: preview.redRuns, pairs: preview.redPairs, low: preview.redLow, red: preview.redInPlot }));
  check('and the note names the file\'s line that stands in, and says Add stages the file\'s three',
    /the file’s own “lim_Current” stands in for it/.test(preview.note)
      && /Add stages all 3 limit lines the file holds/.test(preview.note)
      && /1 limit line and 2 traces, drawn once each/.test(preview.note),
    JSON.stringify(preview.note));
  check('the note says the figure is this importer\'s drawing, and where its axes came from',
    /Drawn by this importer in TILE’s style/.test(preview.note)
      && /read from its record: 30\.00M – 1\.00G, Y to 70/.test(preview.note),
    JSON.stringify(preview.note));
  // The series list is the file's own, read from the window record: fixture 01's single graph
  // stores a limit series, the suspects and the two result sets.
  check('a graph whose record has no line under its title claims none', preview.setupHidden,
    JSON.stringify(preview.setup));
  check('the series this graph draws are the file\'s, in legend order',
    JSON.stringify(preview.series) === JSON.stringify(['Limit', 'Suspects', 'Result QP', 'Result PK'])
      && /Series this graph draws/.test(preview.seriesLabel),
    JSON.stringify({ series: preview.series, label: preview.seriesLabel }));
  // The summary counts what Add stages — this graph's own Display Data selection, not the
  // whole test. Fixture 01's single graph draws cal_QP and cal_quickscan (its Max_Top entry is
  // not one of the file's importable objects), against 16 importable objects in the file.
  // The summary counts what Add stages: this graph's own Display Data selection — cal_QP and
  // cal_quickscan, whose Max_Top entry is not one of the file's importable objects — plus the
  // limit lines it draws. Its limit entry is one this document does not resolve, so the file's
  // own limit lines stand in for it (the behaviour every import had before membership was read);
  // the traces, which is what this change is about, are this graph's alone.
  const summaryCounts = countsIn(preview.summary);
  check('the summary states what Add would stage, and that nothing is staged yet',
    /^Adds /.test(preview.summary) && /Nothing is staged until you press Add/.test(preview.summary)
      && summaryCounts === '2t+3l',
    JSON.stringify({ summary: preview.summary.split('\n')[0], counts: summaryCounts, importable: auto.importable }));
  check('and that is this graph\'s own selection, not the whole test',
    countsTotal(summaryCounts) < auto.importable,
    JSON.stringify({ staged: summaryCounts, importable: auto.importable }));
  check('the caveat names the graph\'s own Display Data list as the source of the selection',
    /these are the objects this graph’s own Display Data list names/i.test(preview.caveat)
      && /Manual import tab/.test(preview.caveat),
    JSON.stringify(preview.caveat));
  check('the chip says how many objects this graph draws, not how many the test holds',
    auto.chipTitles[0].includes('this graph draws 3 objects'),
    JSON.stringify(auto.chipTitles[0].slice(0, 120)));
  check('the Add button is offered and enabled when there is data to stage',
    !preview.addDisabled && /Add to staged imports/.test(preview.addLabel),
    JSON.stringify({ disabled: preview.addDisabled, label: preview.addLabel }));

  // ---- 3b. TILE's own render is one button away, and is still the file's own pixels ----
  check('the toggle is offered for a file that stores a picture, and names what it shows',
    preview.viewShown && preview.viewLabel === '🖼 TILE’s own render',
    JSON.stringify({ shown: preview.viewShown, label: preview.viewLabel }));
  await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
  await page.waitFor(`(() => {
    const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-shot');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeoutMs: 30000 });
  await sleep(200);
  const storedView = await page.eval(previewState);
  check('the toggle shows the graph pane cut out of the stored screenshot',
    storedView.kind === 'stored' && storedView.canvasWidth < 2560 && storedView.canvasHeight < 1357
      && storedView.canvasWidth > 2560 * 0.25 && storedView.ink > 2000,
    JSON.stringify({ kind: storedView.kind, w: storedView.canvasWidth, h: storedView.canvasHeight, ink: storedView.ink }));
  check('and says that is what it is',
    /cut out of the picture this \.TIL stores of itself/.test(storedView.note),
    JSON.stringify(storedView.note));
  // The stored picture is a window, not a page, so its aspect is its own: it is fitted to the box
  // the same way the drawn figure is, and no note of its own may be pushed out of sight.
  check('the stored pane is fitted and centred in the box as well',
    !storedView.overflows && storedView.noteBelowBox <= 0.5
      && Math.abs(storedView.matLeft - storedView.matRight) <= 3,
    JSON.stringify({ overflows: storedView.overflows, noteBelowBox: storedView.noteBelowBox,
      left: storedView.matLeft, right: storedView.matRight }));
  check('the toggle names the way back to the drawn figure',
    storedView.viewLabel === '✏️ Drawn figure',
    JSON.stringify(storedView.viewLabel));
  await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
  await sleep(200);
  const backToDrawn = await page.eval(previewState);
  check('switching back redraws this app\'s figure for the same graph',
    backToDrawn.kind === 'drawn' && backToDrawn.canvasWidth === 1600 && backToDrawn.tile.cream > 20000,
    JSON.stringify({ kind: backToDrawn.kind, w: backToDrawn.canvasWidth, cream: backToDrawn.tile.cream }));

  // ---- 3c. The figure can be written to a file, larger than the box shows it ----
  // The dialog draws TILE's page at 1600×1200; a figure meant to be printed wants more pixels
  // than a dialog box needs. The export control offers a size and draws *the same figure* at it —
  // the axes, the boxes and the curves of the preview, rendered again rather than a bigger copy
  // of the canvas on screen.
  const saveControl = `(() => {
    const select = document.getElementById('iws-graph-preview-scale');
    const button = document.getElementById('iws-graph-preview-save');
    const label = document.getElementById('iws-graph-preview-scale-label');
    return {
      scale: select ? select.value : '',
      sizes: select ? Array.from(select.options).map(o => o.value) : [],
      disabled: button ? button.disabled : true,
      selectDisabled: select ? select.disabled : true,
      label: button ? button.textContent : '',
      title: button ? button.title : '',
      sizeLabelShown: label ? getComputedStyle(label).display !== 'none' : false,
    };
  })()`;
  // What the button does when pressed: the app hands the browser a blob to save. A headless run
  // has nowhere to put it, so the anchor it writes the file through is read instead — the blob
  // URL it carries *is* the file, and reading it back is the pixels that would land on disk.
  const clickSaveAndRead = `(async () => {
    const original = HTMLAnchorElement.prototype.click;
    window.__saved = null;
    HTMLAnchorElement.prototype.click = function () {
      window.__saved = { name: this.download, href: this.href };
    };
    document.getElementById('iws-graph-preview-save').click();
    for (let i = 0; i < 160 && !window.__saved; i++) await new Promise(r => setTimeout(r, 50));
    const rec = window.__saved;
    const flash = document.getElementById('iws-graph-preview-save').textContent;
    HTMLAnchorElement.prototype.click = original;
    if (!rec) return { saved: false, flash };
    const blob = await (await fetch(rec.href)).blob();
    const bitmap = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bitmap.width;
    c.height = bitmap.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let ink = 0;
    let cream = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if ((r * 299 + g * 587 + b * 114) / 1000 < 200) ink++;
      if (r > 240 && g > 235 && b > 225 && b < 250 && r - b >= 8) cream++;
    }
    const live = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
    return { saved: true, flash, name: rec.name, type: blob.type, size: blob.size,
      w: bitmap.width, h: bitmap.height, ink, cream,
      liveWidth: live ? live.width : 0, liveHeight: live ? live.height : 0 };
  })()`;

  const drawnSaveControl = await page.eval(saveControl);
  check('the preview offers to write the figure it shows to a file',
    !drawnSaveControl.disabled && drawnSaveControl.label === '⬇ Save image',
    JSON.stringify(drawnSaveControl));
  check('the size is picked before saving, and the default is a high-resolution one',
    drawnSaveControl.scale === '3' && drawnSaveControl.sizes.join(',') === '3,2,4,1'
      && /4800 × 3600/.test(drawnSaveControl.title),
    JSON.stringify({ scale: drawnSaveControl.scale, sizes: drawnSaveControl.sizes, title: drawnSaveControl.title }));

  const drawnSave = await page.eval(clickSaveAndRead);
  const savedGraphName = backToDrawn.title.replace(/^📈\s*/, '').trim();
  check('saving writes a PNG of the figure, at the size the picker names',
    drawnSave.saved && drawnSave.type === 'image/png' && drawnSave.w === 4800 && drawnSave.h === 3600,
    JSON.stringify({ w: drawnSave.w, h: drawnSave.h, type: drawnSave.type, bytes: drawnSave.size }));
  check('the saved file is named for the file, the graph and how it was drawn',
    drawnSave.saved && drawnSave.name.endsWith('.png') && drawnSave.name.includes(savedGraphName)
      && /TILE style x3\)\.png$/.test(drawnSave.name),
    JSON.stringify(drawnSave.name));
  check('the button says the file was written',
    drawnSave.flash === '✓ Saved',
    JSON.stringify(drawnSave.flash));
  // Same page, three times the size: everything the figure paints covers about nine times the
  // pixels. The console prints both counts, so a figure that came out blank or half-drawn is
  // visible in the numbers rather than hidden behind the ratio.
  const inkRatio = drawnSave.ink / backToDrawn.ink;
  const creamRatio = drawnSave.cream / backToDrawn.tile.cream;
  check('the export is the same page drawn at 3×, not a different figure',
    inkRatio > 7 && inkRatio < 11 && creamRatio > 7.5 && creamRatio < 10.5,
    JSON.stringify({ inkRatio: +inkRatio.toFixed(2), creamRatio: +creamRatio.toFixed(2),
      ink: drawnSave.ink, wasInk: backToDrawn.ink }));
  check('saving does not disturb the figure on screen',
    drawnSave.liveWidth === 1600 && drawnSave.liveHeight === 1200,
    JSON.stringify({ w: drawnSave.liveWidth, h: drawnSave.liveHeight }));

  // TILE's own render is a picture the file stores: written at the resolution it was stored at,
  // because there are no more pixels to draw from.
  await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
  await page.waitFor(`(() => {
    const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-shot');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeoutMs: 30000 });
  await sleep(200);
  const storedSaveControl = await page.eval(saveControl);
  check('the size picker belongs to the figure this app draws, and says so on TILE\'s render',
    storedSaveControl.selectDisabled && !storedSaveControl.disabled && !storedSaveControl.sizeLabelShown
      && !drawnSaveControl.selectDisabled,
    JSON.stringify(storedSaveControl));
  const storedSave = await page.eval(clickSaveAndRead);
  check('TILE\'s own render is saved at the resolution the file stores, not enlarged',
    storedSave.saved && storedSave.w === storedView.canvasWidth && storedSave.h === storedView.canvasHeight
      && /TILE render\)\.png$/.test(storedSave.name),
    JSON.stringify({ w: storedSave.w, h: storedSave.h, was: storedView.canvasWidth + '×' + storedView.canvasHeight,
      name: storedSave.name }));
  await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
  await sleep(200);

  // ---- 4. Closing the preview is not staging it ----
  await page.eval(`document.getElementById('iws-graph-preview-close').click()`);
  await sleep(400);
  const closed = await page.eval(previewState);
  const afterClose = await page.eval(stagedState);
  check('closing the preview leaves the staged imports empty',
    !closed.open && closed.display === 'none' && afterClose.rules === 0,
    JSON.stringify({ open: closed.open, rules: afterClose.rules }));
  check('the card that opened it is still open behind the preview',
    (await page.eval(autoTabState)).chips.length === auto.chips.length);

  // ---- 5. Escape closes it too, without staging ----
  await page.eval(clickChip(0));
  await sleep(400);
  await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  check('Escape closes the preview and stages nothing',
    !(await page.eval(previewState)).open && (await page.eval(stagedState)).rules === 0);

  // ---- 6. Click-away closes it as well ----
  await page.eval(clickChip(0));
  await sleep(400);
  await page.eval(`document.getElementById('iws-graph-preview-overlay').click()`);
  await sleep(300);
  check('clicking the backdrop closes the preview and stages nothing',
    !(await page.eval(previewState)).open && (await page.eval(stagedState)).rules === 0);

  // ---- 7. The option to add it to the staging area lives in the preview ----
  await page.eval(clickChip(0));
  await sleep(400);
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await sleep(600);
  const afterAdd = await page.eval(previewState);
  const staged = await page.eval(stagedState);
  check('Add puts the previewed graph into the staged imports, and closes the preview',
    staged.rules === 1 && !afterAdd.open && !staged.empty,
    JSON.stringify({ rules: staged.rules, open: afterAdd.open }));
  check('the staged row names the graph it came from, out of the file\'s own caption',
    staged.meta[0].includes('📈 ' + preview.title.slice(2).trim()) && staged.meta[0].includes('→'),
    JSON.stringify(staged.meta[0].slice(0, 150)));
  check('the staged row counts exactly what the preview said it would',
    countsIn(staged.meta[0]) === countsIn(preview.summary),
    JSON.stringify({ preview: countsIn(preview.summary), staged: countsIn(staged.meta[0]) }));
  check('the staged row is highlighted where it landed, so Add has a visible answer',
    staged.flashed === 1, JSON.stringify({ flashed: staged.flashed }));
  check('the workspace counts the staged import and offers to import it',
    /1 staged/.test(staged.stageCount) && /1 staged import/.test(staged.commit) && /traces/.test(staged.commit),
    JSON.stringify({ stageCount: staged.stageCount, commit: staged.commit }));

  // ---- 8. The second queued file previews its own graphs, not the first one's ----
  await page.eval(openCard(1));
  await sleep(500);
  const secondAuto = await page.eval(autoTabState);
  await page.eval(clickChip(0));
  await sleep(600);
  const secondPreview = await page.eval(previewState);
  check('a graph of the second queued file previews that file',
    secondPreview.open && secondPreview.sub.startsWith(secondAuto.file) && secondAuto.file !== auto.file,
    JSON.stringify({ sub: secondPreview.sub, file: secondAuto.file }));
  check('previewing a second file stages nothing on its own',
    (await page.eval(stagedState)).rules === 1,
    JSON.stringify(await page.eval(stagedState)));

  // ---- 9. Removing the previewed file takes its preview with it ----
  await page.eval(`document.getElementById('iws-graph-preview-close').click()`);
  await sleep(200);
  await page.eval(clickChip(0));
  await sleep(400);
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
    box.querySelector('.iws-icon-btn').click();
  })()`);
  await sleep(400);
  check('removing a file while its graph is previewed closes the preview with it',
    !(await page.eval(previewState)).open,
    JSON.stringify(await page.eval(previewState)));

  // ---- 10. Closing the workspace closes the preview too ----
  await page.eval(openCard(0));
  await sleep(400);
  await page.eval(clickChip(0));
  await sleep(400);
  await page.eval(`document.getElementById('iws-close').click()`);
  await sleep(400);
  check('closing the workspace closes the preview with it',
    !(await page.eval(previewState)).open
      && !(await page.eval(`document.getElementById('import-ws-overlay').classList.contains('active')`)));

  // ---- 11. The DO160D test: one stored picture, twelve named series lists ----
  if (process.env.BIG) {
    const rulesBefore = (await page.eval(stagedState)).rules;
    await page.eval(`document.getElementById('btn-import-traces').click()`);
    await sleep(400);
    await setFileInput(page, '#import-ws-input', [BIG_FIXTURE]);
    // The card of the file under test, opened; `find` is the index it sits at in the queue.
    const bigCard = (open) => `(() => {
      const boxes = Array.from(document.querySelectorAll('#iws-file-list .iws-file'));
      const i = boxes.findIndex(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(BIG_NAME)});
      ${open ? `if (i >= 0 && !boxes[i].classList.contains('iws-file-expanded')) boxes[i].querySelector('.iws-file-head').click();` : ''}
      return i;
    })()`;
    await page.waitFor(`${bigCard(false)} >= 0`, { timeoutMs: 60000 });
    await page.waitFor(`!/parsing/.test((document.querySelectorAll('#iws-file-list .iws-file')[${bigCard(false)}].querySelector('.iws-hint') || {}).textContent || '')`, { timeoutMs: 240000 });
    const bigIndex = await page.eval(bigCard(true));
    check('the DO160D test is queued among the others', bigIndex >= 0, `card ${bigIndex}`);
    await sleep(600);
    // The date TILE prints for this test: its first object stamp is 2026-06-04 08:32:50 UTC,
    // which is 10:32:50 on the clock in the screenshot the file stores of itself.
    const bigFacts = await page.eval(`Array.from(document.querySelectorAll('#iws-file-list .iws-file.iws-file-expanded .iws-fact')).map(e => e.textContent)`);
    const bigDateLabel = await page.eval(`new Date('2026-06-04T08:32:50.000Z').toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })`);
    check('the file card carries the date the test was performed, read from the profile',
      bigFacts.includes('Test date: ' + bigDateLabel),
      JSON.stringify({ facts: bigFacts.slice(0, 3), expected: bigDateLabel }));
    const bigAuto = await page.eval(autoTabState);
    check('a twelve-graph test lists one chip per graph, under the file\'s own captions',
      bigAuto.graphs === 12 && bigAuto.chips.length === 12 && bigAuto.chips.every(c => c.startsWith('📈 ')),
      JSON.stringify({ graphs: bigAuto.graphs, chips: bigAuto.chips.slice(0, 2) }));

    // The last chip is "[H] Notch1" — a notch window with a limit line and three sweeps, and the
    // graph the limit-line work was done against.
    check('its chips are the file\'s own graph windows, in the record\'s order',
      bigAuto.chips[11] === '📈 DO160D Radiated emissions [H] Notch1 👁',
      JSON.stringify(bigAuto.chips));
    await page.eval(clickChip(11));
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0;
    })()`, { timeoutMs: 60000 });
    await sleep(300);
    const bigPreview = await page.eval(previewState);
    if (process.env.BIG_SHOT) {
      await page.screenshot(process.env.BIG_SHOT);
      console.log(`     screenshot: ${process.env.BIG_SHOT}`);
    }
    check('any one of the twelve previews under its own caption, and says which it is',
      bigAuto.chips[11].includes(bigPreview.title.slice(2).trim()) && bigPreview.sub.includes('graph 12 of 12'),
      JSON.stringify({ chip: bigAuto.chips[11], title: bigPreview.title, sub: bigPreview.sub }));
    check('every one of the twelve gets a figure of its own — no stored picture needed',
      bigPreview.kind === 'drawn' && bigPreview.canvasWidth === 1600 && bigPreview.canvasHeight === 1200
        && bigPreview.ink > 20000 && bigPreview.tile.cream > 20000,
      JSON.stringify({ kind: bigPreview.kind, w: bigPreview.canvasWidth, ink: bigPreview.ink, cream: bigPreview.tile.cream }));
    check('that figure is drawn to this graph\'s own stored axes, named in TILE\'s units',
      /read from its record/.test(bigPreview.note)
        && /Axes, boxes and legend are this graph’s own Graph Setup values/.test(bigPreview.note)
        && /\d+\.\d\d[MG] – \d+\.\d\d[GM]/.test(bigPreview.note),
      JSON.stringify(bigPreview.note));
    check('and the curves are the objects this graph draws, said out loud',
      /the objects this graph’s own Display Data list names/.test(bigPreview.note)
        && /\d+ traces?, drawn once each/.test(bigPreview.note),
      JSON.stringify(bigPreview.note));
    check('a twelve-graph test is no longer eleven graphs without a figure',
      bigPreview.tile.navy > 2000 && bigPreview.tile.red > 100,
      JSON.stringify(bigPreview.tile));
    // This graph's limit is `lim_DO160D_catH`, the Cat H staircase defined from 2 MHz to 6 GHz
    // and drawn on a 90 – 160 MHz axis: clipped at the frame, it still runs the width of the
    // plot, where the breakpoint-only figure had two short vertical stubs and nothing between.
    check('and its limit line runs the band the graph covers',
      bigPreview.redColumns > 300 && bigPreview.redInPlot > 300,
      JSON.stringify({ columns: bigPreview.redColumns, pixels: bigPreview.redInPlot, red: bigPreview.tile.red }));
    // The notch windows of this file are the ones whose Display Data list *does* resolve its
    // limit (`lim_DO160D_catH`), so nothing stands in for anything here — the opposite of the
    // CISPR 14 examples earlier in this run, whose graph names a limit the document cannot
    // resolve. Both are the file's own answer; this is the one that says so.
    check('this file\'s notch graphs resolve their own limit, and the preview does not pretend otherwise',
      !/does not name/.test(bigPreview.note) && !/does not name/.test(bigPreview.caveat),
      JSON.stringify({ note: bigPreview.note, caveat: bigPreview.caveat }));
    // The stored picture is still one per file, and the dialog still says so — on the view that
    // shows it, rather than as a caveat on every graph.
    await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-shot');
      return !!c && c.width > 0 && c.height > 0;
    })()`, { timeoutMs: 60000 });
    await sleep(300);
    const bigStored = await page.eval(previewState);
    check('the picture is the graph pane cut out of the stored screenshot',
      bigStored.kind === 'stored' && bigStored.canvasWidth > 600 && bigStored.canvasHeight > 400
        && bigStored.ink > 20000 && bigStored.colors > 100,
      JSON.stringify({ kind: bigStored.kind, w: bigStored.canvasWidth, h: bigStored.canvasHeight, ink: bigStored.ink }));
    check('one stored picture for twelve graphs is said out loud, not passed off as this graph',
      /A \.TIL stores one picture, of the graph window TILE had open/.test(bigStored.note)
        && /the other 11 have no picture of their own here/.test(bigStored.note)
        && /title bar at the top of the picture names the graph it shows/.test(bigStored.note),
      JSON.stringify(bigStored.note));
    await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
    await sleep(300);
    check('the preview shows the graph\'s own setup line — the polarisation', /Line 1: (Horizontal|Vertical) polarization/.test(bigPreview.setup),
      JSON.stringify(bigPreview.setup));
    check('and that line belongs to the graph that was clicked, not to the file',
      bigPreview.setup.includes('Line 1: Horizontal polarization') === bigPreview.title.includes('[H]'),
      JSON.stringify({ title: bigPreview.title, setup: bigPreview.setup }));
    check('each of the twelve names its own series, read from its own record',
      bigPreview.series.length === 2
        && JSON.stringify(bigPreview.series) === JSON.stringify(['Limit', 'Emission']),
      JSON.stringify(bigPreview.series));
    check('the caveat names the graph\'s own selection, and where to pick anything else',
      /Display Data list names/.test(bigPreview.caveat) && /Manual import tab/.test(bigPreview.caveat)
        // The file's whole pool is quoted too, so the two numbers can be told apart: what this
        // graph adds is smaller than what the test holds.
        && countsTotal(countsIn(bigPreview.summary)) < bigAuto.importable,
      JSON.stringify({ caveat: bigPreview.caveat, summary: bigPreview.summary, importable: bigAuto.importable }));

    await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
    await sleep(900);
    const bigStaged = await page.eval(stagedState);
    check('Add on a multi-graph test stages this graph, exactly as the preview said',
      bigStaged.rules === rulesBefore + 1 && countsIn(bigStaged.meta[bigStaged.rules - 1]) === countsIn(bigPreview.summary)
        && bigStaged.meta[bigStaged.rules - 1].includes('📈 ' + bigPreview.title.slice(2).trim()),
      JSON.stringify({ before: rulesBefore, after: bigStaged.rules, row: bigStaged.meta[bigStaged.rules - 1].slice(0, 120) }));

    // The regression this whole test exists for, at the level the user meets it: a graph of a
    // multi-graph test used to arrive holding every importable object of the file. The last chip
    // is "[H] Notch1", whose own selection is three sweeps — commit, and the traces must grow by
    // three, not by the test's fifty-odd objects. (The fixture 01 graph staged earlier in this
    // run lands in the same tab, so the check is on the difference.)
    const beforeCommit = await page.eval(`window.__labProject.currentGraph.traces.length`);
    await page.click('#iws-commit');
    await sleep(1500);
    const committed = await page.eval(`(() => ({
      traces: window.__labProject.currentGraph.traces.length,
      labels: window.__labProject.currentGraph.traces.map(t => t.label),
      graphName: window.__labProject.currentGraph.name,
    }))()`);
    const added = committed.labels.slice(beforeCommit);
    const sweeps = added.filter(l => /^cal_peak_/.test(l));
    // The file holds 58 traces with data and this window draws three of them. Were the graph
    // staged from the file-wide pool — what every import did before — this would be 58.
    check('committing that graph adds its three sweeps, not the test\'s fifty-odd objects',
      sweeps.length === 3 && committed.traces === beforeCommit + added.length,
      JSON.stringify({ before: beforeCommit, after: committed.traces, sweeps }));
    check('and they are the sweeps this window draws, from the notch band it covers',
      JSON.stringify(sweeps.map(l => l.replace('cal_peak_', '')).sort())
        === JSON.stringify(['B1A_H', 'B1B_H', 'B1C_H']),
      JSON.stringify(sweeps));
  }

  // ---- 12. The base [H] graph of the DO160D test: the limit line its own record draws ----
  // The window's Display Data list carries two limit entries — `Limit` and `Limit -2dB` — whose
  // handles the document's own name table does not hold (they are the custom limit lines TILE
  // resolves from its registry). The file does hold
  // both lines, and their names carry the captions' dB markers, so `resolveWindowMembers` names
  // them from the captions and the figure draws *those*: `lim_DO160_CatH_QTP` and its -2 dB copy.
  // Before that, the figure drew a different limit line of the same document — the DO160D CSV
  // staircase, which corners at 100 MHz where this graph's own line corners at 108 — and stamped
  // it out once per caption on top of it. This is the graph the owner compared with TILE's own
  // export, so it is the graph this is pinned on.
  if (process.env.BIG) {
    await page.eval(`document.getElementById('btn-import-traces').click()`);
    await sleep(400);
    await setFileInput(page, '#import-ws-input', [BIG_FIXTURE]);
    await page.waitFor(`(() => {
      const boxes = Array.from(document.querySelectorAll('#iws-file-list .iws-file'));
      const i = boxes.findIndex(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(BIG_NAME)});
      if (i < 0) return false;
      if (!boxes[i].classList.contains('iws-file-expanded')) boxes[i].querySelector('.iws-file-head').click();
      return boxes[i].querySelectorAll('.iws-graph-chip').length > 0;
    })()`, { timeoutMs: 240000 });
    await sleep(400);
    await page.eval(clickChip(0));
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0
        && /\\[H\\]$/.test(document.getElementById('iws-graph-preview-title').textContent);
    })()`, { timeoutMs: 60000 });
    await sleep(300);
    const basePreview = await page.eval(previewState);
    check('the base [H] graph previews under its own caption and its own series list',
      basePreview.kind === 'drawn' && /DO160D Radiated emissions \[H\]$/.test(basePreview.title)
        && JSON.stringify(basePreview.series) === JSON.stringify(['Limit', 'Limit -2dB', 'Emission']),
      JSON.stringify({ title: basePreview.title, series: basePreview.series }));
    // Two captions, two lines, and the *file's* two: the Cat H QTP staircase and the -2 dB copy
    // stored beside it — not the DO160D CSV line, and not the F/G one. The F/G staircase used to
    // be painted as a second red line a couple of dB under this one too: 573 of the plot's
    // columns carried two short red runs where the graph has one.
    check('its two limit captions draw the two lines the file holds for it, one line each',
      basePreview.redPairs < 50,
      JSON.stringify({ runs: basePreview.redRuns, pairs: basePreview.redPairs, red: basePreview.redInPlot }));
    check('and the note names them as the lines this window\'s own captions match',
      /the file’s own “lim_DO160_CatH_QTP” and “lim_DO160_CatH_QTP-2dB”/.test(basePreview.note)
        && /matched to the captions this window stores/.test(basePreview.note)
        && /2 limit lines and 14 traces/.test(basePreview.note)
        && !/lim_DO160D_catH|lim_DO160F/.test(basePreview.note),
      JSON.stringify(basePreview.note));
    // The pixel-level answer to "you chose the wrong limit line": this graph's own line steps at
    // 108 MHz, where the CSV one steps at 100. The plot is 1120 columns wide from 30 MHz to
    // 6 GHz and the measured box starts at column 160, so 100 MHz lands near box column 255 and
    // 108 MHz near 271 — the first tall red run of the figure moves with it, and the window below
    // excludes the wrong corner with room for a pixel of antialiasing on either side.
    check('its limit line steps where TILE\'s does — the 108 MHz corner, not the 100 MHz one',
      basePreview.redFirstRiser >= 264 && basePreview.redFirstRiser <= 280,
      JSON.stringify({ riserColumn: basePreview.redFirstRiser, runs: basePreview.redRuns }));
    // Chip 6 is the base [V] window — the one whose two axis ends are written in *different*
    // units: `2` with an MHz enum, `6` with a GHz one, which TILE prints `2.00M … 6.00G` on its
    // own render of that window (the owner's export of it in the shared folder). Read as two MHz
    // ends the axis is a 2–6 MHz one, and the figure then draws the first thousandth of the
    // sweep: a flat noise floor where this graph has the whole emission mass and limit staircase.
    await page.eval(clickChip(6));
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0
        && /\\[V\\]$/.test(document.getElementById('iws-graph-preview-title').textContent);
    })()`, { timeoutMs: 60000 });
    await sleep(300);
    const vPreview = await page.eval(previewState);
    check('the [V] window\'s axis is read in the units its record writes the two ends in',
      /2\.00M – 6\.00G/.test(vPreview.note) && vPreview.tile.navy > 20000 && vPreview.tile.red > 500,
      JSON.stringify({ note: vPreview.note.slice(0, 150), navy: vPreview.tile.navy, red: vPreview.tile.red }));
    await page.eval(`document.getElementById('iws-close').click()`);
    await sleep(300);
  }
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
