// End-to-end check that a modal dialog owns the keyboard while it is open: focus lands
// inside it, Tab/Shift+Tab wrap around its controls instead of walking into the page
// behind, and closing it hands focus back to the button that opened it.
//
//   node tests/e2e/dialog-focus.e2e.mjs
//   PORT=8831 CDP_PORT=9431 node tests/e2e/dialog-focus.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8831);
const CDP_PORT = Number(process.env.CDP_PORT || 9431);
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

async function press(page, key, code, keyCode, modifiers = 0) {
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await page.cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode,
  });
  await sleep(60);
}

// Describes where focus currently is, without needing to know the dialog's markup.
const FOCUS_STATE = `(() => {
  const active = document.activeElement;
  const dialog = document.getElementById('tg-dialog');
  return {
    inDialog: !!active && dialog.contains(active),
    id: active ? (active.id || active.tagName.toLowerCase()) : null,
    insideOverlay: !!active && document.getElementById('tg-modal-overlay').contains(active),
    dialogHidden: document.getElementById('tg-modal-overlay').hidden,
  };
})()`;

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
    const g = LDV.createGraphShape('g1', 'Horizontal view', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    const freqs = [];
    const amps = [];
    for (let i = 0; i <= 100; i++) {
      freqs.push(30 * Math.pow(1000 / 30, i / 100));
      amps.push(35 + 4 * Math.sin(i / 19));
    }
    g.traces = [{ id: 'g1-t', label: 'Emission', borderColor: '#2563eb', hidden: false, freqs, amps }];
    const p = LDV.normalizeProjectShape({
      name: 'Dialog focus', currentGraphId: 'g1', graphs: {}, sharedFieldKeys: [], sharedDoc: {},
      defaultViewport: LDV.createDefaultViewport(), showManualMarkers: true,
    });
    projectState.project = p;
    const eut = LDV.addEut(p, { name: 'EUT A', serial: 'A1' });
    const mode = LDV.addMode(p, eut.id, { name: 'Full Load' });
    const test = LDV.addTest(p, {
      eutId: eut.id, modeId: mode.id, name: 'Radiated test', standard: 'CISPR 11', rangeMin: 30, rangeMax: 1000,
    });
    g.testId = test.id;
    g.viewKind = 'horizontal';
    p.graphs.g1 = g;
    p.currentGraphId = 'g1';
    tgResetForProject();
    loadGraphIntoUI('g1');
    tgRender();
    updateProjectDisplay();
    return true;
  })()`);

  const openerVisible = await page.eval(`(() => {
    const b = document.getElementById('tg-add-test');
    return !!b && b.getClientRects().length > 0;
  })()`);
  check('the Add test control is on screen', openerVisible);

  await page.eval(`(() => {
    const b = document.getElementById('tg-add-test');
    b.focus();
    b.click();
    return true;
  })()`);
  await sleep(100);
  const opened = await page.eval(FOCUS_STATE);
  check('opening the dialog moves focus inside it', opened.inDialog && !opened.dialogHidden, JSON.stringify(opened));

  // Walk the whole tab order twice; every stop must stay inside the dialog.
  const outsideStops = [];
  for (let i = 0; i < 30; i++) {
    await press(page, 'Tab', 'Tab', 9);
    const state = await page.eval(FOCUS_STATE);
    if (!state.insideOverlay) outsideStops.push({ step: i, id: state.id });
  }
  check('Tab never leaves the open dialog', outsideStops.length === 0, JSON.stringify(outsideStops.slice(0, 3)));

  // Shift+Tab from the first control wraps to the last instead of leaving.
  const wrap = await page.eval(`(() => {
    const dialog = document.getElementById('tg-dialog');
    const list = Array.from(dialog.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), '
      + 'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
    list[0].focus();
    return { count: list.length, firstId: list[0].id, lastId: list[list.length - 1].id };
  })()`);
  await press(page, 'Tab', 'Tab', 9, 8);
  const wrapped = await page.eval(FOCUS_STATE);
  check('Shift+Tab from the first control wraps to the last',
    wrapped.id === wrap.lastId, JSON.stringify({ wrap, wrapped }));

  // Escape closes the dialog and focus returns to the button that opened it.
  await press(page, 'Escape', 'Escape', 27);
  const closed = await page.eval(`(() => ({
    hidden: document.getElementById('tg-modal-overlay').hidden,
    focusedId: document.activeElement && document.activeElement.id,
  }))()`);
  check('Escape closes the dialog', closed.hidden, JSON.stringify(closed));
  check('closing the dialog returns focus to its opener', closed.focusedId === 'tg-add-test', JSON.stringify(closed));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nAll dialog focus checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
