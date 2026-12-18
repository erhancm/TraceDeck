// Phone context strip above the tabs: on a 390px phone the breadcrumb, run picker,
// status pill and Runs/Coverage links used to wrap into four lines (143px tall).
// A coarse-pointer phone should get a two-row strip (~82px): breadcrumb with its
// two links on row one, run picker with a compact status pill on row two, every
// tap target still at least 32px, no overlap, and the desktop strip unchanged.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-context-strip.e2e.mjs
//   PORT=8896 CDP_PORT=9496 node tests/e2e/mobile-context-strip.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8896);
const CDP_PORT = Number(process.env.CDP_PORT || 9496);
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
      name: 'Context strip', currentGraphId: 'g1', graphs: {},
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

const measure = (page) => page.eval(`(() => {
  const strip = document.querySelector('#tg-context-strip');
  const sr = strip.getBoundingClientRect();
  const kids = [...strip.children].map(el => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      id: el.id, x: r.x, y: r.y, w: r.width, h: r.height,
      cx: r.x + r.width / 2, cy: r.y + r.height / 2,
      shown: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden',
    };
  });
  const visible = kids.filter(k => k.shown);
  const overlap = [];
  for (let i = 0; i < visible.length; i++) for (let j = i + 1; j < visible.length; j++) {
    const a = visible[i], b = visible[j];
    const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (ix > 0.5 && iy > 0.5) overlap.push(a.id + '/' + b.id);
  }
  const outside = visible.filter(k => k.x < sr.x - 0.5 || k.x + k.w > sr.x + sr.width + 0.5 || k.y < sr.y - 0.5 || k.y + k.h > sr.y + sr.height + 0.5).map(k => k.id);
  const rows = [];
  visible.forEach(k => { if (!rows.some(y => Math.abs(y - k.cy) <= 4)) rows.push(k.cy); });
  const pill = document.querySelector('#tg-status-pill');
  const full = pill.querySelector('.tg-pill-full');
  const short = pill.querySelector('.tg-pill-short');
  const pt = document.querySelector('#tg-crumb');
  return {
    strip: { x: sr.x, y: sr.y, w: sr.width, h: Math.round(sr.height) },
    kids, overlap, outside, rowCount: rows.length,
    pillText: pill.innerText.replace(/\\s+/g, ' ').trim(),
    fullDisplay: full ? getComputedStyle(full).display : null,
    shortDisplay: short ? getComputedStyle(short).display : null,
    pillTitle: pill.title,
    crumbTitle: pt.title,
    crumbText: pt.textContent.replace(/\\s+/g, ' ').trim(),
    docOverflow: document.documentElement.scrollWidth - innerWidth,
  };
})()`);

const hitOk = (page, id) => page.eval(`(() => {
  const el = document.getElementById(${JSON.stringify(id)});
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!hit && (hit === el || el.contains(hit));
})()`);

let browser;
try {
  browser = await launch({ port: CDP_PORT });

  // ---- phone: coarse pointer, 390x844 ----
  const phone = await browser.newPage();
  await phone.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await phone.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await seed(phone);

  check('the emulated phone reports a coarse pointer', await phone.eval(`matchMedia('(pointer: coarse)').matches`));
  const p = await measure(phone);
  check('the phone strip is two compact rows (<= 100px tall)', p.strip.h <= 100, `height=${p.strip.h}px`);
  check('the phone strip lays out in two rows', p.rowCount === 2, `rows=${p.rowCount}`);
  check('all five strip pieces stay visible', p.kids.every(k => k.shown), JSON.stringify(p.kids.map(k => k.id + ':' + k.shown)));
  check('no strip pieces overlap', p.overlap.length === 0, p.overlap.join(','));
  check('every strip piece stays inside the strip box', p.outside.length === 0, p.outside.join(','));
  const byId = Object.fromEntries(p.kids.map(k => [k.id, k]));
  check('the run picker is finger-sized and usable (>= 32px tall, >= 150px wide)',
    byId['tg-run-select'].h >= 32 && byId['tg-run-select'].w >= 150,
    `${Math.round(byId['tg-run-select'].w)}x${Math.round(byId['tg-run-select'].h)}`);
  check('Runs and Coverage links keep 32px tap targets',
    byId['tg-runs-open'].h >= 32 && byId['tg-coverage-open-strip'].h >= 32,
    `Runs ${Math.round(byId['tg-runs-open'].h)}px, Coverage ${Math.round(byId['tg-coverage-open-strip'].h)}px`);
  check('the phone shows the short status wording', /No limit/.test(p.pillText) && !/Measured|no checked limit/.test(p.pillText), p.pillText);
  check('the full status wording is hidden on the phone', p.fullDisplay === 'none' && p.shortDisplay !== 'none',
    `full=${p.fullDisplay}, short=${p.shortDisplay}`);
  check('the status pill keeps its trace-count tooltip', p.pillTitle === '1 trace on this view', p.pillTitle);
  check('the breadcrumb keeps the full path in its tooltip', p.crumbTitle === 'Widget / Mode A / Radiated RE / Horizontal', p.crumbTitle);
  check('the breadcrumb still names the EUT and mode', /Widget/.test(p.crumbText) && /Mode A/.test(p.crumbText), p.crumbText);
  check('the page has no horizontal overflow at 390px', p.docOverflow <= 0, `overflow=${p.docOverflow}`);
  check('the Runs link is not covered by another element', await hitOk(phone, 'tg-runs-open'));
  check('the Coverage link is not covered by another element', await hitOk(phone, 'tg-coverage-open-strip'));
  check('the run picker is hit-testable', await hitOk(phone, 'tg-run-select'));

  // ---- narrow phone: coarse pointer, 320x700 ----
  await phone.cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 700, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const narrow = await measure(phone);
  check('the strip still fits two rows at 320px', narrow.strip.h <= 100 && narrow.rowCount === 2, `height=${narrow.strip.h}px rows=${narrow.rowCount}`);
  check('no strip pieces overlap at 320px', narrow.overlap.length === 0, narrow.overlap.join(','));
  check('every strip piece stays inside the strip at 320px', narrow.outside.length === 0, narrow.outside.join(','));
  check('the page has no horizontal overflow at 320px', narrow.docOverflow <= 0, `overflow=${narrow.docOverflow}`);

  // ---- desktop: fine pointer keeps the full strip wording ----
  const desktop = await browser.newPage();
  await desktop.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 800, deviceScaleFactor: 1, mobile: false });
  await seed(desktop);
  check('the desktop page reports a fine pointer', await desktop.eval(`matchMedia('(pointer: coarse)').matches === false`));
  const d = await measure(desktop);
  check('the desktop strip stays a single compact row', d.rowCount === 1 && d.strip.h <= 60, `rows=${d.rowCount} height=${d.strip.h}px`);
  check('the desktop keeps the full status wording', /Measured · no checked limit/.test(d.pillText), d.pillText);
  check('the short pill wording is hidden on desktop', d.fullDisplay !== 'none' && d.shortDisplay === 'none',
    `full=${d.fullDisplay}, short=${d.shortDisplay}`);
  check('all desktop strip pieces stay visible and inside the strip', d.kids.every(k => k.shown) && d.outside.length === 0 && d.overlap.length === 0);
  check('the desktop page has no horizontal overflow', d.docOverflow <= 0, `overflow=${d.docOverflow}`);

  check('no uncaught exceptions were logged', phone.errors.length === 0 && desktop.errors.length === 0,
    [...phone.errors, ...desktop.errors].join(' | '));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
