// Keyboard focus in the Manage dialog: reordering a test with its ↑/↓ button or removing one
// must not drop the keyboard at the top of the dialog. The dialog redraws itself after either
// action, so without care the focused button disappears and focus lands on the first control
// (the EUT fold toggle) — a keyboard user then has to tab back through the whole tree.
//
//   node tests/e2e/manage-keyboard-focus.e2e.mjs
//   PORT=8815 CDP_PORT=9415 node tests/e2e/manage-keyboard-focus.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8815);
const CDP_PORT = Number(process.env.CDP_PORT || 9415);
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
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

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  page.dialogAction = 'accept';
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor('typeof LDV === "object" && !!projectState.project');

  await page.eval(`(() => {
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'EUT One' });
    const mode = LDV.addMode(p, eut.id, { name: 'Mode One' });
    for (let i = 1; i <= 4; i++) LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test ' + i });
    tgRender();
  })()`);
  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');

  // Which test names are shown, in order.
  const order = () => page.eval(`[...document.querySelectorAll('#tg-dialog-body input[data-tg-rename="test"]')].map((i) => i.value)`);

  // Focus a control and activate it from the keyboard: Enter on a focused button fires click().
  const activate = (kind, id, dir) => page.eval(`(() => {
    const buttons = [...document.querySelectorAll('[data-tg-move="test"]')];
    const button = buttons.find((b) => b.dataset.id === ${JSON.stringify(id)} && b.dataset.dir === ${JSON.stringify(String(dir))});
    if (!button) return null;
    button.focus();
    button.click();
    const a = document.activeElement;
    return { tag: a.tagName, dir: a.dataset.dir || null, id: a.dataset.id || null,
      move: a.dataset.tgMove || null, del: a.dataset.tgDel || null, addTest: !!a.dataset.tgAddTest,
      inside: document.getElementById('tg-dialog-body').contains(a) };
  })()`);

  const initial = await order();
  check('four tests listed in order', JSON.stringify(initial) === JSON.stringify(['Test 1', 'Test 2', 'Test 3', 'Test 4']), JSON.stringify(initial));

  // ---- moving a test with ↓ keeps focus on that row's ↓ button ----
  const idOf = (name) => page.eval(`(() => {
    const input = [...document.querySelectorAll('#tg-dialog-body input[data-tg-rename="test"]')]
      .find((i) => i.value === ${JSON.stringify(name)});
    return input ? input.dataset.id : null;
  })()`);
  const test1 = await idOf('Test 1');
  const moved = await activate('test', test1, 1);
  const afterMove = await order();
  check('↓ swaps the first two tests', JSON.stringify(afterMove) === JSON.stringify(['Test 2', 'Test 1', 'Test 3', 'Test 4']), JSON.stringify(afterMove));
  check('focus stays on the moved row’s ↓ button', !!moved && moved.move === 'test' && moved.id === test1 && moved.dir === '1',
    JSON.stringify(moved));

  // A second ↓ on the same row proves the button can be used repeatedly without tabbing back.
  const movedAgain = await activate('test', test1, 1);
  const afterSecond = await order();
  check('↓ again moves the same test down', JSON.stringify(afterSecond) === JSON.stringify(['Test 2', 'Test 3', 'Test 1', 'Test 4']), JSON.stringify(afterSecond));
  check('focus still on that row’s ↓ button', !!movedAgain && movedAgain.move === 'test' && movedAgain.id === test1 && movedAgain.dir === '1',
    JSON.stringify(movedAgain));

  // ---- deleting a middle test hands focus to the row that takes its place ----
  const test3 = await idOf('Test 3');
  const deleted = await page.eval(`(() => {
    const button = [...document.querySelectorAll('[data-tg-del="test"]')].find((b) => b.dataset.id === ${JSON.stringify(test3)});
    if (!button) return null;
    button.focus();
    button.click();
    const a = document.activeElement;
    return { del: a.dataset.tgDel || null, id: a.dataset.id || null,
      inside: document.getElementById('tg-dialog-body').contains(a) };
  })()`);
  await sleep(120);
  const afterDelete = await order();
  const test1Still = await idOf('Test 1');
  check('the middle test is removed', JSON.stringify(afterDelete) === JSON.stringify(['Test 2', 'Test 1', 'Test 4']), JSON.stringify(afterDelete));
  check('focus lands on the next row’s Delete button', !!deleted && deleted.del === 'test' && deleted.id === test1Still && deleted.inside,
    JSON.stringify(deleted));

  // ---- deleting the last row hands focus to the previous row's Delete button ----
  const test4 = await idOf('Test 4');
  const test1Id = await idOf('Test 1');
  const deletedLast = await page.eval(`(() => {
    const button = [...document.querySelectorAll('[data-tg-del="test"]')].find((b) => b.dataset.id === ${JSON.stringify(test4)});
    button.focus();
    button.click();
    const a = document.activeElement;
    return { del: a.dataset.tgDel || null, id: a.dataset.id || null };
  })()`);
  await sleep(120);
  check('deleting the last row focuses the previous row’s Delete', deletedLast.del === 'test' && deletedLast.id === test1Id, JSON.stringify(deletedLast));
  check('two tests remain', JSON.stringify(await order()) === JSON.stringify(['Test 2', 'Test 1']));

  // ---- deleting every test leaves focus on the mode's + Test button, not the EUT toggle ----
  for (let i = 0; i < 2; i++) {
    await page.eval(`(() => {
      const button = document.querySelector('[data-tg-del="test"]');
      if (!button) return;
      button.focus();
      button.click();
    })()`);
    await sleep(120);
  }
  const emptied = await page.eval(`(() => {
    const a = document.activeElement;
    return { tests: document.querySelectorAll('#tg-dialog-body input[data-tg-rename="test"]').length,
      addTest: !!a.dataset.tgAddTest, tag: a.tagName };
  })()`);
  check('no tests left', emptied.tests === 0, JSON.stringify(emptied));
  check('focus falls back to + Test', emptied.addTest === true, JSON.stringify(emptied));

  check('no page errors', page.errors.length === 0, page.errors.join(' | '));
  check('no failed checks', failures === 0);
} finally {
  await browser?.close?.();
  await new Promise((ok) => server.close(ok));
}
process.exit(failures ? 1 : 0);
