// Mobile touch walkthrough of the View Mode card at 390px.
//
//   CHROME_PATH=/usr/bin/chromium node tests/e2e/mobile-view-mode.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './cdp.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8945);
const CDP_PORT = Number(process.env.CDP_PORT || 9645);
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
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await page.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 800 });
  await page.eval(`indexedDB.deleteDatabase('labviewer-blobstore'); localStorage.clear(); true`);
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1400 });
  await page.waitFor(`typeof createNewProject === 'function' && !!window.LDV`, { timeoutMs: 30000 });

  await page.eval(`(() => { createNewProject('Mobile viewmode'); return true; })()`);
  await sleep(800);
  await page.eval(`(() => {
    const s = document.getElementById('view-mode-mode');
    if (s) { s.value = 'envelope'; s.dispatchEvent(new Event('change', { bubbles: true })); }
    return true;
  })()`);
  await sleep(400);

  const boxesOf = (sel) => page.eval(`Array.from(document.querySelectorAll(${JSON.stringify(sel)})).filter(el => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }).map(el => {
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  })`);
  const pageOverflow = () => page.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
  const allBig = (list, minW, minH) => list.length > 0 && list.every((b) => b.w >= minW && b.h >= minH);

  check('the emulated phone reports a coarse pointer', await page.eval(`matchMedia('(pointer: coarse)').matches`));
  check('the page has no sideways overflow at 390px', (await pageOverflow()) <= 1, `overflow=${await pageOverflow()}`);

  const selects = await boxesOf('.card[data-resize-key="view-mode"] select');
  check('view-mode selects are at least 32px tall', allBig(selects, 40, 32), JSON.stringify(selects));

  const ranges = await boxesOf('.card[data-resize-key="view-mode"] input[type="range"]');
  check('view-mode range sliders are at least 24px tall', allBig(ranges, 40, 24), JSON.stringify(ranges));

  const checks = await boxesOf('.card[data-resize-key="view-mode"] input[type="checkbox"]');
  check('view-mode checkboxes are at least 24x24', allBig(checks, 24, 24), JSON.stringify(checks));

  const labels = await boxesOf('.card[data-resize-key="view-mode"] .checkbox-label');
  check('view-mode checkbox labels are at least 32px tall', allBig(labels, 40, 32), JSON.stringify(labels));

  await browser.close();
} finally {
  server.close();
}
process.exit(failures ? 1 : 0);