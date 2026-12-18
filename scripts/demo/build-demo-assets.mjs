// Builds the public demo material from synthetic data only:
//
//   samples/demo-project.lvproj        a complete project (EUT, modes, tests, runs, limits)
//   samples/*.csv, *.Result            raw sweeps for trying the importer (CSV and EMC32)
//   docs/assets/*.png                  the screenshots used by README.md
//
//   node scripts/demo/build-demo-assets.mjs
//   CHROME_PATH=/path/to/chromium PORT=8831 node scripts/demo/build-demo-assets.mjs
//
// Every curve is generated here from a fixed seed — no lab capture is read — so the README
// and the sample project can be published without exposing anyone's measurements. The
// project is built through the app's own model helpers and saved through its own
// serializer, so the sample file is exactly what "Export .lvproj" would write.
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { launch, sleep } from '../../tests/e2e/cdp.mjs';
import { buildDemoSweeps, CONDUCTED_LIMITS, RADIATED_LIMIT, toCsv, toEmc32Result } from './synthetic.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8831);
const CDP_PORT = Number(process.env.CDP_PORT || 9431);
const WIDTH = 1440;
const HEIGHT = 900;
const SCALE = 2;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const sweeps = buildDemoSweeps();

// ---- 1. Raw sweeps as CSV, for the importer -------------------------------------------
mkdirSync(join(repo, 'samples'), { recursive: true });
mkdirSync(join(repo, 'docs/assets'), { recursive: true });
const csvFiles = {
  'radiated-rev-a-horizontal.csv': sweeps.radRevA.horizontal,
  'radiated-rev-a-vertical.csv': sweeps.radRevA.vertical,
  'radiated-rev-b-horizontal.csv': sweeps.radRevB.horizontal,
  'conducted-line-qp.csv': sweeps.ceLine.qp,
};
for (const [name, sweep] of Object.entries(csvFiles)) {
  writeFileSync(join(repo, 'samples', name), toCsv(sweep));
}
// An R&S EMC32 export for the binary .Result importer: the conducted Neutral QP sweep
// re-measured after a fix (an X2 capacitor), about 7 dB lower around 400 kHz.
const neutralFixed = {
  ...sweeps.ceNeutral.qp,
  amps: sweeps.ceNeutral.qp.freqs.map((f, i) =>
    Math.round((sweeps.ceNeutral.qp.amps[i] - 7 * Math.exp(-0.5 * (Math.log10(f / 0.4) / 0.3) ** 2)) * 100) / 100),
};
writeFileSync(join(repo, 'samples', 'emc32-qp-after-x2-cap.Result'), toEmc32Result(neutralFixed));

// ---- 2. The project, built in the real app --------------------------------------------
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

const seed = `((sweeps, radLimit, ceLimits) => {
  const p = LDV.normalizeProjectShape({
    name: 'MC-1 pre-compliance (demo)', currentGraphId: 'main', graphs: {},
    sharedFieldKeys: [], sharedDoc: {}, defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
  });
  projectState.project = p;

  function graph(id, name, testId, viewKind, sweep, limits, extra) {
    const conducted = viewKind === 'qp' || viewKind === 'avg';
    const g = LDV.createGraphShape(id, name, conducted
      ? { xMin: 0.15, xMax: 30, yMin: 0, yMax: 80 }
      : { xMin: 30, xMax: 1000, yMin: 0, yMax: 60 });
    g.testId = testId;
    g.viewKind = viewKind;
    g.traces = [{ id: id + '-t', label: sweep.label, borderColor: sweep.color, hidden: false,
      freqs: sweep.freqs, amps: sweep.amps }];
    g.limits = {};
    g.limitCheckedStates = {};
    for (const l of limits) {
      g.limits[l.key] = { label: l.label, color: l.color, thickness: 2, dashType: 'dashed',
        defaultChecked: true, data: l.points.map(([x, y]) => ({ x, y })) };
      g.limitCheckedStates[l.key] = true;
    }
    Object.assign(g, extra || {});
    p.graphs[id] = g;
    return g;
  }

  const eut = LDV.addEut(p, { name: 'Motor Controller MC-1', model: 'MC-1', serial: 'DEMO-0001', customer: 'Demo data' });
  const load = LDV.addMode(p, eut.id, { name: 'Full load', condition: '230 V / 50 Hz, motor at 3000 rpm' });
  const standby = LDV.addMode(p, eut.id, { name: 'Standby', condition: '230 V / 50 Hz, motor stopped' });
  const rad = { standard: 'CISPR 11 Class B (3 m)', rangeMin: 30, rangeMax: 1000, antenna: 'Biconical / log-periodic',
    distance: '3 m', detector: 'QP', limitKey: radLimit.key };
  const ce = { standard: 'CISPR 11 Class B (CE)', rangeMin: 0.15, rangeMax: 30, category: 'conducted',
    antenna: 'LISN (50 Ω / 50 µH)', detector: 'QP',
    limitKeys: { qp: ceLimits.qp.key, avg: ceLimits.avg.key } };

  const revA = LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: load.id, name: 'Radiated — Rev A' }, rad));
  graph('rev-a-h', 'Rev A · Horizontal', revA.id, 'horizontal', sweeps.radRevA.horizontal, [radLimit],
    { markers: [{ trace: sweeps.radRevA.horizontal.label, freq: sweeps.radRevA.peak.freq, amp: sweeps.radRevA.peak.amp }] });
  graph('rev-a-v', 'Rev A · Vertical', revA.id, 'vertical', sweeps.radRevA.vertical, [radLimit]);
  LDV.addRun(p, revA.id, { views: { horizontal: 'rev-a-h', vertical: 'rev-a-v' }, date: '2026-11-03T09:20:00.000Z' });

  const revB = LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: load.id, name: 'Radiated — Rev B',
    notes: 'Ferrite on the motor cable, 100 nF across the gate driver supply' }, rad));
  graph('rev-b-h', 'Rev B · Horizontal', revB.id, 'horizontal', sweeps.radRevB.horizontal, [radLimit]);
  graph('rev-b-v', 'Rev B · Vertical', revB.id, 'vertical', sweeps.radRevB.vertical, [radLimit]);
  LDV.addRun(p, revB.id, { views: { horizontal: 'rev-b-h', vertical: 'rev-b-v' }, date: '2026-11-05T14:05:00.000Z' });

  const line = LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: load.id, name: 'Conducted — Line', conductor: 'L' }, ce));
  graph('ce-l-qp', 'Line · QP', line.id, 'qp', sweeps.ceLine.qp, [ceLimits.qp]);
  graph('ce-l-avg', 'Line · AVG', line.id, 'avg', sweeps.ceLine.avg, [ceLimits.avg]);
  LDV.addRun(p, line.id, { views: { qp: 'ce-l-qp', avg: 'ce-l-avg' }, date: '2026-11-04T10:40:00.000Z' });

  const neutral = LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: load.id, name: 'Conducted — Neutral', conductor: 'N' }, ce));
  graph('ce-n-qp', 'Neutral · QP', neutral.id, 'qp', sweeps.ceNeutral.qp, [ceLimits.qp]);
  graph('ce-n-avg', 'Neutral · AVG', neutral.id, 'avg', sweeps.ceNeutral.avg, [ceLimits.avg]);
  LDV.addRun(p, neutral.id, { views: { qp: 'ce-n-qp', avg: 'ce-n-avg' }, date: '2026-11-04T11:15:00.000Z' });

  const idleRad = LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: standby.id, name: 'Radiated' }, rad));
  graph('idle-h', 'Standby · Horizontal', idleRad.id, 'horizontal', sweeps.standby.horizontal, [radLimit]);
  LDV.addRun(p, idleRad.id, { views: { horizontal: 'idle-h' }, date: '2026-11-06T08:50:00.000Z' });
  LDV.addTest(p, Object.assign({ eutId: eut.id, modeId: standby.id, name: 'Conducted — Line', conductor: 'L' }, ce));

  p.currentGraphId = 'rev-a-h';
  tgResetForProject();
  if (typeof updateProjectDisplay === 'function') updateProjectDisplay();
  loadGraphIntoUI('rev-a-h');
  renderTabBar();
  tgRender();
  return { revA: revA.id, revB: revB.id };
})`;

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: [`--window-size=${WIDTH},${HEIGHT}`] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH, height: HEIGHT, deviceScaleFactor: SCALE, mobile: false,
  });
  const url = `http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`;
  await page.goto(url, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(url, { waitMs: 1500 });
  await page.eval('typeof applyTheme === "function" && applyTheme("light")');

  const ids = await page.eval(`${seed}(${JSON.stringify(sweeps)}, ${JSON.stringify(RADIATED_LIMIT)}, ${JSON.stringify(CONDUCTED_LIMITS)})`);
  await sleep(1500);

  // The sample project, through the app's own serializer (what Export .lvproj writes).
  const json = await page.eval('serializeProject().then((data) => JSON.stringify(data))');
  writeFileSync(join(repo, 'samples/demo-project.lvproj'), gzipSync(Buffer.from(json, 'utf8')));

  // Workspace: Rev A horizontal, with its exceedance flagged.
  await page.eval('window.scrollTo(0, 0)');
  await sleep(500);
  await page.screenshot(join(repo, 'docs/assets/workspace.png'));

  // Coverage matrix.
  await page.click('#tg-coverage-open');
  await sleep(800);
  await page.eval('window.scrollTo(0, 0)');
  await page.screenshot(join(repo, 'docs/assets/coverage.png'));

  // Compare Rev A against Rev B, horizontal.
  await page.click('#tg-compare-mode');
  await page.eval(`document.querySelector('[data-tg-cell="${ids.revA}"][data-tg-cell-view="horizontal"]').click()`);
  await page.eval(`document.querySelector('[data-tg-cell="${ids.revB}"][data-tg-cell-view="horizontal"]').click()`);
  await page.click('#tg-compare-run');
  await page.waitFor('!!document.getElementById("tg-compare-chart") && !!tgUi.compareChart', { timeoutMs: 8000 });
  await sleep(1200);
  await page.eval('window.scrollTo(0, 0)');
  await page.screenshot(join(repo, 'docs/assets/compare.png'));

  // Round trip: a fresh page must open the sample through the app's own Import .lvproj path.
  await page.goto(url, { waitMs: 1500 });
  const reopened = await page.eval(`(async () => {
    window.alert = (m) => { throw new Error('alert: ' + m); };
    window.confirm = () => true;
    const bytes = await (await fetch('/samples/demo-project.lvproj')).arrayBuffer();
    await importProjectFile(new File([bytes], 'demo-project.lvproj'));
    const p = projectState.project;
    return { name: p.name, graphs: Object.keys(p.graphs).length, tests: Object.keys(p.tests || {}).length };
  })()`);
  if (reopened.graphs !== 9 || reopened.tests !== 6) {
    console.error('the sample project did not reopen as written:', reopened);
    process.exitCode = 1;
  } else {
    console.log(`samples/demo-project.lvproj reopens: ${reopened.name}, ${reopened.tests} tests, ${reopened.graphs} views`);
  }

  if (page.errors.length) {
    console.error('page errors:', page.errors.slice(0, 5));
    process.exitCode = 1;
  }
  console.log('wrote samples/ and docs/assets/ (workspace, coverage, compare)');
} finally {
  if (browser) await browser.close();
  server.close();
}
