// Browser walkthrough of the object preview overlays reached from Import Workspace
// rows (the eye button) and the stored .TIL screenshot: dialog naming, focus move
// and return, Escape, focus trap, toggle state and readable chart/data descriptions.
//
//   node tests/e2e/preview-a11y.e2e.mjs
//   PORT=8876 CDP_PORT=9456 node tests/e2e/preview-a11y.e2e.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const PORT = Number(process.env.PORT || 8876);
const CDP_PORT = Number(process.env.CDP_PORT || 9456);
const TIL_A = join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL');
const TIL_NAME_A = '01 - Sample A, Vertical, 30-1000 MHz.TIL';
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

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

async function press(page, key, code, keyCode, { shift = false } = {}) {
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: shift ? 8 : 0 };
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await page.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(140);
}

const AX_HELPERS = `window.__axName = function(el) {
  if (!el) return '';
  const lb = el.getAttribute('aria-labelledby');
  if (lb) {
    return lb.split(/\\s+/).map(id => { const n = document.getElementById(id); return n ? n.textContent.trim() : ''; })
      .filter(Boolean).join(' ').trim();
  }
  const al = el.getAttribute('aria-label');
  if (al) return al.trim();
  if (el.labels && el.labels.length) return Array.from(el.labels).map(l => l.textContent.replace(/\\s+/g, ' ').trim()).join(' ').trim();
  return (el.textContent || '').replace(/\\s+/g, ' ').trim() || (el.getAttribute('title') || '').trim();
};
window.__desc = function() {
  const a = document.activeElement;
  return a ? { id: a.id || '', cls: typeof a.className === 'string' ? a.className : '', key: (a.dataset || {}).focusKey || '',
    name: window.__axName(a), tag: a.tagName, inPreviewBar: !!(a.closest && a.closest('.iws-preview-bar')),
    inOverlay: !!(a.closest && a.closest('#til-preview-overlay, #iws-preview-overlay')) } : null;
};`;

let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  await page.eval(AX_HELPERS);

  await page.eval(`document.getElementById('btn-import-traces').focus()`);
  await page.click('#btn-import-traces');
  await sleep(350);
  await setFileInput(page, '#import-ws-input', [TIL_A]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 60000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).some(h => /trace/.test(h.textContent))`, { timeoutMs: 60000 });

  // Expand the file card and open Manual import so the object rows exist.
  await page.eval(`document.querySelector('.iws-file-toggle').click()`);
  await sleep(250);
  await page.eval(`(() => { const t = document.querySelector('#iws-file-list .iws-file-expanded [role="tab"][data-tab="manual"]'); if (t) t.click(); })()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-trace-row').length > 0`, { timeoutMs: 30000 });

  // ---- Object preview: pick a trace row's eye as the real opener ----
  const opener = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-trace-row'))
      .find(r => { const b = r.querySelector('.til-badge'); return b && /trace/i.test(b.textContent); });
    const eye = row && row.querySelector('.iws-eye');
    if (!eye) return null;
    eye.focus(); eye.click();
    return { key: eye.dataset.focusKey, name: eye.getAttribute('aria-label') };
  })()`);
  await page.waitFor(`(() => { const o = document.getElementById('til-preview-overlay'); return !!o && o.style.display === 'flex'; })()`, { timeoutMs: 5000 });
  await sleep(200);

  let st = await page.eval(`(() => {
    const ov = document.getElementById('til-preview-overlay');
    const d = document.getElementById('til-preview-dialog');
    const title = document.getElementById('til-preview-title');
    const desc = document.getElementById('til-preview-desc');
    const c = document.querySelector('#til-preview-content canvas[role="img"]');
    const imgBtn = document.getElementById('til-preview-image-btn');
    const txtBtn = document.getElementById('til-preview-text-btn');
    return {
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), labelledby: d.getAttribute('aria-labelledby'),
      describedby: d.getAttribute('aria-describedby'), dialogName: window.__axName(d),
      titleTag: title.tagName, titleText: title.textContent, activeId: document.activeElement && document.activeElement.id,
      descText: desc ? desc.textContent : '', descLive: desc && desc.getAttribute('aria-live'),
      imgPressed: imgBtn && imgBtn.getAttribute('aria-pressed'), txtPressed: txtBtn && txtBtn.getAttribute('aria-pressed'),
      canvas: c ? { label: c.getAttribute('aria-label'), tabIndex: c.tabIndex, points: c.dataset.points,
        xUnit: c.dataset.xUnit, yUnit: c.dataset.yUnit } : null,
      overlayDisplay: ov.style.display
    };
  })()`);
  check('object preview overlay is a labelled modal dialog and focuses its heading',
    st.role === 'dialog' && st.modal === 'true' && st.labelledby === 'til-preview-title'
      && st.describedby === 'til-preview-desc' && /^Preview — /.test(st.dialogName)
      && st.titleTag === 'H2' && st.activeId === 'til-preview-title',
    JSON.stringify(st));
  check('trace preview describes the chart in text and on the canvas',
    /^Line chart of /.test(st.descText) && /points/.test(st.descText) && /megahertz/.test(st.descText)
      && /decibel microvolts/.test(st.descText)
      && st.canvas && st.canvas.label === st.descText && st.canvas.tabIndex === 0
      && Number(st.canvas.points) > 0 && st.canvas.xUnit === 'MHz' && st.canvas.yUnit === 'dBuV',
    JSON.stringify({ desc: st.descText, canvas: st.canvas }));
  check('image mode is a pressed toggle with a live description',
    st.imgPressed === 'true' && st.txtPressed === 'false' && st.descLive === 'polite',
    JSON.stringify({ img: st.imgPressed, txt: st.txtPressed, live: st.descLive }));

  // Focus trap: Tab from the last control wraps to the first, Shift+Tab from first wraps back.
  await page.eval(`document.querySelector('#til-preview-content canvas[role="img"]').focus()`);
  await press(page, 'Tab', 'Tab', 9);
  let active = await page.eval(`window.__desc()`);
  check('Tab from the last preview control wraps to the first button',
    active.id === 'til-preview-image-btn' && active.inOverlay, JSON.stringify(active));
  await press(page, 'Tab', 'Tab', 9, { shift: true });
  active = await page.eval(`window.__desc()`);
  check('Shift+Tab from the first preview button wraps back to the last control',
    active.tag === 'CANVAS' && active.inOverlay, JSON.stringify(active));

  // Switch to Text: pressed state, description, focus and a focusable text table.
  await page.eval(`(() => { const b = document.getElementById('til-preview-text-btn'); b.focus(); b.click(); })()`);
  await sleep(200);
  st = await page.eval(`(() => {
    const pre = document.querySelector('#til-preview-content pre');
    return {
      activeId: document.activeElement && document.activeElement.id,
      imgPressed: document.getElementById('til-preview-image-btn').getAttribute('aria-pressed'),
      txtPressed: document.getElementById('til-preview-text-btn').getAttribute('aria-pressed'),
      desc: document.getElementById('til-preview-desc').textContent,
      preTab: pre && pre.tabIndex, preLabel: pre && pre.getAttribute('aria-label'),
      firstLine: pre && pre.textContent.split('\\n')[0]
    };
  })()`);
  check('Text toggles pressed state, updates the description and exposes a focusable data table',
    st.activeId === 'til-preview-text-btn' && st.imgPressed === 'false' && st.txtPressed === 'true'
      && /^Text preview of /.test(st.desc) && /rows of frequency and amplitude/.test(st.desc)
      && st.preTab === 0 && /^Data table for /.test(st.preLabel) && /^Freq\(MHz\)/.test(st.firstLine),
    JSON.stringify(st));

  await page.eval(`document.getElementById('til-preview-image-btn').click()`);
  await sleep(200);
  st = await page.eval(`(() => ({ img: document.getElementById('til-preview-image-btn').getAttribute('aria-pressed'),
    txt: document.getElementById('til-preview-text-btn').getAttribute('aria-pressed'),
    desc: document.getElementById('til-preview-desc').textContent,
    canvas: !!document.querySelector('#til-preview-content canvas[role="img"]') }))()`);
  check('switching back to Image restores the chart and its description',
    st.img === 'true' && st.txt === 'false' && /^Line chart of /.test(st.desc) && st.canvas,
    JSON.stringify(st));

  // Escape closes the preview only and returns focus to the row eye.
  await page.eval(`document.getElementById('til-preview-text-btn').focus()`);
  await press(page, 'Escape', 'Escape', 27);
  await sleep(320);
  st = await page.eval(`(() => ({
    display: document.getElementById('til-preview-overlay').style.display,
    workspace: getComputedStyle(document.getElementById('import-ws-overlay')).display !== 'none',
    active: window.__desc()
  }))()`);
  check('Escape closes the object preview, keeps the workspace open and returns focus to the eye',
    st.display === 'none' && st.workspace && st.active && st.active.key === opener.key,
    JSON.stringify({ opener, st }));

  // Reopen and close via the Close button; focus still returns to the eye.
  await page.eval(`(() => { const e = Array.from(document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-eye'))
    .find(b => b.dataset.focusKey === ${JSON.stringify(opener.key)}); if (e) { e.focus(); e.click(); } })()`);
  await page.waitFor(`document.getElementById('til-preview-overlay').style.display === 'flex'`, { timeoutMs: 5000 });
  await page.eval(`(() => { const b = document.getElementById('til-preview-close-btn'); b.focus(); b.click(); })()`);
  await sleep(300);
  active = await page.eval(`window.__desc()`);
  check('the Close button hides the object preview and restores the eye button focus',
    active.key === opener.key && active.inOverlay === false, JSON.stringify(active));

  // ---- Non-trace object defaults to text mode with the Image toggle hidden ----
  const nonTrace = await page.eval(`(() => {
    const row = Array.from(document.querySelectorAll('#iws-file-list .iws-file-expanded .iws-trace-row'))
      .find(r => { const b = r.querySelector('.til-badge'); return !b || !/trace|limit/i.test(b.textContent); });
    const eye = row && row.querySelector('.iws-eye');
    if (!eye) return null;
    eye.focus(); eye.click();
    return { key: eye.dataset.focusKey };
  })()`);
  if (nonTrace) {
    await page.waitFor(`document.getElementById('til-preview-overlay').style.display === 'flex'`, { timeoutMs: 5000 });
    await sleep(180);
    st = await page.eval(`(() => ({
      activeId: document.activeElement && document.activeElement.id,
      imgHidden: document.getElementById('til-preview-image-btn').style.display === 'none',
      txtPressed: document.getElementById('til-preview-text-btn').getAttribute('aria-pressed'),
      desc: document.getElementById('til-preview-desc').textContent,
      pre: !!document.querySelector('#til-preview-content pre'),
      axisLabel: (() => { const p = document.querySelector('#til-preview-content pre'); return p ? p.textContent.split('\\n')[0] : ''; })()
    }))()`);
    check('non-trace object opens in Text mode with Image hidden and index/value wording',
      st.activeId === 'til-preview-title' && st.imgHidden && st.txtPressed === 'true'
        && /^Text preview of /.test(st.desc) && /rows of index and value/.test(st.desc) && st.pre,
      JSON.stringify(st));
    await press(page, 'Escape', 'Escape', 27);
    await sleep(280);
    active = await page.eval(`window.__desc()`);
    check('Escape from the text-only preview returns focus to its row eye',
      active.key === nonTrace.key, JSON.stringify(active));
  }

  // ---- Stored .TIL screenshot preview ----
  const storedOpener = await page.eval(`(() => {
    const b = document.querySelector('#iws-file-list .iws-file-expanded .iws-preview-bar button');
    if (!b) return null;
    b.focus(); b.click();
    return { name: window.__axName(b) };
  })()`);
  await page.waitFor(`(() => { const o = document.getElementById('iws-preview-overlay'); return !!o && o.style.display === 'flex'; })()`, { timeoutMs: 5000 });
  await sleep(300);
  st = await page.eval(`(() => {
    const d = document.getElementById('iws-preview-dialog');
    const t = document.getElementById('iws-preview-title');
    const desc = document.getElementById('iws-preview-desc');
    const img = document.getElementById('iws-preview-img');
    return {
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), labelledby: d.getAttribute('aria-labelledby'),
      describedby: d.getAttribute('aria-describedby'), name: window.__axName(d),
      titleTag: t.tagName, titleText: t.textContent, activeId: document.activeElement && document.activeElement.id,
      desc: desc.textContent, alt: img.alt, decoded: img.complete && img.naturalWidth > 0,
      captionTag: document.getElementById('iws-preview-title') === t
    };
  })()`);
  check('stored screenshot preview is a labelled modal dialog that focuses its heading',
    storedOpener && st.role === 'dialog' && st.modal === 'true' && st.labelledby === 'iws-preview-title'
      && st.describedby === 'iws-preview-desc' && st.titleTag === 'H2' && st.activeId === 'iws-preview-title'
      && /Preview stored in /.test(st.titleText) && /Preview stored in /.test(st.name),
    JSON.stringify({ storedOpener, st }));
  check('stored screenshot has descriptive alt text and a text description',
    /Stored screenshot of /.test(st.alt) && /graph and conditions box/.test(st.alt)
      && /Stored screenshot of /.test(st.desc) && st.decoded,
    JSON.stringify({ alt: st.alt, desc: st.desc, decoded: st.decoded }));

  // The Close button is the only tab stop; Tab stays on it inside the modal.
  await page.eval(`document.getElementById('iws-preview-close').focus()`);
  await press(page, 'Tab', 'Tab', 9);
  active = await page.eval(`window.__desc()`);
  check('Tab stays inside the single-button stored preview dialog',
    active.id === 'iws-preview-close' && active.inOverlay, JSON.stringify(active));

  await press(page, 'Escape', 'Escape', 27);
  await sleep(300);
  st = await page.eval(`(() => ({ display: document.getElementById('iws-preview-overlay').style.display,
    workspace: getComputedStyle(document.getElementById('import-ws-overlay')).display !== 'none',
    active: window.__desc() }))()`);
  check('Escape closes the stored preview, keeps the workspace open and restores its opener focus',
    st.display === 'none' && st.workspace && st.active.inPreviewBar && !st.active.inOverlay,
    JSON.stringify(st));

  // Reopen and close with the button; focus returns to the Preview button again.
  await page.eval(`document.querySelector('#iws-file-list .iws-file-expanded .iws-preview-bar button').click()`);
  await page.waitFor(`document.getElementById('iws-preview-overlay').style.display === 'flex'`, { timeoutMs: 5000 });
  await page.eval(`(() => { const b = document.getElementById('iws-preview-close'); b.focus(); b.click(); })()`);
  await sleep(300);
  active = await page.eval(`window.__desc()`);
  check('the stored preview Close button restores focus to the Preview chip',
    active.inPreviewBar && !active.inOverlay, JSON.stringify(active));
} catch (err) {
  console.error('ERROR', err);
  failures++;
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
