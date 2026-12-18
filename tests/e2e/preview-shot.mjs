// Writes the import preview's two figures for one graph of the DO160D test, full resolution.
//
// The reference file is `data/20 - Radiated Emission TEST - DO160D.TIL`. This pulls the preview's
// canvases out of the running app — `canvas.toDataURL()`, so exactly the pixels the pane
// paints, not a screenshot of the dialog around them.
//
//   node tests/e2e/preview-shot.mjs                      # [H] Notch1, the notch window
//   CHIP=0 node tests/e2e/preview-shot.mjs               # the base [H] graph
//   OUT=preview-my-case node tests/e2e/preview-shot.mjs  # writes <OUT>-drawn.png / -tile.png
//
// `<OUT>-drawn.png` is this importer's figure (1600×1200); `<OUT>-tile.png` is TILE's own
// render, cut out of the one picture the .TIL stores — which shows whichever graph window TILE
// had open when the file was saved, so read the note the dialog puts under it.
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL = process.env.TIL || join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const CHIP = Number(process.env.CHIP || 11); // 11 is "[H] Notch1" in the DO160D test
const OUT = process.env.OUT || 'preview-do160d';
const HTTP_PORT = Number(process.env.PORT || 8803);
const CDP_PORT = Number(process.env.CDP_PORT || 9397);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.til': 'application/octet-stream', '.TIL': 'application/octet-stream',
};

const server = await new Promise((ok, fail) => {
  const s = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const file = join(repo, path === '/' ? 'graph_viewer.html' : path);
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  s.once('error', fail);
  s.listen(HTTP_PORT, '127.0.0.1', () => ok(s));
});

const browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 20000 });

  const grab = (selector) => `(() => {
    const c = document.querySelector('${selector}');
    return c && c.width > 0 ? c.toDataURL('image/png') : null;
  })()`;
  async function save(selector, name) {
    for (let i = 0; i < 90; i++) {
      const url = await page.eval(grab(selector));
      if (url) {
        await writeFile(join(repo, name), Buffer.from(url.split(',')[1], 'base64'));
        console.log('saved', name);
        return;
      }
      await sleep(1000);
    }
    throw new Error(`no canvas for ${selector}`);
  }

  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(500);
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#import-ws-input' });
  await page.cdp.send('DOM.setFileInputFiles', { files: [TIL], nodeId });

  // The card opens itself; wait until it offers the chip we want, then press it.
  for (let i = 0; i < 180; i++) {
    const chips = await page.eval(`(() => {
      const box = document.querySelectorAll('#iws-file-list .iws-file')[0];
      if (!box) return 0;
      if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
      return box.querySelectorAll('.iws-graph-chip').length;
    })()`);
    if (chips > CHIP) break;
    await sleep(1000);
  }
  await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
    box.querySelectorAll('.iws-graph-chip')[${CHIP}].click();
    return true;
  })()`);
  await sleep(600);
  console.log('graph:', await page.eval(`document.getElementById('iws-graph-preview-title').textContent`));
  await save('canvas.iws-gp-figure', `${OUT}-drawn.png`);
  await page.eval(`document.getElementById('iws-graph-preview-view').click()`);
  await save('canvas.iws-gp-shot', `${OUT}-tile.png`);
  await page.close();
} finally {
  await browser.close();
  server.close();
}
