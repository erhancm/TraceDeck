// Mobile touch walkthrough of the Tests card at 390px: every control must be a
// finger-sized tap target (>=24x24, WCAG 2.5.8) and the page must not scroll
// sideways.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-tests-card.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8978);
const CDP_PORT = Number(process.env.CDP_PORT || 9578);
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

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => {
    const mk = (id, name, amp) => {
      const g = LDV.createGraphShape(id, name, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
      g.traces = [{ id: id + '-t', label: 'Trace ' + id, borderColor: '#2563eb', hidden: false, freqs: [100, 200], amps: [amp, amp + 5] }];
      return g;
    };
    const p = LDV.normalizeProjectShape({ name: 'Mobile tests card walkthrough', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true });
    p.graphs.g1 = mk('g1', 'Radiated H', 35);
    p.graphs.g2 = mk('g2', 'Loose view two', 31);
    projectState.project = p;
    const e = LDV.addEut(p, { name: 'Widget' });
    const m = LDV.addMode(p, e.id, { name: 'Mode A', condition: 'full load' });
    LDV.addTest(p, { eutId: e.id, modeId: m.id, name: 'Radiated RE', category: 'radiated', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, detector: 'QP', expectedPols: ['H','V'] });
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(1200);

  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list) => list.length > 0 && list.every((b) => b.w >= 24 && b.h >= 24);

  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  const selects = await boxesOf('.card[data-resize-key="tests"] select');
  check('Tests card selects are at least 24x24', allBig(selects), JSON.stringify(selects));

  const buttons = await boxesOf('.card[data-resize-key="tests"] button');
  check('Tests card buttons are at least 24x24', allBig(buttons), JSON.stringify(buttons));

  const links = await boxesOf('.card[data-resize-key="tests"] .tg-link');
  check('Tests card links are at least 24x24', allBig(links), JSON.stringify(links));

  const hv = await boxesOf('.card[data-resize-key="tests"] .tg-hv-btn');
  check('Tests card per-view status buttons are at least 24x24', allBig(hv), JSON.stringify(hv));

  // tap sanity: the + Add test link must respond to a touch
  const c = await page.eval(`(() => { const el = document.querySelector('.card[data-resize-key="tests"] #tg-add-test'); el.scrollIntoView({block:'center'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2}; })()`);
  await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(c.x), y: Math.round(c.y), id: 0 }] });
  await page.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(400);
  const modalOpen = await page.eval(`!document.getElementById('tg-modal-overlay').hidden`);
  check('tapping + Add test opens its dialog', modalOpen);
  if (modalOpen) {
    await page.eval(`document.getElementById('tg-dialog-close').click(); true`);
    await sleep(250);
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
} finally {
  try { await browser.close(); } catch {}
  server.close();
}
process.exitCode = failures ? 1 : 0;
