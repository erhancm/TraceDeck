// End-to-end check that every dialog fits a phone viewport.
//
//   node tests/e2e/mobile-dialogs.e2e.mjs
//
// The regression this guards: the dialogs set a fixed width plus a percentage max-width
// (94vw / 96vw) while padding and border sat outside that width (content-box). On a phone
// the box was therefore 20–50px wider than the screen, clipped at both edges and hiding
// the close buttons.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HTTP_PORT = Number(process.env.PORT || 8795);
const CDP_PORT = Number(process.env.CDP_PORT || 9385);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript' };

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

const DIALOGS = [
  ['til-modal-overlay', 'til-modal-dialog'],
  ['import-ws-overlay', 'import-ws-dialog'],
  ['iws-graph-preview-overlay', 'iws-graph-preview-dialog'],
  ['share-modal-overlay', 'share-modal-dialog'],
  ['export-modal-overlay', 'export-modal-dialog'],
  ['project-modal-overlay', 'project-modal-dialog'],
];
const VIEWPORTS = [[360, 740], [390, 844], [768, 1024]];

const measure = (overlayId, dialogId) => `(() => {
  const overlay = document.getElementById(${JSON.stringify(overlayId)});
  const dialog = document.getElementById(${JSON.stringify(dialogId)});
  overlay.classList.add('active');
  const r = dialog.getBoundingClientRect();
  const cs = getComputedStyle(dialog);
  const de = document.documentElement;
  const result = {
    win: [innerWidth, innerHeight],
    left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10,
    width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10,
    display: cs.display, boxSizing: cs.boxSizing,
    docScrollW: de.scrollWidth, docClientW: de.clientWidth,
  };
  overlay.classList.remove('active');
  return result;
})()`;

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.eval(`localStorage.clear()`);

  for (const [w, h] of VIEWPORTS) {
    await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true });
    await sleep(200);
    for (const [overlayId, dialogId] of DIALOGS) {
      const m = await page.eval(measure(overlayId, dialogId));
      const fits = m.display !== 'none' && m.left >= -0.5 && m.right <= w + 0.5 && m.width > 0 && m.height <= h + 0.5;
      check(`${dialogId} fits ${w}×${h}`, fits, JSON.stringify(m));
      check(`${dialogId} adds no page scrollbar at ${w}`, m.docScrollW <= m.docClientW, `${m.docScrollW} > ${m.docClientW}`);
    }
  }

  // The real Import Workspace flow on a phone: button opens a dialog that fits, and its
  // footer actions stay inside the screen.
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: true });
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(500);
  const live = await page.eval(`(() => {
    const d = document.getElementById('import-ws-dialog');
    const r = d.getBoundingClientRect();
    const close = [...d.querySelectorAll('button')].find(b => /close/i.test(b.textContent || ''));
    const cr = close ? close.getBoundingClientRect() : null;
    return {
      left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width),
      closeInView: !!cr && cr.left >= 0 && cr.right <= innerWidth && cr.top >= 0 && cr.bottom <= innerHeight,
      docScrollW: document.documentElement.scrollWidth, docClientW: document.documentElement.clientWidth,
    };
  })()`);
  check('the Import Workspace opens inside a 360px phone', live.left >= 0 && live.right <= 360, JSON.stringify(live));
  check('its Close button is on screen', live.closeInView, JSON.stringify(live));
  check('the page does not scroll sideways while it is open', live.docScrollW <= live.docClientW, JSON.stringify(live));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
