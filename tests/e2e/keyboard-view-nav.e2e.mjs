// End-to-end check that the view switcher can be driven from the keyboard: the graph tabs
// expose tab semantics and arrow/Enter/Space keys, and the Tests card's "Coverage…" shortcut
// activates on Enter. Both were pointer-only before.
//
//   node tests/e2e/keyboard-view-nav.e2e.mjs
//   PORT=8830 CDP_PORT=9430 node tests/e2e/keyboard-view-nav.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8830);
const CDP_PORT = Number(process.env.CDP_PORT || 9430);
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
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(150);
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

  await page.eval(`(() => {
    function makeGraph(id, name, testId, viewKind) {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.testId = testId;
      g.viewKind = viewKind;
      const freqs = [];
      const amps = [];
      for (let i = 0; i <= 300; i++) {
        const f = 30 * Math.pow(1000 / 30, i / 300);
        freqs.push(f);
        amps.push(35 + 4 * Math.sin(i / 19));
      }
      g.traces = [{ id: id + '-t', label: name + ' emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
      projectState.project.graphs[id] = g;
    }
    const p = LDV.normalizeProjectShape({
      name: 'Keyboard nav', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const test = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated test', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000,
    });
    makeGraph('g1', 'Horizontal view', test.id, 'horizontal');
    makeGraph('g2', 'Vertical view', test.id, 'vertical');
    LDV.addRun(p, test.id, {
      views: { horizontal: 'g1', vertical: 'g2' }, date: '2026-10-26T10:11:08.000Z',
    });
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    renderTabBar();
    tgRender();
    updateProjectDisplay();
    return true;
  })()`);
  await page.waitFor(`emcChart && emcChart.data`, { timeoutMs: 8000 });

  const tabs = await page.eval(`Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab')).map(t => ({
    id: t.dataset.graphId,
    role: t.getAttribute('role'),
    selected: t.getAttribute('aria-selected'),
    tabIndex: t.tabIndex,
    label: t.getAttribute('aria-label'),
  }))`);
  check('the tab strip is labelled as a tab list', await page.eval(
    `document.getElementById('graph-tab-bar').getAttribute('role') === 'tablist'`,
  ));
  check('both views render as tabs', tabs.length === 2, JSON.stringify(tabs));
  check('the active tab is selected and in the tab order', tabs[0].role === 'tab'
    && tabs[0].selected === 'true' && tabs[0].tabIndex === 0 && !!tabs[0].label, JSON.stringify(tabs[0]));
  check('the inactive tab has a roving tabindex', tabs[1].role === 'tab'
    && tabs[1].selected === 'false' && tabs[1].tabIndex === -1, JSON.stringify(tabs[1]));

  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab.active').focus(); true`);
  check('the active tab takes focus', await page.eval(
    `document.activeElement === document.querySelector('#graph-tab-bar .graph-tab.active')`,
  ));
  await press(page, 'ArrowRight', 'ArrowRight', 39);
  const afterArrow = await page.eval(`(() => ({
    current: projectState.project.currentGraphId,
    focused: document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.graphId : null,
    selected: Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab')).filter(t => t.getAttribute('aria-selected') === 'true').map(t => t.dataset.graphId),
  }))()`);
  check('Right arrow switches to the next view and keeps focus on its tab',
    afterArrow.current === 'g2' && afterArrow.focused === 'g2' && afterArrow.selected.join(',') === 'g2',
    JSON.stringify(afterArrow));

  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="g1"]').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  const afterEnter = await page.eval(`(() => ({
    current: projectState.project.currentGraphId,
    focused: document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.graphId : null,
  }))()`);
  check('Enter activates a focused tab', afterEnter.current === 'g1' && afterEnter.focused === 'g1', JSON.stringify(afterEnter));

  await page.eval(`document.querySelector('#graph-tab-bar .graph-tab[data-graph-id="g2"]').focus(); true`);
  await press(page, ' ', 'Space', 32);
  check('Space activates a focused tab', await page.eval(
    `projectState.project.currentGraphId === 'g2' && document.activeElement.dataset.graphId === 'g2'`,
  ));

  await page.eval(`document.getElementById('tg-coverage-open').focus(); true`);
  await press(page, 'Enter', 'Enter', 13);
  const coverage = await page.eval(`(() => ({
    open: !!tgUi.coverageOpen,
    cardVisible: !document.getElementById('tg-coverage-card').hidden,
  }))()`);
  check('Enter opens Coverage from the Tests card shortcut',
    coverage.open && coverage.cardVisible, JSON.stringify(coverage));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll keyboard view navigation checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
