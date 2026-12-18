// Spectrum card hint bar on a phone: the five desktop-only gesture hints (axis drag,
// scroll, Ctrl+Scroll, Alt+Drag) are meaningless on touch and wrapped into five rows
// above the chart. A coarse pointer must see the two real touch gestures (drag pan,
// pinch zoom) in one compact row, the mouse-only Hover Data Inspector must be hidden,
// and the fine-pointer desktop layout must keep all five hints and the inspector.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-spectrum-tips.e2e.mjs
//   PORT=8893 CDP_PORT=9493 node tests/e2e/mobile-spectrum-tips.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8893);
const CDP_PORT = Number(process.env.CDP_PORT || 9493);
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

async function seed(page) {
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });
  await page.eval(`(() => {
    const p = LDV.normalizeProjectShape({
      name: 'Spectrum tips', currentGraphId: 'g1', graphs: {},
      sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(),
      showManualMarkers: true,
    });
    const g = LDV.createGraphShape('g1', 'Horizontal', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [], amps = [];
    for (let i = 0; i <= 160; i++) { freqs.push(30 * Math.pow(1000 / 30, i / 160)); amps.push(35 + 8 * Math.sin(i / 9)); }
    g.traces = [{ id: 't1', label: 'First trace', borderColor: '#2563eb', hidden: false, freqs, amps }];
    p.graphs.g1 = g; p.currentGraphId = 'g1';
    projectState.project = p;
    const e = LDV.addEut(p, { name: 'Widget', serial: '' });
    const m = LDV.addMode(p, e.id, { name: 'Mode A' });
    const t = LDV.addTest(p, { eutId: e.id, modeId: m.id, name: 'Radiated RE', category: 'radiated', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000, detector: 'QP', expectedPols: ['H','V'] });
    p.graphs.g1.testId = t.id; p.graphs.g1.viewKind = 'horizontal';
    tgResetForProject(); loadGraphIntoUI('g1'); renderTabBar(); tgRender(); updateProjectDisplay();
    return true;
  })()`);
  await sleep(700);
}

let browser;
try {
  browser = await launch({ port: CDP_PORT });

  // ---- phone: coarse pointer, 390x844 ----
  const phone = await browser.newPage();
  await phone.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await phone.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await seed(phone);

  check('the emulated phone reports a coarse pointer', await phone.eval(`matchMedia('(pointer: coarse)').matches`));
  const overflow = await phone.eval(`document.documentElement.scrollWidth - innerWidth`);
  check('the page has no horizontal overflow at 390px', overflow <= 0, `overflow=${overflow}`);

  const phoneTips = await phone.eval(`(() => {
    const row = document.querySelector('.nav-tips');
    const r = row.getBoundingClientRect();
    const fine = [...document.querySelectorAll('.nav-tips-fine')].map(e => e.getBoundingClientRect().width > 0);
    const touch = [...document.querySelectorAll('.nav-tips-touch')].map(e => ({
      text: e.textContent.replace(/\\s+/g, ' ').trim(),
      w: Math.round(e.getBoundingClientRect().width),
      h: Math.round(e.getBoundingClientRect().height),
    }));
    const insp = document.querySelector('.hover-inspector-card');
    const ir = insp.getBoundingClientRect();
    return {
      h: Math.round(r.height), fine, touch,
      inspShown: ir.width > 0 && ir.height > 0,
      visibleText: row.innerText.replace(/\\s+/g, ' ').trim(),
    };
  })()`);
  check('no desktop-only hint stays visible on the phone', phoneTips.fine.every(w => !w), JSON.stringify(phoneTips.fine));
  check('the hint bar is a single compact row (<= 60px tall)', phoneTips.h <= 60, `height=${phoneTips.h}px`);
  check('two touch gesture hints are visible', phoneTips.touch.length === 2 && phoneTips.touch.every(t => t.w > 0 && t.h > 0),
    JSON.stringify(phoneTips.touch.map(t => t.text)));
  check('the touch hints name drag-pan and pinch-zoom', /Drag:\s*Pan/.test(phoneTips.visibleText) && /Pinch:\s*Zoom/.test(phoneTips.visibleText), phoneTips.visibleText);
  check('desktop keyboard/mouse words are gone from the phone hint bar',
    !/Ctrl\+Scroll|Alt\+Drag|Drag Axis Numbers|Box-Zoom|Scroll:\s*Freq Only/.test(phoneTips.visibleText), phoneTips.visibleText);
  check('the mouse-only Hover Data Inspector is hidden on the phone', !phoneTips.inspShown);

  // ---- desktop: fine pointer keeps the full legend and inspector ----
  const desktop = await browser.newPage();
  await desktop.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 800, deviceScaleFactor: 1, mobile: false });
  await seed(desktop);
  check('the desktop page reports a fine pointer', await desktop.eval(`matchMedia('(pointer: coarse)').matches === false`));
  const deskTips = await desktop.eval(`(() => {
    const fine = [...document.querySelectorAll('.nav-tips-fine')].map(e => e.getBoundingClientRect().width > 0);
    const touch = [...document.querySelectorAll('.nav-tips-touch')].map(e => e.getBoundingClientRect().width > 0);
    const insp = document.querySelector('.hover-inspector-card').getBoundingClientRect();
    return { fine, touch, inspShown: insp.width > 0 && insp.height > 0, text: document.querySelector('.nav-tips').innerText };
  })()`);
  check('all five desktop hints remain visible', deskTips.fine.length === 5 && deskTips.fine.every(Boolean), JSON.stringify(deskTips.fine));
  check('the five desktop hints keep their wording',
    /Drag Canvas/.test(deskTips.text) && /Drag Axis Numbers/.test(deskTips.text) && /Ctrl\+Scroll/.test(deskTips.text) && /Alt\+Drag/.test(deskTips.text));
  check('touch-only hints stay hidden on desktop', deskTips.touch.every(w => !w), JSON.stringify(deskTips.touch));
  check('the Hover Data Inspector remains visible on desktop', deskTips.inspShown);

  check('no uncaught exceptions were logged', phone.errors.length === 0 && desktop.errors.length === 0,
    [...phone.errors, ...desktop.errors].join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
