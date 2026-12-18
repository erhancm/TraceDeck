// Stored-XSS regression sweep for report/print and project/test/doc display fields.
// Imports are untrusted: every name/note/label field can carry markup. This seeds
// hostile strings everywhere the report, Tests card, dialogs and panels show user
// data, renders each surface, and asserts payloads stay escaped text.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/report-display-fields-xss.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8958);
const CDP_PORT = Number(process.env.CDP_PORT || 9658);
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
      if (path.startsWith('/api/')) { res.writeHead(404).end('{"error":"not found"}'); return; }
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
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  const result = await page.eval(`(() => {
    const P = '"><img src=x onerror="window.__xss=(window.__xss||0)+1">';
    const vp = { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 };
    const p = LDV.normalizeProjectShape({
      name: P, currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {},
      defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
      euts: { e1: { id:'e1', name:P, model:P, serial:P, config:P, firmware:P, customer:P, notes:P, order:0, modeIds:['m1'] } },
      modes: { m1: { id:'m1', eutId:'e1', name:P, condition:P, notes:P, order:0 } },
      tests: { t1: { id:'t1', eutId:'e1', modeId:'m1', name:P, standard:P, category:'radiated', rangeMin:30, rangeMax:1000, antenna:P, distance:P, detector:P, limitKey:'', expectedPols:['horizontal','vertical'], runIds:['r1'], notes:P, order:0 } },
      runs: { r1: { id:'r1', testId:'t1', date:'2026-12-18T08:00:00.000Z', operator:P, notes:P, createdAt:'2026-12-18T08:00:00.000Z', views:{horizontal:'g1', vertical:'g2'} } },
    });
    const g = LDV.createGraphShape('g1', P, vp);
    g.testId = 't1'; g.runId = 'r1'; g.viewKind = 'horizontal';
    g.traces = [{ id:'tr1', label:P, borderColor:'#2563eb', hidden:false, freqs:[30,1000], amps:[30,60] }];
    g.limits = { l1: { label:P, color:'#ef4444', data:[{x:30,y:40},{x:1000,y:50}] } };
    g.markers = [{ freq:100, amp:45, label:P, trace:'tr1' }];
    g.zoomWindows = [{ name:P, xMin:30, xMax:500, yMin:0, yMax:80, visible:true, enabled:true }];
    g.doc = { eut:P, engineer:P, notes:P, equipmentId:P, serialNumber:P, operationCondition:P, polarity:P, operatingMode:P, client:P, operator:P, customNotes:P, customFields:{ [P]: P } };
    g.metaFieldOrder = ['eut','equipmentId','serialNumber','operationCondition','polarity','operatingMode','client','operator','engineer','notes','customNotes'];
    g.metaFieldVisible = Object.fromEntries(g.metaFieldOrder.map(k => [k, true]));
    p.graphs = { g1: g };
    const g2 = LDV.createGraphShape('g2', P + ' 2', vp);
    g2.testId = 't1'; g2.runId = 'r1'; g2.viewKind = 'vertical';
    g2.traces = [{ id:'tr2', label:P, borderColor:'#10b981', hidden:false, freqs:[30,1000], amps:[28,58] }];
    g2.doc = { ...g.doc }; g2.metaFieldOrder = g.metaFieldOrder; g2.metaFieldVisible = g.metaFieldVisible;
    p.graphs.g2 = g2;

    projectState.project = p;
    loadGraphIntoUI('g1');
    window.__xss = 0;

    const htmls = {};
    renderMetaPanel();
    updateWindowsTable();
    renderLimitLinesPanel();
    htmls.meta = document.getElementById('meta-fields-container')?.innerHTML || '';
    htmls.windows = document.getElementById('windows-table')?.innerHTML || '';
    htmls.limits = document.getElementById('limit-lines-list')?.innerHTML || '';
    tgRenderTestsCard(p, p.tests.t1, [p.euts.e1], [p.modes.m1]);
    htmls.tests = document.body.innerHTML;

    const manage = LDV.testsManageDialogView(p, { euts:{}, modes:{} });
    htmls.manage = manage ? manage.bodyHtml : '';
    const runs = LDV.testsRunsDialogView(p, p.tests.t1);
    htmls.runs = runs ? runs.bodyHtml : '';
    const addRun = LDV.addRunDialogView(p, p.tests.t1);
    htmls.addRun = addRun ? addRun.bodyHtml : '';
    const addTest = LDV.addTestDialogView(LDV.createAddTestDraft({ eutId:'e1', modeId:'m1' }, { project:p }), p);
    htmls.addTest = addTest ? addTest.bodyHtml : '';
    const assign = LDV.assignViewsDialogView(p);
    htmls.assign = assign ? assign.bodyHtml : '';
    const strip = LDV.testsContextStripView(p, p.graphs.g1, p.tests.t1, 'horizontal');
    htmls.strip = strip ? strip.crumbHtml : '';

    const spec = LDV.buildGraphReportSpec(p, ['g1'], {
      includePeaks: true, includeMarkers: true, showManualMarkers: true, generatedAt: '2026-12-18',
    });
    htmls.report = spec.sections.flatMap(s => s.pages).map(pg => pg.bodyHtml).join('');
    const dataHeading = spec.sections.flatMap(s => s.pages).find(pg => pg.heading.startsWith('Data Tables:'))?.heading || '';
    const cmp = LDV.buildComparisonReportSpec(
      p,
      [{ testId:'t1', view:'horizontal' }, { testId:'t1', view:'vertical' }],
      { includePeaks: true, includeMarkers: true, showManualMarkers: true, includeIndividual: true,
        layers: { windows: true, peaks: true, points: true }, generatedAt: '2026-12-18' },
    );
    htmls.compare = cmp.sections.flatMap(s => s.pages).map(pg => pg.bodyHtml).join('');

    const bad = {};
    Object.keys(htmls).forEach(k => {
      if (htmls[k].includes('<img')) bad[k] = htmls[k].slice(Math.max(0, htmls[k].indexOf('<img') - 80), htmls[k].indexOf('<img') + 120);
    });
    return { bad, keys: Object.keys(htmls), dataHeading };
  })()`);
  await sleep(300);
  const xssAfter = await page.eval('window.__xss || 0');
  const imgs = await page.eval(`document.querySelectorAll('img').length`);

  check('no injected element in any rendered display surface', Object.keys(result.bad).length === 0, JSON.stringify(result.bad));
  check('report body escapes hostile project/test/doc fields', !result.bad.report && result.keys.includes('report'));
  check('comparison report body escapes hostile fields', !result.bad.compare && result.keys.includes('compare'));
  check('data-table heading stays plain text (escaped once by the shell)', result.dataHeading.includes('"><img') && !result.dataHeading.includes('&lt;') && !result.dataHeading.includes('&amp;'), result.dataHeading.slice(0, 120));
  check('no event handler ran while rendering', xssAfter === 0, String(xssAfter));
  check('no <img> element exists in the page', imgs === 0, String(imgs));

  await browser.close();
} finally {
  server.close();
}
process.exit(failures ? 1 : 0);
