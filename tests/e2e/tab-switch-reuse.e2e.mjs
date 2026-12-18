// View switches and repeated panel renders reuse the DOM instead of rebuilding it.
//
// A tab click used to tear down and recreate every tab node (plus its listeners), force a
// synchronous overflow measurement and re-parse the Tests card / context strip / import
// selects even when their markup had not changed. This pins the reuse:
//   1. Clicking a view tab keeps the same tab nodes and just moves active/aria/tabIndex.
//   2. To keyboard arrow navigation keeps them too.
//   3. A switch closes an open overflow dropdown.
//   4. The bar still rebuilds (new nodes, new labels) when the visible set or a label changes.
//   5. Re-rendering with unchanged state skips rewriting the Tests card markup, the status
//      pill spans and the staged-import selects, while a real state change still repaints.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/tab-switch-reuse.e2e.mjs
//   PORT=8895 CDP_PORT=9495 node tests/e2e/tab-switch-reuse.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8895);
const CDP_PORT = Number(process.env.CDP_PORT || 9495);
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
      if (path.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not mocked"}'); return; }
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

const tabState = `(() => {
  const tabs = [...document.querySelectorAll('#graph-tab-bar .graph-tab')];
  return {
    ids: tabs.map(t => t.dataset.graphId),
    active: tabs.filter(t => t.classList.contains('active')).map(t => t.dataset.graphId),
    selected: tabs.map(t => t.getAttribute('aria-selected')),
    tabIndex: tabs.map(t => t.tabIndex),
    current: projectState.project.currentGraphId,
    sameNodes: Array.isArray(window.__tabRefs) && tabs.length === window.__tabRefs.length
      && tabs.every((t, i) => t === window.__tabRefs[i]),
    overflow: document.getElementById('graph-tab-bar-wrapper').classList.contains('has-overflow'),
    overflowTrue: (() => { const b = document.getElementById('graph-tab-bar'); return b.scrollWidth > b.clientWidth; })(),
    dropdownOpen: document.getElementById('tab-overflow-dropdown').classList.contains('visible'),
  };
})()`;

let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1100,900'] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1200 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof LDV !== 'undefined' && typeof deserializeProject === 'function'`, { timeoutMs: 20000 });

  // Fourteen views: plenty to overflow the 1100px bar, so the dropdown/scroll state is live.
  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Tab reuse', currentGraphId: 'view-0', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    for (let v = 0; v < 14; v++) {
      const g = LDV.createGraphShape('view-' + v, 'View ' + v, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: 'tr-' + v, label: 'Trace ' + v, borderColor: '#2563eb', hidden: false,
        freqs: [30, 100, 1000], amps: [40, 45, 35] }];
      p.graphs[g.id] = g;
    }
    p.currentGraphId = 'view-0';
    projectState.project = p;
    tgResetForProject();
    loadGraphIntoUI('view-0');
    renderTabBar();
    tgRender();
    updateProjectDisplay();
    return true;
  })()`);
  await sleep(500);

  let st = await page.eval(`(() => {
    window.__tabRefs = [...document.querySelectorAll('#graph-tab-bar .graph-tab')];
    return ${tabState};
  })()`);
  check('14 tabs overflow the bar before any switch', st.ids.length === 14 && st.overflow && st.overflowTrue, JSON.stringify({ n: st.ids.length, overflow: st.overflow }));

  // ---- 1. A plain tab click moves the active marker on the SAME nodes ----
  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-2"]').click()`);
  await sleep(150);
  st = await page.eval(tabState);
  check('clicking view-2 switches to view-2', st.current === 'view-2', st.current);
  check('the tab nodes are the same objects after the switch', st.sameNodes);
  check('only view-2 is active, selected and tabbable',
    st.active.join(',') === 'view-2'
    && st.selected.filter((v) => v === 'true').length === 1
    && st.selected[st.ids.indexOf('view-2')] === 'true'
    && st.tabIndex[st.ids.indexOf('view-2')] === 0
    && st.tabIndex.filter((v) => v === 0).length === 1,
    JSON.stringify({ active: st.active, selected: st.selected, tabIndex: st.tabIndex }));
  check('overflow state is re-checked and still matches the bar', st.overflow === st.overflowTrue, JSON.stringify({ overflow: st.overflow, actual: st.overflowTrue }));

  // ---- 2. Keyboard arrow navigation keeps the nodes too ----
  await page.eval(`(() => {
    const tab = document.querySelector('#graph-tab-bar .graph-tab.active');
    tab.focus();
    tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    return true;
  })()`);
  await sleep(150);
  st = await page.eval(tabState);
  check('ArrowRight on the active tab opens the next view', st.current === 'view-3', st.current);
  check('keyboard switching keeps the same tab nodes', st.sameNodes);
  check('the new active tab is focused and tabbable',
    st.active.join(',') === 'view-3' && st.tabIndex[st.ids.indexOf('view-3')] === 0 && st.tabIndex.filter((v) => v === 0).length === 1,
    JSON.stringify({ active: st.active, tabIndex: st.tabIndex }));

  // ---- 3. An open overflow dropdown closes on a switch ----
  await page.eval(`document.querySelector('.graph-tab-count').click()`);
  await sleep(120);
  check('the overflow dropdown opens from the view counter', await page.eval(`document.getElementById('tab-overflow-dropdown').classList.contains('visible')`));
  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-5"]').click()`);
  await sleep(150);
  st = await page.eval(tabState);
  check('switching closes the overflow dropdown', !st.dropdownOpen, JSON.stringify({ dropdownOpen: st.dropdownOpen }));
  check('the switch from the bar still reused the nodes', st.sameNodes && st.current === 'view-5', st.current);

  // ---- 4a. A label change forces a rebuild so the bar cannot show a stale name ----
  await page.eval(`(() => {
    projectState.project.graphs['view-1'].name = 'Renamed view';
    document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-1"]').click();
    return true;
  })()`);
  await sleep(150);
  const rebuild = await page.eval(`(() => {
    const tabs = [...document.querySelectorAll('#graph-tab-bar .graph-tab')];
    const tab = tabs.find(t => t.dataset.graphId === 'view-1');
    return {
      current: projectState.project.currentGraphId,
      replaced: tabs.some((t, i) => t !== window.__tabRefs[i]),
      label: tab ? tab.querySelector('.tab-label').textContent : null,
      active: tab ? tab.classList.contains('active') : false,
    };
  })()`);
  check('a renamed view rebuilds the bar with the new label and active state',
    rebuild.current === 'view-1' && rebuild.replaced && rebuild.label === 'Renamed view' && rebuild.active,
    JSON.stringify(rebuild));

  // ---- 4b. Adding a view rebuilds too (the visible set changed) ----
  await page.eval(`window.__tabRefs = [...document.querySelectorAll('#graph-tab-bar .graph-tab')]; document.querySelector('.graph-tab-add').click();`);
  await sleep(400);
  const added = await page.eval(`(() => {
    const tabs = [...document.querySelectorAll('#graph-tab-bar .graph-tab')];
    return { n: tabs.length, replaced: tabs.length !== window.__tabRefs.length || tabs.some((t, i) => t !== window.__tabRefs[i]) };
  })()`);
  check('adding a view rebuilds the bar with the new view', added.n === 15 && added.replaced, JSON.stringify(added));
  await sleep(300);

  // ---- 5. Repeated renders skip unchanged panel markup, but real changes repaint ----
  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="view-0"]').click()`);
  await sleep(200);
  const memo = await page.eval(`(() => {
    tgRender();
    const card = {
      summaryFirst: document.getElementById('tg-summary').firstChild,
      pillSpan: document.querySelector('#tg-status-pill .tg-pill-full'),
      testOption: document.querySelector('#iws-org-test option'),
      summaryText: document.getElementById('tg-summary').textContent,
    };
    window.__memoRefs = card;
    tgRender();
    const same = {
      summary: document.getElementById('tg-summary').firstChild === card.summaryFirst,
      pill: document.querySelector('#tg-status-pill .tg-pill-full') === card.pillSpan,
      option: document.querySelector('#iws-org-test option') === card.testOption,
    };
    // A real state change must still repaint the card and the staged-import target list.
    const e = LDV.addEut(projectState.project, { name: 'Memo EUT', serial: '' });
    const m = LDV.addMode(projectState.project, e.id, { name: 'Mode A' });
    const t = LDV.addTest(projectState.project, { eutId: e.id, modeId: m.id, name: 'Memo Test', category: 'radiated', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, detector: 'QP', expectedPols: ['H', 'V'] });
    tgResetForProject();
    tgRender();
    const after = {
      summaryText: document.getElementById('tg-summary').textContent,
      testOptions: [...document.querySelectorAll('#iws-org-test option')].map(o => o.textContent),
      testCount: Object.keys(projectState.project.tests).length,
    };
    return { same, before: card.summaryText, after };
  })()`);
  check('an unchanged re-render keeps the same summary child node', memo.same.summary, JSON.stringify(memo.same));
  check('an unchanged re-render keeps the same status pill span', memo.same.pill, JSON.stringify(memo.same));
  check('an unchanged re-render keeps the same staged-import option node', memo.same.option, JSON.stringify(memo.same));
  check('a new test still repaints the summary and the import target options',
    memo.after.testCount === 1 && memo.after.summaryText !== memo.before
    && memo.after.testOptions.some((txt) => txt.includes('Memo Test')),
    JSON.stringify(memo.after));

  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
