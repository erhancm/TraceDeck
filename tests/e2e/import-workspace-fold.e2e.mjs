// End-to-end check of the folded source-file queue in the Import Workspace.
//
// The regression this guards: every queued file used to render its whole card — identity
// chips, captions, graph chips, preview button and, for the shown file, the full trace
// picker. Loading a batch of tests therefore turned the left pane into a column of open
// cards, and the queue as a whole could not be read. Files now fold to one summary row each.
//
//   node tests/e2e/import-workspace-fold.e2e.mjs
//
// Everything asserted comes from the running app's own DOM: card heights as laid out by
// the browser, the classes the renderer sets, and the picker/rule state the real buttons
// drive. Serves the checkout over http because Chrome blocks a blob: worker on file://.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
// Six real tests: enough that the difference between folded and unfolded is a layout fact
// rather than a rounding error.
const FIXTURES = [
  '01 - Sample A, Vertical, 30-1000 MHz.TIL',
  '02 - Sample A, Vertical, 30-1000 MHz.TIL',
  '03 - Sample A, Horizontal, 30-1000 MHz.TIL',
  '04 - Sample B, Horizontal, 30-1000 MHz.TIL',
  '05 - Sample B, Vertical, 30-1000 MHz.TIL',
  '06 - Sample B, Vertical, 30-1000 MHz.TIL',
].map(n => join(repo, 'data/examples', n));
// A file the queue does not hold yet: adding it must be an addition, not a re-pick of one
// of the six (which the workspace folds into the row already there). The owner's own DO160D
// test — the file the import work is verified against.
const SEVENTH = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const HTTP_PORT = Number(process.env.PORT || 8798);
const CDP_PORT = Number(process.env.CDP_PORT || 9392);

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

/** Every card's state and laid-out height, straight from the browser. */
const cardState = `Array.from(document.querySelectorAll('#iws-file-list .iws-file')).map(box => {
  const head = box.querySelector('.iws-file-head');
  const r = box.getBoundingClientRect();
  return {
    name: box.querySelector('.iws-file-name').textContent,
    expanded: box.classList.contains('iws-file-expanded'),
    collapsed: box.classList.contains('iws-file-collapsed'),
    height: Math.round(r.height),
    headHeight: Math.round(head.getBoundingClientRect().height),
    pickers: box.querySelectorAll('#iws-trace-list').length,
    traceRows: box.querySelectorAll('.iws-trace-row').length,
    facts: box.querySelectorAll('.iws-facts .iws-fact').length,
    tabs: Array.from(box.querySelectorAll('.iws-file-tab')).map(t => t.dataset.tab + (t.classList.contains('iws-file-tab-active') ? '*' : '')),
    panel: (box.querySelector('.iws-file-panel') || {}).dataset ? box.querySelector('.iws-file-panel').dataset.tab : null,
    graphChips: box.querySelectorAll('.iws-graph-chip').length,
    rowText: head.textContent,
    chevron: !!head.querySelector('.iws-file-toggle'),
    ariaExpanded: head.getAttribute('aria-expanded'),
  };
})`;

const openCard = (name) => `(() => {
  const box = Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
    .find(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(name)});
  if (!box) return false;
  if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
  return true;
})()`;

const clickTab = (tab) => `(() => {
  const btn = document.querySelector('#iws-file-list .iws-file-expanded .iws-file-tab[data-tab=' + ${JSON.stringify(JSON.stringify(tab))} + ']');
  if (!btn) return false;
  btn.click();
  return true;
})()`;

const clickCard = (name) => `(() => {
  const box = Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
    .find(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(name)});
  if (!box) return false;
  box.querySelector('.iws-file-head').click();
  return true;
})()`;

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);

  // ---- 1. Load a batch of six real tests through the real file input ----
  await setFileInput(page, '#import-ws-input', FIXTURES);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 6`, { timeoutMs: 60000 });
  // Folded cards read "parsing…" until their file is parsed; wait for the counts, which is
  // what a folded row shows once there is something to stage.
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 6`, { timeoutMs: 60000 });

  const cards = await page.eval(cardState);
  const folded = cards.filter(c => c.collapsed);

  check('six queued tests produce six cards',
    cards.length === 6, `${cards.length} cards`);
  check('every queued card arrives folded — nothing opens itself',
    cards.every(c => c.collapsed && !c.expanded),
    JSON.stringify(cards.map(c => [c.name.slice(0, 2), c.expanded ? 'open' : 'folded'])));
  check('a folded queue builds no picker, no facts and no tabs',
    cards.every(c => c.pickers === 0 && c.traceRows === 0 && c.facts === 0 && c.tabs.length === 0),
    JSON.stringify(cards.map(c => ({ rows: c.traceRows, tabs: c.tabs.length }))));

  // ---- 2. The fold is what buys the vertical space ----
  await page.eval(openCard(cards[2].name));
  await sleep(300);
  const openCardState = (await page.eval(cardState)).find(c => c.name === cards[2].name);
  const openH = openCardState.height;
  const maxFolded = Math.max(...folded.map(c => c.height));
  const total = folded.reduce((n, c) => n + c.height, 0) + openH;
  check('a folded card is a single row, an order of magnitude shorter than an open one',
    maxFolded < 60 && openH > 5 * maxFolded,
    `open ${openH}px, tallest folded ${maxFolded}px`);
  check('the whole six-test queue fits in less space than three open cards',
    total < 3 * openH, `queue ${total}px vs one open card ${openH}px`);
  // The Auto tab is a list of graphs, not a trace picker: opening a card must not put the
  // object list back on screen under another name.
  check('a card opened on Auto is a graph list, not a picker in disguise',
    openH < 350 && openCardState.pickers === 0 && openCardState.graphChips > 0,
    `open ${openH}px, pickers ${openCardState.pickers}, graph chips ${openCardState.graphChips}`);

  // ---- 3. A folded row is still identifiable, and says how to open it ----
  check('every folded row still names its file and counts its objects',
    folded.every(c => /\.TIL$/.test(c.name) && /trace/.test(c.rowText)),
    JSON.stringify(folded.map(c => c.rowText).slice(0, 2)));
  check('every card shows its fold control and reports its state',
    cards.every(c => c.chevron) && folded.every(c => c.ariaExpanded === 'false'),
    JSON.stringify(cards.map(c => c.ariaExpanded)));

  // ---- 3b. The open card separates the graphs from the objects ----
  const auto = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    const active = box.querySelector('.iws-file-tab-active');
    return {
      tabs: Array.from(box.querySelectorAll('.iws-file-tab')).map(t => t.dataset.tab),
      labels: Array.from(box.querySelectorAll('.iws-file-tab')).map(t => t.textContent.trim()),
      active: active ? active.dataset.tab : null,
      panel: box.querySelector('.iws-file-panel').dataset.tab,
      chips: box.querySelectorAll('.iws-graph-chip').length,
      heading: (box.querySelector('.iws-panel-head') || {}).textContent || '',
      pickerInPanel: box.querySelectorAll('.iws-file-panel[data-tab=auto] #iws-trace-list').length,
    };
  })()`);
  check('the card offers exactly the two tabs, graphs first',
    JSON.stringify(auto.tabs) === JSON.stringify(['auto', 'manual'])
      && auto.labels[0].includes('Auto import') && auto.labels[1].includes('Manual import'),
    JSON.stringify(auto.labels));
  check('a card opens on the Auto import tab',
    auto.active === 'auto' && auto.panel === 'auto', JSON.stringify({ active: auto.active, panel: auto.panel }));
  check('the Auto tab holds the graph list and no object picker',
    auto.chips > 0 && auto.pickerInPanel === 0 && /Graphs in this file/.test(auto.heading),
    JSON.stringify({ chips: auto.chips, picker: auto.pickerInPanel, heading: auto.heading }));

  check('clicking the Manual import tab can be done', await page.eval(clickTab('manual')));
  await sleep(300);
  const manual = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    return {
      active: box.querySelector('.iws-file-tab-active').dataset.tab,
      panel: box.querySelector('.iws-file-panel').dataset.tab,
      graphChips: box.querySelectorAll('.iws-file-panel[data-tab=manual] .iws-graph-chip').length,
      rows: box.querySelectorAll('.iws-file-panel[data-tab=manual] .iws-trace-row').length,
      filters: box.querySelectorAll('.iws-file-panel[data-tab=manual] #iws-trace-filter').length,
      panels: box.querySelectorAll('.iws-file-panel').length,
    };
  })()`);
  check('the Manual tab holds the objects, and the graphs are gone from it',
    manual.active === 'manual' && manual.panel === 'manual'
      && manual.rows > 0 && manual.filters === 1 && manual.graphChips === 0 && manual.panels === 1,
    JSON.stringify(manual));
  check('opening a second card starts on Auto again, not on the last tab used',
    await page.eval(`(() => { const b = Array.from(document.querySelectorAll('#iws-file-list .iws-file')).find(x => !x.classList.contains('iws-file-expanded')); b.querySelector('.iws-file-head').click(); return true; })()`));
  await sleep(300);
  const second = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file-expanded');
    return { active: box.querySelector('.iws-file-tab-active').dataset.tab, chips: box.querySelectorAll('.iws-graph-chip').length };
  })()`);
  check('the card just opened shows its graphs on the Auto tab',
    second.active === 'auto' && second.chips > 0, JSON.stringify(second));

  // ---- 4. Opening a folded card folds the open one; closing leaves none open ----
  const third = cards[2].name;
  await page.eval(clickCard(third));
  await sleep(300);
  await page.eval(clickTab('manual'));
  await sleep(300);
  let now = await page.eval(cardState);
  check('clicking a folded card opens it and folds the previous one',
    now.filter(c => c.expanded).length === 1
      && now.find(c => c.expanded).name === third
      && now.reduce((n, c) => n + c.pickers, 0) === 1,
    JSON.stringify(now.map(c => [c.name.slice(0, 2), c.expanded ? 'open' : 'folded'])));
  check('the opened card shows that test\'s identity and its picker',
    now.find(c => c.expanded).facts > 0 && now.find(c => c.expanded).traceRows > 0,
    JSON.stringify({ facts: now.find(c => c.expanded).facts, rows: now.find(c => c.expanded).traceRows }));

  await page.eval(clickCard(third));
  await sleep(300);
  now = await page.eval(cardState);
  check('clicking the open card folds it, leaving the whole queue as rows',
    now.every(c => c.collapsed) && now.reduce((n, c) => n + c.pickers, 0) === 0,
    JSON.stringify(now.map(c => c.expanded)));

  // ---- 5. A folded queue still stages: the fold is not a mode ----
  await page.eval(clickCard(now[1].name));
  await sleep(300);
  await page.eval(clickTab('manual'));
  await sleep(300);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(400);
  const staged = await page.eval(`(() => ({
    rules: document.querySelectorAll('#iws-rule-list .iws-rule').length,
    meta: (document.querySelector('#iws-rule-list .iws-rule-meta') || {}).textContent || '',
    expanded: document.querySelectorAll('#iws-file-list .iws-file-expanded').length,
  }))()`);
  check('staging from an opened card works while the other five stay folded',
    staged.rules === 1 && staged.expanded === 1, JSON.stringify(staged));
  check('the staged import names the file it came from',
    staged.meta.includes(now[1].name.slice(0, 2)), JSON.stringify(staged.meta));

  // ---- 6. Files arriving later stay folded, and a removed file leaves nothing behind ----
  await setFileInput(page, '#import-ws-input', [SEVENTH]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 7`, { timeoutMs: 60000 });
  await sleep(500);
  const before = await page.eval(cardState);
  check('a seventh queued file lands folded, not spread open',
    before.length === 7 && before.filter(c => c.expanded).length === 1 && before[6].collapsed === true,
    JSON.stringify(before.map(c => c.expanded)));

  const removed = await page.eval(`(() => {
    const box = Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
      .filter(b => b.classList.contains('iws-file-expanded'))[0];
    const name = box.querySelector('.iws-file-name').textContent;
    box.querySelector('.iws-icon-btn').click();
    return name;
  })()`);
  await sleep(400);
  const after = await page.eval(cardState);
  check('removing a file drops its card and touches no other',
    after.length === before.length - 1
      && !after.some(c => c.name === removed)
      && after.every(c => c.collapsed || c.expanded),
    `${before.length} → ${after.length}, removed ${removed}`);
  check('the queue left behind is still folded',
    after.every(c => c.collapsed) && after.reduce((n, c) => n + c.pickers, 0) === 0,
    JSON.stringify(after.map(c => c.expanded)));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
