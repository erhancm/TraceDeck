// The Manage tests window is the project's overview: totals first, then one row per record
// carrying its test type, standard, runs, views and comment. A comment is edited in place and
// staged until Done, exactly like a rename. The same window's + Test opens Add test, which asks
// for the type with two cards and takes the comment on that first step.
//
//   node tests/e2e/manage-overview.e2e.mjs
//   PORT=8817 CDP_PORT=9417 node tests/e2e/manage-overview.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8817);
const CDP_PORT = Number(process.env.CDP_PORT || 9417);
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

async function mouseClick(page, rect) {
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none' });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 });
}

async function elementRect(page, selector, index = 0) {
  const rect = await page.eval(`(() => {
    const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 };
  })()`);
  if (!rect) throw new Error(`no element for ${selector}[${index}]`);
  return rect;
}

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1500,950'] });
  const page = await browser.newPage();
  page.dialogAction = 'accept';
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1500, height: 950, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor('typeof LDV === "object" && !!projectState.project');

  const seeded = await page.eval(`(() => {
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'EUT 1', serial: 'SN-42' });
    const mode = LDV.addMode(p, eut.id, { name: 'QTP', condition: 'full load' });
    LDV.addMode(p, eut.id, { name: 'Standby' });
    const radiated = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'CISPR 11 Class B (3 m)',
      category: 'radiated', standard: 'CISPR 11 Class B (3 m)',
      notes: 'Ferrite moved on the mains cable',
    });
    const conducted = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'CISPR 11 Class B (CE) · Line',
      category: 'conducted', standard: 'CISPR 11 Class B (CE)', conductor: 'L',
    });
    tgEnsureViews(radiated);
    tgEnsureViews(conducted);
    LDV.addRun(p, radiated.id, { date: '2026-11-12T10:00:00.000Z' });
    tgRender();
    return { radiated: radiated.id, conducted: conducted.id };
  })()`);
  check('seeded two tests', !!seeded.radiated && !!seeded.conducted);

  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');

  // ---- the overview: totals, type chips, facts, comments ----
  const overview = await page.eval(`(() => {
    const body = document.getElementById('tg-dialog-body');
    const tests = [...body.querySelectorAll('.tg-manage-test')];
    const facts = (el) => [...el.querySelectorAll('.tg-manage-test-meta > span:not(.tg-cat)')].map(s => s.textContent);
    return {
      summary: [...body.querySelectorAll('.tg-manage-summary span')].map(s => s.textContent.replace(/\\s+/g, ' ').trim()),
      eutMeta: body.querySelector('[data-tg-manage-node="eut"] > .tg-list-row .tg-manage-meta').textContent,
      modeMeta: [...body.querySelectorAll('[data-tg-manage-node="mode"] > .tg-list-row .tg-manage-meta')].map(s => s.textContent),
      chips: [...body.querySelectorAll('.tg-manage-test .tg-cat')].map(c => c.textContent),
      facts: tests.map(facts),
      comments: [...body.querySelectorAll('[data-tg-comment]')].map(b => ({ text: b.textContent, has: b.dataset.hasNote })),
      empty: [...body.querySelectorAll('.tg-manage-empty')].map(e => e.textContent),
      rows: tests.length,
    };
  })()`);
  check('the window opens with project totals',
    overview.summary.join('|') === '1 EUT|2 operating modes|2 tests|1 run|4 filed views',
    JSON.stringify(overview.summary));
  check('the EUT row says how much it holds', overview.eutMeta === '2 modes · 2 tests', overview.eutMeta);
  check('the mode row shows its condition', overview.modeMeta.join('|') === 'full load', JSON.stringify(overview.modeMeta));
  check('each test row carries its type', overview.chips.join('|') === 'Radiated|Conducted · Line', JSON.stringify(overview.chips));
  check('and its standard, runs and views',
    overview.facts[0].join('|') === 'CISPR 11 Class B (3 m) · 1 run · 2 views'
      && overview.facts[1].join('|') === 'CISPR 11 Class B (CE) · 0 runs · 2 views',
    JSON.stringify(overview.facts));
  check('a comment is shown, and a test without one offers to add it',
    overview.comments[0].text === 'Ferrite moved on the mains cable' && overview.comments[0].has === 'true'
      && overview.comments[1].has === 'false' && /Comment/.test(overview.comments[1].text),
    JSON.stringify(overview.comments));
  check('an empty mode says how to fill it',
    overview.empty.length === 1 && /No tests in this mode yet/.test(overview.empty[0]),
    JSON.stringify(overview.empty));

  // ---- a comment is edited in place and staged until Done ----
  await mouseClick(page, await elementRect(page, '[data-tg-comment]', 0));
  await sleep(150);
  const opened = await page.eval(`(() => ({
    open: !!document.querySelector('.tg-manage-comment-edit'),
    focused: document.activeElement && document.activeElement.className,
    value: document.querySelector('.tg-manage-comment-edit') ? document.querySelector('.tg-manage-comment-edit').value : null,
  }))()`);
  check('clicking a comment opens an editor on it',
    opened.open && /tg-manage-comment-edit/.test(opened.focused) && opened.value === 'Ferrite moved on the mains cable',
    JSON.stringify(opened));
  await page.eval(`(() => {
    const ta = document.querySelector('.tg-manage-comment-edit');
    ta.value = 'Ferrite removed after the retest';
    ta.dispatchEvent(new Event('blur'));
  })()`);
  await sleep(150);
  const staged = await page.eval(`(() => ({
    live: projectState.project.tests[${JSON.stringify(seeded.radiated)}].notes,
    draft: tgUi.manageDraft ? tgUi.manageDraft.project.tests[${JSON.stringify(seeded.radiated)}].notes : null,
    dirty: !!(tgUi.manageDraft && tgUi.manageDraft.dirty),
    button: document.querySelector('[data-tg-comment]').textContent,
    editor: !!document.querySelector('.tg-manage-comment-edit'),
  }))()`);
  check('the edit is staged, not written to the project yet',
    staged.live === 'Ferrite moved on the mains cable'
      && staged.draft === 'Ferrite removed after the retest' && staged.dirty,
    JSON.stringify(staged));
  check('the row shows the new comment and closes the editor',
    staged.button === 'Ferrite removed after the retest' && staged.editor === false, JSON.stringify(staged));

  await page.click('#tg-manage-done');
  const committed = await page.eval(`(() => ({
    closed: document.getElementById('tg-modal-overlay').hidden === true,
    notes: projectState.project.tests[${JSON.stringify(seeded.radiated)}].notes,
  }))()`);
  check('Done writes the comment to the project and closes',
    committed.closed && committed.notes === 'Ferrite removed after the retest', JSON.stringify(committed));

  // ---- + Test from the overview: the type is a choice, and the comment lands ----
  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');
  await page.eval(`document.querySelector('[data-tg-add-test]').click()`);
  await page.waitFor(`!!document.querySelector('[data-tg-add-type]')`, { timeoutMs: 5000 });
  const addDialog = await page.eval(`(() => ({
    radios: [...document.querySelectorAll('[data-tg-add-type]')].map(r => r.value + ':' + r.checked),
    titles: [...document.querySelectorAll('.tg-type-card .tg-type-title')].map(t => t.textContent.trim()),
    comments: !!document.getElementById('tg-add-notes'),
    title: document.getElementById('tg-dialog-title').textContent,
  }))()`);
  check('Add test asks for the type with two cards',
    addDialog.radios.join('|') === 'radiated:true|conducted:false'
      && addDialog.titles.join('|') === 'Radiated emissions|Conducted emissions',
    JSON.stringify(addDialog));
  check('and takes the comment on the same step', addDialog.comments, addDialog.title);

  await page.eval(`(() => {
    document.querySelector('[data-tg-add-type="conducted"]').click();
    document.getElementById('tg-add-name').value = 'CISPR 32 Class B (CE)';
    document.getElementById('tg-add-notes').value = 'Added from the overview';
  })()`);
  await sleep(200);
  await page.eval(`(() => {
    const n = document.querySelector('[data-tg-add-conductor="N"]');
    if (n) n.click();
  })()`);
  await page.click('#tg-add-next');
  await page.waitFor(`!!document.getElementById('tg-add-create')`, { timeoutMs: 5000 });
  await page.click('#tg-add-create');
  await page.waitFor('Object.keys(projectState.project.tests).length === 3', { timeoutMs: 10000 });
  const created = await page.eval(`(() => {
    const t = projectState.project.tests[projectState.project.currentTestId];
    return { name: t.name, category: t.category, conductor: t.conductor, notes: t.notes };
  })()`);
  check('the new test keeps the type and the comment written in Add test',
    created.category === 'conducted' && created.conductor === 'L' && created.notes === 'Added from the overview'
      && /Line/.test(created.name),
    JSON.stringify(created));

  await browser.close();
} finally {
  if (browser) await browser.close();
  await new Promise((ok) => server.close(ok));
}
process.exit(failures ? 1 : 0);
