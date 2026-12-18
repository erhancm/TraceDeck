// Layout check for the password gate on short and phone viewports.
//
//   cd server && npx wrangler dev --port 8788 --local --var RATE_LIMIT_PER_MIN:0
//   node tests/e2e/share-gate-fit.e2e.mjs http://localhost:8788
//
// The gate is a fixed overlay with a marketing panel beside the unlock card. When the
// card stack was taller than the window, the overlay centred it and clipped the top:
// the badge and headline were off-screen and the overlay could not scroll. This drives a
// real password-protected /v/:token page at 800x600, 1366x768 and 390x844 and asserts
// that the gate's top is on screen, the password field is usable, and any overflowing
// content can be scrolled into view.
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BASE = (process.argv[2] || 'http://localhost:8788').replace(/\/+$/, '');
const TIL = fileURLToPath(new URL('../../data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL', import.meta.url));
const USER = 'gate-fit-e2e@example.com';
const PASSWORD = 'Correct-Horse-1';
const SHOTS = process.env.SHOT_DIR || '';
const PREFIX = process.env.SHOT_PREFIX || 'gate-fit';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const PASS = [];
const FAIL = [];

function check(name, ok, detail) {
  (ok ? PASS : FAIL).push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`);
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** Loads the editor, opens the import workspace and commits one trace. */
async function importOneTrace(page) {
  await page.goto(BASE + '/graph_viewer.html', { waitMs: 1800 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await setFileInput(page, '#import-ws-input', [TIL]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.eval(`(() => { const h = document.querySelector('#iws-file-list .iws-file-head'); if (h) h.click(); })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-tab[data-tab="manual"]').length === 1`, { timeoutMs: 30000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-tab[data-tab="manual"]').click()`);
  await page.waitFor(`document.querySelectorAll('#iws-trace-list .iws-trace-row').length > 0`, { timeoutMs: 30000 });
  await sleep(200);
  await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row'))
      .find(r => (r.querySelector('.til-badge') || {}).textContent === 'Trace');
    if (row) row.click();
  })()`);
  await sleep(250);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(350);
  await page.click('#iws-commit');
  await sleep(1800);
}

/** Gate geometry + reachability for the current viewport. */
const MEASURE = `(() => {
  const o = document.getElementById('share-gate-overlay');
  if (!o) return null;
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), height: Math.round(b.height) }; };
  const cs = getComputedStyle(o);
  const input = o.querySelector('#share-gate-password');
  const card = o.querySelector('.share-gate-card');
  const before = { shell: r(o.querySelector('.share-gate-shell')), input: r(input), scrollTop: o.scrollTop };
  o.scrollTop = o.scrollHeight;
  const atBottom = { scrollTop: o.scrollTop, card: r(card), input: r(input) };
  o.scrollTop = 0;
  const ib = input.getBoundingClientRect();
  return {
    viewport: { w: innerWidth, h: innerHeight },
    shell: before.shell,
    input: before.input,
    overflowY: cs.overflowY,
    scrollHeight: o.scrollHeight,
    clientHeight: o.clientHeight,
    scrollable: o.scrollHeight > o.clientHeight + 1,
    maxScroll: atBottom.scrollTop,
    atBottom,
    inputVisible: ib.top >= 0 && ib.bottom <= innerHeight && ib.left >= 0 && ib.right <= innerWidth,
    overlayWidth: o.getBoundingClientRect().width,
  };
})()`;

const VIEWER = `(() => ({
  gated: document.body.classList.contains('share-gate-active'),
  viewOnly: document.body.classList.contains('view-only'),
  traces: (window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces || []).length,
}))()`;

let browserA;
let browserB;
try {
  browserA = await launch({ port: 9431, headless: true });
  const page = await browserA.newPage();
  await importOneTrace(page);
  await page.click('#btn-share');
  await sleep(250);
  await page.eval(`(() => { const d = document.querySelector('.share-advanced'); if (d && !d.open) d.open = true; })()`);
  await page.fill('#share-password', PASSWORD);
  await page.fill('#share-dev-user', USER);
  await page.click('#btn-share-generate');
  await page.waitFor(`document.getElementById('share-result').classList.contains('active')`, { timeoutMs: 20000 });
  const url = await page.eval(`document.getElementById('share-link-output').value`);
  const token = url.split('/v/')[1];
  check('share dialog produced a password link', !!token, url);

  browserB = await launch({ port: 9432, headless: true });
  const sizes = [[800, 600], [1366, 768], [390, 844]];
  let lastPage = null;
  for (const [w, h] of sizes) {
    const p = await browserB.newPage();
    await p.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
    await p.goto(BASE + '/v/' + token, { waitMs: 2500 });
    await p.waitFor(`!!document.getElementById('share-gate-overlay')`, { timeoutMs: 15000 });
    await sleep(300);
    const m = await p.eval(MEASURE);
    if (SHOTS) await p.screenshot(join(SHOTS, `${PREFIX}-${w}x${h}.png`));
    const label = `${w}x${h}`;
    check(`${label}: gate top is on screen (shell top >= 0)`, m.shell.top >= 0, m);
    check(`${label}: the password field is inside the viewport`, m.inputVisible, m.input);
    check(`${label}: the overlay is a scroll container, not a clipping box`,
      m.overflowY === 'auto' && (!m.scrollable || m.maxScroll > 0), m);
    if (m.scrollable) {
      check(`${label}: scrolled to the bottom, the card is fully visible`,
        m.atBottom.card.bottom <= h && m.atBottom.input.bottom <= h, m.atBottom);
    } else {
      check(`${label}: the whole card fits without scrolling`,
        m.shell.top >= 0 && m.shell.bottom <= h, m.shell);
    }
    check(`${label}: the background page does not add a scrollbar gutter`,
      Math.round(m.overlayWidth) === w, m.overlayWidth);
    lastPage = p;
  }

  // The hidden decorative panel on short screens must not take the form with it.
  const unlocked = await lastPage.eval(`(() => {
    const input = document.getElementById('share-gate-password');
    if (!input) return { ok: false, why: 'no input' };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(PASSWORD)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#share-gate-overlay .share-gate-form').requestSubmit();
    return { ok: true };
  })()`);
  check('390x844: the form is still submittable', unlocked.ok, unlocked);
  await lastPage.waitFor(`!document.body.classList.contains('share-gate-active')`, { timeoutMs: 30000 });
  await lastPage.waitFor(`window.__labProject && window.__labProject.currentGraph && window.__labProject.currentGraph.traces.length > 0`, { timeoutMs: 20000 });
  const v = await lastPage.eval(VIEWER);
  check('390x844: the right password still unlocks the read-only view', !v.gated && v.viewOnly && v.traces === 1, v);
} finally {
  if (browserA) browserA.close && browserA.close();
  if (browserB) browserB.close && browserB.close();
  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`);
  process.exitCode = FAIL.length ? 1 : 0;
}
