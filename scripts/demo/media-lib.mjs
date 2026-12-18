// Shared setup for the README media scripts: serve the repo, open headless Chromium at a
// fixed size, and open the synthetic sample project through the app's own importer.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from '../../tests/e2e/cdp.mjs';

export const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.csv': 'text/csv', '.lvproj': 'application/gzip',
};

export async function openApp({ width = 1280, height = 800, scale = 1, httpPort = 8851, cdpPort = 9451 } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok) => server.listen(httpPort, '127.0.0.1', ok));
  const browser = await launch({ port: cdpPort, extraArgs: [`--window-size=${width},${height}`] });
  const page = await browser.newPage();
  await page.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });
  const url = `http://127.0.0.1:${httpPort}/graph_viewer.html`;
  await page.goto(url, { waitMs: 1500 });
  await page.eval('localStorage.clear()');
  await page.goto(url, { waitMs: 1500 });
  await page.eval('typeof applyTheme === "function" && applyTheme("light")');
  await page.eval(`(async () => {
    window.confirm = () => true;
    const bytes = await (await fetch('/samples/demo-project.lvproj')).arrayBuffer();
    await importProjectFile(new File([bytes], 'demo-project.lvproj'));
    projectDirty = false; setProjectStatus('saved');
  })()`);
  await sleep(1500);
  return {
    page, url,
    async close() { await browser.close(); server.close(); },
  };
}

/** Set files on an <input type=file> through CDP, as a user picking them would. */
export async function setFiles(page, selector, paths) {
  const { root } = await page.cdp.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  await page.cdp.send('DOM.setFileInputFiles', { nodeId, files: paths });
}

export { sleep };
