// Regression check for the Manage dialog: renaming must not rebuild the dialog, steal focus
// or jump the list; edits stay staged until Done; × discards them; a click outside the window
// shakes it instead of closing it. Also covers the Tests card's inline rename.
//
//   node tests/e2e/manage-rename-scroll.e2e.mjs
//   PORT=8811 CDP_PORT=9411 node tests/e2e/manage-rename-scroll.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8811);
const CDP_PORT = Number(process.env.CDP_PORT || 9411);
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

async function mouseClick(page, rect, { clickCount = 1 } = {}) {
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y, button: 'none' });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount });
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
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  page.dialogAction = 'accept';
  await page.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false,
  });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor('typeof LDV === "object" && !!projectState.project');

  // Seed one EUT with a busy mode (enough tests that the Manage list scrolls) plus a second
  // mode and a second EUT so folding one group has something left to look at.
  const seeded = await page.eval(`(() => {
    const p = projectState.project;
    const eut = LDV.addEut(p, { name: 'EUT One' });
    const mode = LDV.addMode(p, eut.id, { name: 'Mode One' });
    LDV.addMode(p, eut.id, { name: 'Mode B' });
    const eut2 = LDV.addEut(p, { name: 'EUT Two' });
    LDV.addMode(p, eut2.id, { name: 'Mode Two' });
    for (let i = 1; i <= 24; i++) {
      LDV.addTest(p, { eutId: eut.id, modeId: mode.id, name: 'Test ' + String(i).padStart(2, '0') });
    }
    tgRender();
    return Object.keys(p.tests).length;
  })()`);
  check('seeded 24 tests', seeded === 24, String(seeded));

  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');
  const listSel = '#tg-dialog-body .tg-list';
  const scrollable = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    return list ? list.scrollHeight > list.clientHeight + 20 : false;
  })()`);
  check('the manage list scrolls', scrollable);

  // ---- folding an EUT or a mode ----
  const tree = await page.eval(`(() => {
    const body = document.getElementById('tg-dialog-body');
    const euts = [...body.querySelectorAll('[data-tg-manage-node="eut"]')];
    const first = euts[0];
    const modes = first ? [...first.querySelectorAll('[data-tg-manage-node="mode"]')] : [];
    window.__tgManageNode = first;
    return {
      euts: euts.map((node) => node.querySelector('input[data-tg-rename="eut"]').value),
      modes: modes.map((node) => node.querySelector('input[data-tg-rename="mode"]').value),
      eutToggles: euts.filter((node) => node.querySelector('[data-tg-manage-toggle="eut"]')).length,
      modeToggles: modes.filter((node) => node.querySelector('[data-tg-manage-toggle="mode"]')).length,
    };
  })()`);
  check('every EUT and operating mode has a fold toggle',
    tree.euts.length === 2 && tree.eutToggles === 2 && tree.modes.length === 2 && tree.modeToggles === 2,
    JSON.stringify(tree));

  const foldedMode = await page.eval(`(() => {
    const body = document.getElementById('tg-dialog-body');
    const firstEut = body.querySelector('[data-tg-manage-node="eut"]');
    const modes = [...firstEut.querySelectorAll('[data-tg-manage-node="mode"]')];
    const firstMode = modes[0];
    const secondMode = modes[1];
    const visible = (el) => !!(el && el.offsetParent);
    firstMode.querySelector('[data-tg-manage-toggle="mode"]').click();
    return {
      collapsed: firstMode.dataset.collapsed,
      expanded: firstMode.querySelector('[data-tg-manage-toggle="mode"]').getAttribute('aria-expanded'),
      testCount: firstMode.querySelectorAll('input[data-tg-rename="test"]').length,
      testsHidden: [...firstMode.querySelectorAll('input[data-tg-rename="test"]')].every((el) => !visible(el)),
      footerVisible: visible(firstMode.querySelector('[data-tg-add-test]')),
      otherModeVisible: visible(secondMode.querySelector('input[data-tg-rename="mode"]')),
      rebuilt: window.__tgManageNode.isConnected !== true,
    };
  })()`);
  check('folding a mode hides its tests but keeps its + Test row',
    foldedMode.collapsed === 'true' && foldedMode.expanded === 'false' && foldedMode.testCount === 24
      && foldedMode.testsHidden && foldedMode.footerVisible && foldedMode.otherModeVisible,
    JSON.stringify(foldedMode));
  check('folding a mode does not rebuild the dialog', foldedMode.rebuilt === false, JSON.stringify(foldedMode));

  const foldedEut = await page.eval(`(() => {
    const body = document.getElementById('tg-dialog-body');
    const euts = [...body.querySelectorAll('[data-tg-manage-node="eut"]')];
    const first = euts[0];
    const second = euts[1];
    const modes = [...first.querySelectorAll('[data-tg-manage-node="mode"]')];
    const visible = (el) => !!(el && el.offsetParent);
    first.querySelector('[data-tg-manage-toggle="eut"]').click();
    return {
      collapsed: first.dataset.collapsed,
      expanded: first.querySelector('[data-tg-manage-toggle="eut"]').getAttribute('aria-expanded'),
      modesHidden: modes.every((node) => !visible(node)),
      addModeVisible: visible(first.querySelector('[data-tg-add-mode]')),
      otherEutVisible: visible(second.querySelector('input[data-tg-rename="eut"]')),
      modeRemembered: modes[0].dataset.collapsed,
    };
  })()`);
  check('folding an EUT hides its modes but keeps its + Mode row',
    foldedEut.collapsed === 'true' && foldedEut.expanded === 'false' && foldedEut.modesHidden
      && foldedEut.addModeVisible && foldedEut.otherEutVisible,
    JSON.stringify(foldedEut));
  check('and the folded mode inside it stays folded', foldedEut.modeRemembered === 'true', JSON.stringify(foldedEut));

  const unfolded = await page.eval(`(() => {
    const body = document.getElementById('tg-dialog-body');
    const first = body.querySelector('[data-tg-manage-node="eut"]');
    const modes = [...first.querySelectorAll('[data-tg-manage-node="mode"]')];
    const visible = (el) => !!(el && el.offsetParent);
    first.querySelector('[data-tg-manage-toggle="eut"]').click();
    const modeStillFolded = modes[0].dataset.collapsed === 'true'
      && [...modes[0].querySelectorAll('input[data-tg-rename="test"]')].every((el) => !visible(el));
    modes[0].querySelector('[data-tg-manage-toggle="mode"]').click();
    return {
      modeStillFolded,
      modeExpanded: modes[0].dataset.collapsed === 'false',
      testsVisible: [...modes[0].querySelectorAll('input[data-tg-rename="test"]')].every((el) => visible(el)),
      otherModeVisible: visible(modes[1].querySelector('input[data-tg-rename="mode"]')),
    };
  })()`);
  check('expanding the EUT remembers the mode was folded, and expanding the mode brings its tests back',
    unfolded.modeStillFolded && unfolded.modeExpanded && unfolded.testsVisible && unfolded.otherModeVisible,
    JSON.stringify(unfolded));
  const testInputSel = `${listSel} input[data-tg-rename="test"]`;

  // Programmatic change (Enter/blur) must not rebuild the dialog.
  await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    list.scrollTop = 260;
    return list.scrollTop;
  })()`);
  const anchored = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    const inputs = [...list.querySelectorAll('input[data-tg-rename="test"]')];
    const target = inputs[8];
    target.focus({ preventScroll: true });
    target.value = 'Test 09 renamed';
    target.dispatchEvent(new Event('change', { bubbles: true }));
    return { scrollTop: list.scrollTop, connected: list.isConnected, active: document.activeElement === target };
  })()`);
  await sleep(150);
  const afterRename = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    return { scrollTop: list.scrollTop, active: document.activeElement ? document.activeElement.getAttribute('data-tg-rename') : null };
  })()`);
  check('renaming keeps the list scroll position',
    anchored.scrollTop === 260 && afterRename.scrollTop === 260,
    JSON.stringify({ anchored, afterRename }));
  check('renaming keeps focus in the same input', afterRename.active === 'test',
    JSON.stringify({ anchored, afterRename }));

  const staged = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    const input = list.querySelectorAll('input[data-tg-rename="test"]')[8];
    const project = projectState.project;
    return {
      id: input.dataset.id,
      inputValue: input.value,
      projectName: project.tests[input.dataset.id] ? project.tests[input.dataset.id].name : null,
    };
  })()`);
  check('a rename is only staged until Done',
    staged.inputValue === 'Test 09 renamed' && staged.projectName === 'Test 09',
    JSON.stringify(staged));

  // Typed text that has not been blurred yet must survive a backdrop click, and the window
  // must refuse that click with a shake instead of closing.
  await mouseClick(page, await elementRect(page, testInputSel, 8));
  await page.eval('document.activeElement.select()');
  await page.cdp.send('Input.insertText', { text: 'Test 09 outside' });
  await mouseClick(page, { x: 20, y: 20 });
  const refused = await page.eval(`(() => {
    const overlay = document.getElementById('tg-modal-overlay');
    const dialog = document.getElementById('tg-dialog');
    const input = document.querySelectorAll(${JSON.stringify(testInputSel)})[8];
    return {
      open: overlay.hidden === false,
      shaking: dialog.classList.contains('tg-dialog-refuse'),
      animation: getComputedStyle(dialog).animationName,
      value: input ? input.value : null,
      scrollTop: document.querySelector(${JSON.stringify(listSel)}).scrollTop,
      projectName: projectState.project.tests[${JSON.stringify(staged.id)}].name,
    };
  })()`);
  check('clicking outside shakes the window instead of closing it',
    refused.open && refused.shaking && refused.animation === 'tg-dialog-shake',
    JSON.stringify(refused));
  check('and the typed rename is still in the window',
    refused.value === 'Test 09 outside' && refused.projectName === 'Test 09' && refused.scrollTop === 260,
    JSON.stringify(refused));
  await sleep(520);
  const settled = await page.eval(`(() => ({
    open: document.getElementById('tg-modal-overlay').hidden === false,
    shaking: document.getElementById('tg-dialog').classList.contains('tg-dialog-refuse'),
  }))()`);
  check('the shake settles and the window stays open', settled.open && !settled.shaking, JSON.stringify(settled));

  // The real gesture: edit one test, then click straight into the next one to rename it.
  // Each test row is now two lines tall (name + meta), so pick the rows that are really
  // inside the scrolled viewport instead of assuming a fixed index is on screen.
  await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    list.scrollTop = 260;
    return list.scrollTop;
  })()`);
  const visibleRows = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    const bounds = list.getBoundingClientRect();
    const inputs = [...list.querySelectorAll('input[data-tg-rename="test"]')];
    const seen = [];
    inputs.forEach((input, index) => {
      const r = input.getBoundingClientRect();
      const x = r.left + Math.min(r.width / 2, 40);
      const y = r.top + r.height / 2;
      if (y < bounds.top + 6 || y > bounds.bottom - 6) return;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !hit.closest('input[data-tg-rename="test"]')) return;
      seen.push({ index, x, y });
    });
    return seen;
  })()`);
  check('two test rows are visible in the scrolled list', visibleRows.length >= 2, JSON.stringify(visibleRows));
  const firstRow = visibleRows[0];
  const nextRow = visibleRows[1];
  await mouseClick(page, firstRow);
  await page.eval(`document.activeElement.select()`);
  await page.cdp.send('Input.insertText', { text: 'Test 09 clicked' });
  await mouseClick(page, nextRow);
  await sleep(150);
  const clicked = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    const inputs = [...list.querySelectorAll('input[data-tg-rename="test"]')];
    const active = document.activeElement;
    return {
      scrollTop: list.scrollTop,
      activeIndex: inputs.indexOf(active),
      firstName: inputs[${firstRow.index}] ? inputs[${firstRow.index}].value : null,
      focusedTest: active && active.dataset ? active.dataset.tgRename : null,
    };
  })()`);
  check('clicking the next test keeps the scroll position', clicked.scrollTop === 260, JSON.stringify(clicked));
  check('the clicked test takes focus (not the first row)', clicked.focusedTest === 'test' && clicked.activeIndex > 0, JSON.stringify(clicked));
  check('the first edit was committed before the click', clicked.firstName === 'Test 09 clicked', JSON.stringify(clicked));

  // Moving a row still rebuilds the dialog; it must not snap the list to the top either.
  const moved = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    const bounds = list.getBoundingClientRect();
    const names = [...list.querySelectorAll('input[data-tg-rename="test"]')].map((i) => i.value);
    const buttons = [...list.querySelectorAll('[data-tg-move="test"][data-dir="-1"]')];
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      const y = rect.top + rect.height / 2;
      if (y < bounds.top + 4 || y > bounds.bottom - 4) continue;
      const row = button.closest('.tg-list-row');
      const name = row.querySelector('input[data-tg-rename="test"]').value;
      const index = names.indexOf(name);
      if (index <= 0) continue;
      button.click();
      return { name, above: names[index - 1] };
    }
    return null;
  })()`);
  await sleep(150);
  const afterMove = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(listSel)});
    return {
      scrollTop: list.scrollTop,
      names: [...list.querySelectorAll('input[data-tg-rename="test"]')].map((i) => i.value),
    };
  })()`);
  check('moving a test keeps the list scroll position', !!moved && afterMove.scrollTop === 260,
    JSON.stringify({ moved, afterMove: { scrollTop: afterMove.scrollTop } }));
  check('and the moved test is now above the one it swapped with',
    !!moved && afterMove.names.indexOf(moved.name) !== -1 && afterMove.names.indexOf(moved.above) !== -1
      && afterMove.names.indexOf(moved.name) < afterMove.names.indexOf(moved.above),
    JSON.stringify({ moved, names: afterMove.names.slice(0, 14) }));

  // Still nothing in the project: both the rename and the order exist only in the draft.
  const liveDuring = await page.eval(`(() => {
    const p = projectState.project;
    const modeId = Object.values(p.modes)[0].id;
    return LDV.testsForMode(p, modeId).map((t) => t.name);
  })()`);
  check('the live project is untouched while the window is open',
    liveDuring.indexOf('Test 09 clicked') === -1
      && liveDuring.indexOf('Test 06') < liveDuring.indexOf('Test 07'),
    JSON.stringify({ liveDuring: liveDuring.slice(0, 12) }));

  // Done is the only thing that commits.
  await page.click('#tg-manage-done');
  const committed = await page.eval(`(() => {
    const p = projectState.project;
    const modeId = Object.values(p.modes)[0].id;
    const names = LDV.testsForMode(p, modeId).map((t) => t.name);
    return {
      closed: document.getElementById('tg-modal-overlay').hidden === true,
      names,
      cardNames: [...document.querySelectorAll('#tg-test-list .tg-test-name')].map((e) => e.textContent),
    };
  })()`);
  check('Done closes the window and saves the renames',
    committed.closed && committed.names.indexOf('Test 09 clicked') !== -1,
    JSON.stringify({ closed: committed.closed, names: committed.names.slice(0, 12) }));
  check('Done also saves the order and the Tests card follows',
    !!moved && committed.names.indexOf(moved.name) !== -1 && committed.names.indexOf(moved.above) !== -1
      && committed.names.indexOf(moved.name) < committed.names.indexOf(moved.above)
      && committed.cardNames.indexOf('Test 09 clicked') !== -1,
    JSON.stringify({ moved, names: committed.names.slice(0, 12), card: committed.cardNames.slice(0, 12) }));

  // × discards whatever was staged, including an edit still sitting in a focused input.
  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');
  const beforeDiscard = await page.eval(`(() => {
    const input = document.querySelectorAll(${JSON.stringify(testInputSel)})[0];
    return { id: input.dataset.id, name: input.value };
  })()`);
  await mouseClick(page, await elementRect(page, testInputSel, 0));
  await page.eval('document.activeElement.select()');
  await page.cdp.send('Input.insertText', { text: 'Discard me' });
  await mouseClick(page, await elementRect(page, '#tg-dialog-close'));
  await sleep(150);
  const discarded = await page.eval(`(() => ({
    closed: document.getElementById('tg-modal-overlay').hidden === true,
    projectNames: Object.values(projectState.project.tests).map((t) => t.name),
    cardNames: [...document.querySelectorAll('#tg-test-list .tg-test-name')].map((e) => e.textContent),
  }))()`);
  check('× closes the window and discards the edit',
    discarded.closed && discarded.projectNames.indexOf('Discard me') === -1,
    JSON.stringify({ closed: discarded.closed }));
  check('the discarded edit is not in the project or the Tests card',
    discarded.projectNames.indexOf('Discard me') === -1 && discarded.cardNames.indexOf('Discard me') === -1,
    JSON.stringify({ project: discarded.projectNames.slice(0, 6), card: discarded.cardNames.slice(0, 6) }));
  await page.click('#tg-manage-open');
  const reopened = await page.eval(`(() => {
    const input = document.querySelectorAll(${JSON.stringify(testInputSel)})[0];
    return { id: input.dataset.id, value: input.value };
  })()`);
  check('reopening shows the saved name, not the discarded one',
    reopened.id === beforeDiscard.id && reopened.value === beforeDiscard.name,
    JSON.stringify({ beforeDiscard, reopened }));
  const freshTree = await page.eval(`(() => {
    const toggles = [...document.querySelectorAll('#tg-dialog-body [data-tg-manage-toggle]')];
    return {
      total: toggles.length,
      folded: toggles.filter((toggle) => toggle.getAttribute('aria-expanded') === 'false').length,
    };
  })()`);
  check('reopening Manage starts with every group expanded',
    freshTree.total > 0 && freshTree.folded === 0, JSON.stringify(freshTree));
  await page.click('#tg-dialog-close');

  // ---- Tests card: inline rename followed by clicking another row ----
  const cardList = '#tg-test-list';
  await page.eval(`document.querySelector(${JSON.stringify(cardList)}).scrollTop = 90`);
  const rowBefore = await page.eval(`(() => {
    const list = document.querySelector(${JSON.stringify(cardList)});
    return { scrollTop: list.scrollTop, rows: list.querySelectorAll('.tg-test-row').length };
  })()`);
  check('the tests card list scrolls', rowBefore.rows === 24 && rowBefore.scrollTop === 90, JSON.stringify(rowBefore));

  // First press opens the test; a second press inside the double-click window starts a rename.
  const rowSel = `${cardList} .tg-test-row`;
  const renameRow = 5;
  await mouseClick(page, await elementRect(page, rowSel, renameRow));
  await sleep(60);
  await mouseClick(page, await elementRect(page, rowSel, renameRow));
  await sleep(80);
  const editing = await page.eval(`(() => {
    const input = document.activeElement;
    return {
      className: input ? input.className : '',
      value: input && input.tagName === 'INPUT' ? input.value : null,
      scrollTop: document.querySelector(${JSON.stringify(cardList)}).scrollTop,
    };
  })()`);
  check('a double press opens the inline rename input', /tg-inline-rename/.test(editing.className), JSON.stringify(editing));
  check('opening the rename does not jump the card list', editing.scrollTop === 90, JSON.stringify(editing));

  if (/tg-inline-rename/.test(editing.className)) {
    await page.eval('document.activeElement.select()');
    await page.cdp.send('Input.insertText', { text: 'Inline renamed row' });
    // Pick a row that is actually inside the scrolled viewport: clicks at a rect below the
    // list would land on the workspace behind it and test nothing.
    const target = await page.eval(`(() => {
      const list = document.querySelector(${JSON.stringify(cardList)});
      const bounds = list.getBoundingClientRect();
      const rows = [...list.querySelectorAll('.tg-test-row')];
      for (let i = ${renameRow} + 1; i < rows.length; i++) {
        const rect = rows[i].getBoundingClientRect();
        const x = rect.left + Math.min(rect.width / 2, 40);
        const y = rect.top + rect.height / 2;
        if (y < bounds.top + 4 || y > bounds.bottom - 4) continue;
        const hit = document.elementFromPoint(x, y);
        return { index: i, x, y, testId: rows[i].dataset.testId, hitRow: !!(hit && hit.closest('.tg-test-row')) };
      }
      return null;
    })()`);
    check('found a visible row to click', !!target && target.hitRow, JSON.stringify(target));
    const beforeClick = await page.eval(`document.querySelector(${JSON.stringify(cardList)}).scrollTop`);
    if (target) await mouseClick(page, target);
    await sleep(200);
    const afterClick = await page.eval(`(() => {
      const list = document.querySelector(${JSON.stringify(cardList)});
      const rows = [...list.querySelectorAll('.tg-test-row')];
      const active = rows.find(r => r.getAttribute('aria-selected') === 'true');
      return {
        scrollTop: list.scrollTop,
        activeTestId: active ? active.dataset.testId : null,
        firstName: (rows[${renameRow}] ? rows[${renameRow}].querySelector('.tg-test-name') : {}).textContent,
        editing: !!document.querySelector('.tg-inline-rename'),
      };
    })()`);
    check('clicking another test keeps the card list scroll position', afterClick.scrollTop === beforeClick, JSON.stringify({ beforeClick, afterClick }));
    check('the inline rename was committed', afterClick.firstName === 'Inline renamed row' && afterClick.editing === false, JSON.stringify(afterClick));
    check('the clicked test became the open one', !!target && afterClick.activeTestId === target.testId, JSON.stringify({ target, afterClick }));
  }

  // ---- Delete is staged too: the project keeps the test until Done ----
  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');
  const doomed = await page.eval(`(() => {
    const id = projectState.project.currentTestId;
    const button = [...document.querySelectorAll('#tg-dialog-body [data-tg-del="test"]')]
      .find((b) => b.dataset.id === id);
    const input = button ? button.closest('.tg-list-row').querySelector('input[data-tg-rename="test"]') : null;
    const graphs = Object.keys(projectState.project.graphs)
      .filter((gid) => projectState.project.graphs[gid].testId === id);
    if (button) button.click();
    return { id, name: input ? input.value : null, graphs: graphs.length };
  })()`);
  await sleep(150);
  const stagedDelete = await page.eval(`(() => ({
    projectHas: !!projectState.project.tests[${JSON.stringify(doomed.id)}],
    draftRows: document.querySelectorAll('#tg-dialog-body input[data-tg-rename="test"]').length,
    dirty: !!(tgUi.manageDraft && tgUi.manageDraft.dirty),
  }))()`);
  check('deleting a test is staged until Done',
    stagedDelete.projectHas === true && stagedDelete.dirty === true && stagedDelete.draftRows === 23,
    JSON.stringify({ stagedDelete, doomed }));
  await page.click('#tg-manage-done');
  const afterDelete = await page.eval(`(() => {
    const p = projectState.project;
    return {
      projectHas: !!p.tests[${JSON.stringify(doomed.id)}],
      graphsLeft: Object.keys(p.graphs).filter((gid) => p.graphs[gid].testId === ${JSON.stringify(doomed.id)}).length,
      testCount: Object.keys(p.tests).length,
    };
  })()`);
  check('Done removes the deleted test and its views',
    afterDelete.projectHas === false && afterDelete.graphsLeft === 0 && afterDelete.testCount === 23,
    JSON.stringify({ doomed, afterDelete }));

  // A footer action that opens another dialog must carry the staged edit with it, not drop it.
  await page.click('#tg-manage-open');
  await page.waitFor('document.getElementById("tg-modal-overlay").hidden === false');
  const keptRename = await page.eval(`(() => {
    const input = document.querySelectorAll(${JSON.stringify(testInputSel)})[0];
    const id = input.dataset.id;
    input.focus();
    input.value = 'Kept before add';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#tg-dialog-body [data-tg-add-test]').click();
    return id;
  })()`);
  await page.waitFor('document.getElementById("tg-dialog-title").textContent.includes("1 of 2")', { timeoutMs: 5000 });
  const keptName = await page.eval(`projectState.project.tests[${JSON.stringify(keptRename)}].name`);
  check('opening Add test from Manage keeps the staged rename', keptName === 'Kept before add', keptName);
  await page.click('#tg-add-cancel');

  await browser.close();
} finally {
  if (browser) await browser.close();
  await new Promise((ok) => server.close(ok));
}
process.exit(failures ? 1 : 0);
