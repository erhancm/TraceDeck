// End-to-end check that a malformed .lvproj cannot destroy the project the user has open.
//
// The import path used to clear the worker's traces and swap in projectState.project before
// it knew whether the payload could actually be loaded, so a file with a broken view (traces
// not a list, a null trace entry, no views at all) left the editor holding an empty/broken
// project and an alert whose only suggestion was to pick another file — the work already on
// screen was gone. A good file, by contrast, must still import (and a dirty project must
// still get the save-first question).
//
//   node tests/e2e/import-malformed.e2e.mjs
//   PORT=8846 CDP_PORT=9446 node tests/e2e/import-malformed.e2e.mjs
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8846);
const CDP_PORT = Number(process.env.CDP_PORT || 9446);
const FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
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
const scratch = await mkdtemp(join(tmpdir(), 'tracedeck-malformed-'));

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** Build a gzipped .lvproj file from a payload (or raw bytes) and return its path. */
async function writeProject(name, payload) {
  const path = join(scratch, `${name}.lvproj`);
  const bytes = Buffer.isBuffer(payload) ? payload : gzipSync(Buffer.from(JSON.stringify(payload)));
  await writeFile(path, bytes);
  return path;
}

/** The real Import Workspace: graph chips, each preview added, then one commit. */
async function importFixture(page) {
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);
  await setFileInput(page, '#import-ws-input', [FIXTURE]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`(() => {
    const h = document.querySelector('#iws-file-list .iws-file .iws-hint');
    return !!h && !!h.textContent && !/parsing/.test(h.textContent);
  })()`, { timeoutMs: 300000 });
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
    return true;
  })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length > 0`, { timeoutMs: 60000 });
  const chips = await page.eval(`document.querySelectorAll('#iws-file-list .iws-graph-chip').length`);
  for (let i = 0; i < chips; i++) {
    await page.eval(`(() => {
      const chips = document.querySelectorAll('#iws-file-list .iws-graph-chip');
      if (chips[${i}]) chips[${i}].click();
      return true;
    })()`);
    await page.waitFor(`(() => {
      const c = document.querySelector('#iws-graph-preview-chart canvas.iws-gp-figure');
      return !!c && c.width > 0 && c.height > 0;
    })()`, { timeoutMs: 120000 });
    await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
    await page.waitFor(`document.querySelectorAll('#iws-rule-list .iws-rule').length === ${i + 1}`, { timeoutMs: 60000 });
  }
  await page.click('#iws-commit');
  await page.waitFor(`Object.values(window.__labProject.project.graphs)
    .reduce((n, g) => n + (g.traces || []).length, 0) > 0`, { timeoutMs: 120000 });
  await page.eval(`document.getElementById('iws-close').click()`);
  await sleep(600);
}

/** Everything the user would notice: project name, views, traces, tabs, drawn datasets. */
const FINGERPRINT = `(() => {
  const p = window.__labProject.project;
  const graphs = Object.values(p.graphs);
  const ids = graphs.map(g => (g.traces || []).map(t => t && t.id)).flat();
  let hash = 7;
  for (const ch of ids.join('|')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  const datasets = (typeof emcChart !== 'undefined' && emcChart && emcChart.data)
    ? emcChart.data.datasets.length : -1;
  return JSON.stringify({
    name: p.name,
    current: p.currentGraphId,
    views: graphs.length,
    traces: ids.length,
    traceHash: hash,
    tabs: document.querySelectorAll('#graph-tab-bar .graph-tab').length,
    datasets,
  });
})()`;

function diffKeys(a, b) {
  return Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => `${k}: ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);
}

const browser = await launch({ port: CDP_PORT });
try {
  const page = await browser.newPage(URL_PAGE);
  await page.goto(URL_PAGE, { waitMs: 1200 });

  await importFixture(page);
  const imported = JSON.parse(await page.eval(FINGERPRINT));
  check('fixture imported with views, traces and a drawing chart',
    imported.views >= 1 && imported.traces > 0 && imported.tabs > 0 && imported.datasets > 0,
    JSON.stringify(imported));

  // The fixture has no project name, so saving asks for one first. Saving is async (the
  // active view's traces come back from the worker), so wait for the dirty badge to clear.
  page.queueDialogs([{ accept: true, text: 'Import Guard' }]);
  await page.click('#btn-project-save');
  await page.waitFor('projectDirty === false', { timeoutMs: 30000 });
  const baseline = JSON.parse(await page.eval(FINGERPRINT));
  check('project saved (clean)', baseline.name === 'Import Guard',
    'dialogs: ' + page.dialogs.map((d) => `${d.type}: ${d.message}`).join(' | ').replace(/\n+/g, ' '));

  const baseGraph = {
    id: 'default',
    name: 'Main View',
    traces: [{ id: 'tr-1', label: 'Emission', freqs: [30, 100, 500], amps: [40, 35, 30] }],
    limits: {},
  };
  const cases = [
    {
      name: 'truncated gzip',
      // Cut the file short: gunzip fails before any payload is available.
      payload: gzipSync(Buffer.from(JSON.stringify({ project: { graphs: { default: baseGraph } } }))).subarray(0, 24),
      expect: /not a readable \.lvproj archive/,
    },
    {
      name: 'traces not a list',
      payload: { type: 'project', project: { name: 'Broken', graphs: { default: { ...baseGraph, traces: 'oops' } } } },
      expect: /traces is not a list/,
    },
    {
      name: 'trace entry is null',
      payload: { type: 'project', project: { name: 'Broken', graphs: { default: { ...baseGraph, traces: [null] } } } },
      expect: /not a trace record/,
    },
    {
      name: 'trace with truncated sample data',
      payload: {
        type: 'project',
        project: { name: 'Broken', graphs: { default: { ...baseGraph, traces: [{ id: 't', freqs: [1, 2, 3], amps: [1] }] } } },
      },
      expect: /sample frequencies/,
    },
    {
      name: 'no views',
      payload: { type: 'project', project: { name: 'Broken', graphs: {} } },
      expect: /holds no views/,
    },
    {
      name: 'null view',
      payload: { type: 'project', project: { name: 'Broken', graphs: { default: null } } },
      expect: /not a view record/,
    },
    {
      name: 'limits not a list',
      payload: { type: 'project', project: { name: 'Broken', graphs: { default: { ...baseGraph, limits: [] } } } },
      expect: /limits is not a list of lines/,
    },
    {
      name: 'prototype-pollution view id',
      payload: JSON.parse('{"type":"project","project":{"name":"Broken","graphs":{"__proto__":{"id":"__proto__","name":"P","traces":[],"limits":{}}}}}'),
      expect: /reserved name "__proto__"/,
    },
    {
      name: 'zero or negative frequency',
      payload: {
        type: 'project',
        project: { name: 'Broken', graphs: { default: { ...baseGraph, traces: [{ id: 't', freqs: [30, 0, 500], amps: [40, 35, 30] }] } } },
      },
      expect: /zero or negative/,
    },
    {
      name: 'huge coordinates',
      payload: {
        type: 'project',
        project: { name: 'Broken', graphs: { default: { ...baseGraph, traces: [{ id: 't', freqs: [30, 100, 1e13], amps: [40, 35, 30] }] } } },
      },
      expect: /outside the plottable range/,
    },
    {
      name: 'organiser entry is a string',
      payload: { type: 'project', project: { name: 'Broken', graphs: { default: baseGraph }, tests: { t1: 'oops' } } },
      expect: /tests entry "t1" is not a valid record/,
    },
    {
      name: 'deeply nested documentation',
      payload: (() => {
        let nested = { leaf: 1 };
        for (let i = 0; i < 80; i++) nested = { child: nested };
        return { type: 'project', project: { name: 'Broken', graphs: { default: { ...baseGraph, doc: { customFields: nested } } } } };
      })(),
      expect: /nested too deeply/,
    },
  ];

  for (const c of cases) {
    const beforeDialogs = page.dialogs.length;
    const beforeErrors = page.errors.length;
    const path = await writeProject(c.name.replace(/\W+/g, '-'), c.payload);
    await setFileInput(page, '#project-import-input', [path]);
    await page.waitFor(`document.querySelectorAll('#project-import-input').length > 0`, { timeoutMs: 2000 }).catch(() => {});
    // The alert is the app telling the user why the file was refused.
    await sleep(1200);
    const dialogs = page.dialogs.slice(beforeDialogs);
    const alerts = dialogs.filter((d) => d.type === 'alert');
    const message = alerts.map((d) => d.message).join(' | ');
    check(`${c.name}: refused with a readable reason`, c.expect.test(message), message.replace(/\n+/g, ' '));
    check(`${c.name}: no save-first question for an unreadable file`, !dialogs.some((d) => d.type === 'confirm'),
      dialogs.map((d) => d.type).join(','));
    const now = JSON.parse(await page.eval(FINGERPRINT));
    const diffs = diffKeys(baseline, now);
    check(`${c.name}: open project untouched`, diffs.length === 0, diffs.join('; '));
    const newPageErrors = page.errors.slice(beforeErrors);
    check(`${c.name}: no uncaught page error`, newPageErrors.length === 0, newPageErrors.join(' | '));
  }

  // A dirty project must still be asked about — for a *valid* file that is the only path
  // that replaces the project.
  await page.eval('markProjectDirty && markProjectDirty()');
  const valid = { type: 'project', project: { name: 'Replacement', currentGraphId: 'default', graphs: { default: baseGraph } } };
  const validPath = await writeProject('valid-replacement', valid);
  const dialogsBefore = page.dialogs.length;
  // OK on the save-first question, then a fresh name if the prompt asks for one.
  page.queueDialogs([{ accept: true }]);
  await setFileInput(page, '#project-import-input', [validPath]);
  await page.waitFor(`window.__labProject.project.name === 'Replacement'`, { timeoutMs: 60000 }).catch(() => {});
  await sleep(400);
  const afterDialogs = page.dialogs.slice(dialogsBefore);
  check('valid import: save-first question asked',
    afterDialogs.some((d) => d.type === 'confirm' && /unsaved changes/i.test(d.message)),
    afterDialogs.map((d) => `${d.type}: ${d.message}`).join(' | ').replace(/\n+/g, ' '));
  check('valid import: no error alert',
    !afterDialogs.some((d) => d.type === 'alert'),
    afterDialogs.filter((d) => d.type === 'alert').map((d) => d.message).join(' | '));
  const replaced = JSON.parse(await page.eval(FINGERPRINT));
  check('valid import: project replaced', replaced.name === 'Replacement' && replaced.views === 1,
    JSON.stringify({ name: replaced.name, views: replaced.views }));
  check('valid import: imported project marked unsaved', (await page.eval('projectDirty')) === true);

  await page.close();
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
  await rm(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
