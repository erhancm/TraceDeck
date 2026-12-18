// End-to-end check that a queued .TIL can be identified before it is imported — the
// feature this guards is "I have ten of these files and cannot tell which test is which".
//
//   node tests/e2e/import-identity.e2e.mjs
//
// Everything asserted comes from the running app's own state and from the real files:
// the chips the workspace renders for a queued file (document title, EUT conditions,
// comment, graph captions), the per-object text fields on the picker rows, the filter box
// matching those text fields, the stored preview image decoding, and the report fields a
// committed import fills into its destination tab.
//
// Two fixtures are used deliberately:
//   02 - Sample A, Vertical, 30-1000 MHz.TIL   titles itself "…Horizontal…" — the file
//                                              name lies about the test inside it
//   10 - Sample B, Horizontal, 30-1000 MHz.TIL carries the comment "Y-Capacitor cut",
//                                              which the parser used to drop entirely
//
// Serves the checkout over http (Chrome blocks a blob: worker on file://) and drives the
// real UI: the real file input, the picker, the staging buttons and Import.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const TIL_MISNAMED = 'data/examples/02 - Sample A, Vertical, 30-1000 MHz.TIL';
const TIL_COMMENTED = 'data/examples/10 - Sample B, Horizontal, 30-1000 MHz.TIL';
// The queued card is matched by the name the browser was given, which is the file's own
// basename — taken from the path rather than transcribed, so the test cannot drift from the
// fixture by a space or a dash and then "fail" over a name no user would ever type.
const MISNAMED_NAME = basename(TIL_MISNAMED);
const COMMENTED_NAME = basename(TIL_COMMENTED);
// The multi-graph lab file: 12 graphs, 61 traces, 5 limit lines, one comment per object.
// The multi-graph fixture: the file already in the repo (the newer document the format
// work was done against is real lab data and is not committed, so it is used only when
// it happens to be present).
const TIL_GRAPHS = existsSync(join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL'))
  ? 'data/20 - Radiated Emission TEST - DO160D.TIL'
  : 'data/testfile 2.til';
const HTTP_PORT = Number(process.env.PORT || 8796);
const CDP_PORT = Number(process.env.CDP_PORT || 9390);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.til': 'application/octet-stream',
  '.TIL': 'application/octet-stream',
};

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/graph_viewer.html' : url.pathname;
      const file = join(repo, decodeURIComponent(rel));
      if (!file.startsWith(repo)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((ok) => server.listen(HTTP_PORT, '127.0.0.1', () => ok(server)));
}

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

/** The picker rows of the shown file: name plus the text fields rendered under it. */
const pickerRows = `Array.from(document.querySelectorAll('#iws-trace-list .iws-trace-row')).map(r => ({
  name: r.querySelector('.iws-trace-name').textContent,
  desc: (r.querySelector('.iws-obj-desc') || {}).textContent || '',
  spec: (r.querySelector('.iws-obj-spec') || {}).textContent || '',
  note: (r.querySelector('.iws-obj-note') || {}).textContent || '',
}))`;

// A queued file is folded: name and counts on one row, everything else — the identity
// chips, the captions, the graph chips, the stored preview, the trace picker — only exists
// while that file is the open one. So a snapshot of what a file shows has to open it first,
// and only then read the card. Reading all rows at once would find the open card and a
// column of one-line summaries, which is exactly the point of the fold.
const openFile = (name) => `(() => {
  const find = () => Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
    .find(b => b.querySelector('.iws-file-name').textContent === ${JSON.stringify(name)});
  const box = find();
  if (!box) return false;
  // Clicking the head re-renders the whole list, so this node is detached by the time the
  // click returns: whether the card ended up open has to be read from the list again.
  if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
  const after = find();
  return !!after && after.classList.contains('iws-file-expanded');
})()`;

const boxSnapshot = `(() => {
  const box = document.querySelector('#iws-file-list .iws-file-expanded');
  if (!box) return null;
  return {
    name: box.querySelector('.iws-file-name').textContent,
    rowText: box.querySelector('.iws-file-head').textContent,
    facts: Array.from(box.querySelectorAll('.iws-facts .iws-fact')).map(c => c.textContent),
    warn: Array.from(box.querySelectorAll('.iws-fact-warn')).map(c => c.textContent),
    notes: Array.from(box.querySelectorAll('.iws-fact-note')).map(c => c.textContent),
    metaLines: Array.from(box.querySelectorAll('.iws-file-meta')).map(c => c.textContent),
    hasPreview: !!box.querySelector('.iws-preview-bar button'),
    // The preview control must not live inside a tab panel, or it would vanish with the
    // tab — both tabs have to offer it.
    previewOnBothTabs: !!box.querySelector('.iws-preview-bar button')
      && !box.querySelector('.iws-file-panel .iws-preview-bar'),
  };
})()`;

// Opens a card on its Manual import tab: the trace picker, its filters and its preview
// moves no longer sit next to the graph list, and Auto import is where a card opens.
async function showFileCard(page, name) {
  const ok = await page.eval(openFile(name));
  if (!ok) throw new Error(`no queued file named ${JSON.stringify(name)} to open`);
  await sleep(250);
  const switched = await page.eval(`(() => {
    const btn = document.querySelector('#iws-file-list .iws-file-expanded .iws-file-tab[data-tab="manual"]');
    if (!btn) return false;
    if (!btn.classList.contains('iws-file-tab-active')) btn.click();
    return true;
  })()`);
  if (!switched) throw new Error(`no Manual import tab on ${JSON.stringify(name)}`);
  await sleep(250);
}

/** What the open card shows. Use after showFileCard(): the fold only renders one card. */
async function readFileCard(page, name) {
  await showFileCard(page, name);
  const row = await page.eval(boxSnapshot);
  if (!row) throw new Error(`no open file card for ${name}`);
  return row;
}

/** The names of every queued file, read from the folded summary rows. */
const queuedFileNames = `Array.from(document.querySelectorAll('#iws-file-list .iws-file'))
  .map(b => b.querySelector('.iws-file-name').textContent)`;

async function typeFilter(page, text) {
  await page.eval(`(() => {
    const box = document.getElementById('iws-trace-filter');
    box.value = ${JSON.stringify(text)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(250);
}

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });

  // ---- 1. Queue both real .TILs through the real file input ----
  await setFileInput(page, '#import-ws-input', [join(repo, TIL_MISNAMED), join(repo, TIL_COMMENTED)]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 2`, { timeoutMs: 30000 });
  // Cards arrive folded and read "parsing…" until their file is parsed, so the counts are
  // what tells us both fixtures are ready to be opened.
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 2`, { timeoutMs: 60000 });

  const names = await page.eval(queuedFileNames);
  const misnamedName = names.find(n => n === MISNAMED_NAME);
  const commentedName = names.find(n => n === COMMENTED_NAME);
  check('both requested files are queued under the names they were picked with',
    !!misnamedName && !!commentedName, JSON.stringify(names));

  // ---- 1b. The queue is folded: many tests, one open card ----
  const fold = await page.eval(`(() => {
    const boxes = Array.from(document.querySelectorAll('#iws-file-list .iws-file'));
    return {
      cards: boxes.length,
      expanded: boxes.filter(b => b.classList.contains('iws-file-expanded')).length,
      summaries: boxes.filter(b => b.classList.contains('iws-file-collapsed')).length,
      pickers: document.querySelectorAll('#iws-trace-list').length,
      // A folded row still has to say which test it is: name and object counts.
      foldedRowText: (boxes.find(b => b.classList.contains('iws-file-collapsed')) || {textContent: ''})
        .querySelector('.iws-file-head').textContent,
    };
  })()`);
  check('a freshly queued pair of files is a list of two folded rows',
    fold.cards === 2 && fold.expanded === 0 && fold.summaries === 2 && fold.pickers === 0,
    JSON.stringify(fold));
  check('a folded row still names the file and counts its objects',
    /^02 -|^10 -/.test(fold.foldedRowText) && /trace/.test(fold.foldedRowText),
    JSON.stringify(fold.foldedRowText));

  // Opening the folded one closes the other — the queue stays a readable list, never a
  // growing column of open cards. Read straight after the click, while the card is still on
  // the tab it opened on: showFileCard below deliberately switches to Manual.
  await page.eval(openFile(misnamedName));
  await sleep(300);
  const swapped = await page.eval(`(() => {
    const boxes = Array.from(document.querySelectorAll('#iws-file-list .iws-file'));
    const open = boxes.filter(b => b.classList.contains('iws-file-expanded'));
    return {
      expanded: open.length,
      openName: open.length ? open[0].querySelector('.iws-file-name').textContent : '',
      openTab: open.length ? open[0].querySelector('.iws-file-tab-active').dataset.tab : '',
      autoChips: open.length ? open[0].querySelectorAll('.iws-graph-chip').length : 0,
      traceLists: document.querySelectorAll('#iws-trace-list').length,
    };
  })()`);
  check('opening a file opens it on its graphs, and folds the file that was open',
    swapped.expanded === 1 && swapped.openName === misnamedName
      && swapped.openTab === 'auto' && swapped.autoChips > 0 && swapped.traceLists === 0,
    JSON.stringify(swapped));

  const misnamed = await readFileCard(page, misnamedName);
  const commented = await readFileCard(page, commentedName);

  // ---- 2. The name is not the identity ----
  check('the file whose name lies about its polarity is flagged',
    !!misnamed && misnamed.warn.some(w => /Horizontal/.test(w)),
    JSON.stringify(misnamed && misnamed.warn));
  check('the flag names the title stored inside the file',
    !!misnamed && misnamed.warn.some(w => w.includes('02 - Sample A, Horizontal, 30-1000 MHz')),
    JSON.stringify(misnamed && misnamed.warn));

  // ---- 3. EUT conditions and the free-text comment ----
  check('EUT conditions are shown as chips',
    !!misnamed && misnamed.facts.some(f => f.startsWith('EUT: ') && fingerprint(f.slice(5)) === 'f25986929896fff1')
      && misnamed.facts.some(f => f === 'Serial: Sample A')
      && misnamed.facts.some(f => f === 'Polarity: Vertical'),
    JSON.stringify(misnamed && misnamed.facts));
  check('the setup-description comment is shown on the file that has one',
    !!commented && commented.notes.some(n => n.includes('Y-Capacitor cut')),
    JSON.stringify(commented && commented.notes));
  check('a file with no comment invents none',
    !!misnamed && misnamed.notes.length === 0,
    JSON.stringify(misnamed && misnamed.notes));

  // ---- 4. Graph/table captions typed inside the document ----
  check('graph and table captions are shown',
    [misnamed, commented].every(r => r && r.metaLines.some(l => l.includes('EN55014-1 Radiated Emissions'))),
    JSON.stringify([misnamed, commented].map(r => r && r.metaLines)));
  check('every queued .TIL offers its stored preview',
    [misnamed, commented].every(r => r && r.hasPreview),
    JSON.stringify([misnamed, commented].map(r => r && r.hasPreview)));
  check('the preview travels with the card, so it is offered on both tabs',
    [misnamed, commented].every(r => r && r.previewOnBothTabs),
    JSON.stringify([misnamed, commented].map(r => r && r.previewOnBothTabs)));

  // ---- 5. Per-object text fields on the picker rows ----
  await showFileCard(page, misnamed.name);
  const picker = await page.eval(pickerRows);
  const limitRow = picker.find(r => r.name === 'lim_Current');
  const traceRow = picker.find(r => r.name === 'cal_quickscan');
  check('a limit row names the standards file it was loaded from',
    !!limitRow && limitRow.spec === 'CISPR11_CLASSB_GROUP1_30M1G.dat',
    JSON.stringify(limitRow && limitRow.spec));
  check('a limit row carries the note it stores',
    !!limitRow && /Limit loaded from text file/.test(limitRow.note),
    JSON.stringify(limitRow && limitRow.note));
  check('a computed trace shows the expression that produced it',
    !!traceRow && traceRow.spec === 'raw_quickscan+ccf_Total',
    JSON.stringify(traceRow && traceRow.spec));

  // ---- 6. The filter box searches those text fields, not only the names ----
  await typeFilter(page, 'cispr11');
  const bySpec = await page.eval(pickerRows);
  check('typing part of a source file narrows to that object',
    bySpec.length === 1 && bySpec[0].name === 'lim_Current',
    JSON.stringify(bySpec.map(r => r.name)));

  await typeFilter(page, 'limit loaded');
  const byNote = await page.eval(pickerRows);
  check('typing part of a description narrows to that object',
    byNote.length === 1 && byNote[0].name === 'lim_Current',
    JSON.stringify(byNote.map(r => r.name)));

  await typeFilter(page, '');
  const allBack = await page.eval(pickerRows);
  check('clearing the filter brings every row back', allBack.length === picker.length,
    `${allBack.length} vs ${picker.length}`);

  // ---- 7. The stored preview really decodes ----
  await page.eval(`document.querySelector('#iws-file-list .iws-preview-bar button').click()`);
  await sleep(700);
  const preview = await page.eval(`(() => {
    const ov = document.getElementById('iws-preview-overlay');
    const img = document.getElementById('iws-preview-img');
    return {
      open: !!ov && getComputedStyle(ov).display !== 'none',
      blob: !!img && img.src.startsWith('blob:'),
      width: img ? img.naturalWidth : 0,
      height: img ? img.naturalHeight : 0,
    };
  })()`);
  check('the preview overlay opens on the image stored in the file',
    preview.open && preview.blob && preview.width > 500 && preview.height > 400,
    JSON.stringify(preview));
  await page.eval(`document.querySelector('#iws-preview-overlay button').click()`);
  await sleep(200);
  check('the preview closes again',
    (await page.eval(`getComputedStyle(document.getElementById('iws-preview-overlay')).display`)) === 'none');

  // ---- 8. A committed import fills the destination tab's report fields ----
  // The user's own value must survive: the workspace only fills what is empty.
  await page.eval(`window.__labProject.currentGraph.doc.equipmentId = 'TYPED BY HAND'`);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(250);
  await page.click('#iws-commit');
  await sleep(900);

  const doc = await page.eval(`(() => {
    const g = window.__labProject.currentGraph;
    return { id: g.id, doc: g.doc, traces: g.traces.length };
  })()`);
  check('the traces landed in a tab', doc.traces > 0, `${doc.traces} traces`);
  check('the EUT conditions from the file filled the tab\'s report fields',
    doc.doc.serialNumber === 'Sample A' && doc.doc.polarity === 'Vertical'
      && doc.doc.operatingMode === 'No Load',
    JSON.stringify({ serial: doc.doc.serialNumber, polarity: doc.doc.polarity, mode: doc.doc.operatingMode }));
  check('a field the user already filled is not overwritten by the import',
    doc.doc.equipmentId === 'TYPED BY HAND', String(doc.doc.equipmentId));

  // ---- 9. The comment travels into the notes of the tab its file lands in ----
  // Committing empties the queue, so this is a fresh batch — which is how the second
  // file would be imported in practice anyway.
  await setFileInput(page, '#import-ws-input', [join(repo, TIL_COMMENTED)]);
  // Folded cards show counts, not facts, so this is what says the file is parsed and ready.
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 1`, { timeoutMs: 60000 });
  // A view is made in the tab bar, where it can be named; the staged import then starts on
  // it, so this file lands in a tab of its own without a "create a view" landing choice.
  await page.eval(`document.querySelector('.graph-tab-add').click()`);
  await sleep(400);
  const ownTabId = await page.eval(`window.__labProject.project.currentGraphId`);
  await showFileCard(page, commented.name);
  await page.eval(`document.getElementById('iws-add-each').click()`);
  await sleep(250);
  await page.click('#iws-commit');
  await sleep(900);

  const second = await page.eval(`(() => {
    const g = window.__labProject.project.graphs[${JSON.stringify(ownTabId)}];
    return { id: g.id, name: g.name, notes: g.doc.notes, serial: g.doc.serialNumber, traces: g.traces.length };
  })()`);
  check('the second file landed in its own tab with traces',
    second.traces > 0 && second.id !== doc.id, JSON.stringify({ traces: second.traces, id: second.id }));
  check('the comment stored in the file became the notes of its tab',
    second.notes === 'Y-Capacitor cut', JSON.stringify(second.notes));
  check('the second tab got its own file serial, not the first file serial',
    second.serial === 'Sample B', String(second.serial));
  check('the first tab kept its own values',
    (await page.eval(`window.__labProject.project.graphs[${JSON.stringify(doc.id)}].doc.serialNumber`)) === 'Sample A');
  // ---- 10. Selecting a graph stages its traces and limit lines ----
  // Nothing opens itself, so the fresh card is folded and its graph list is one click away
  // on the Auto import tab it opens on.
  await setFileInput(page, '#import-ws-input', [join(repo, TIL_GRAPHS)]);
  await page.waitFor(`!!document.querySelector('#iws-file-list .iws-file')`, { timeoutMs: 60000 });
  await page.eval(`document.querySelector('#iws-file-list .iws-file-head').click()`);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-graph-strip').length === 1`, { timeoutMs: 60000 });

  const strip = await page.eval(`(() => {
    const chips = Array.from(document.querySelectorAll('#iws-file-list .iws-graph-strip .iws-graph-chip'));
    return {
      chips: chips.map(c => c.textContent.replace(/\\s*⬇$/, '').trim()),
      note: (document.querySelector('#iws-file-list .iws-graph-note') || {}).textContent || '',
    };
  })()`);
  check('every graph the file names is offered as a one-click scope',
    strip.chips.length === 12, `${strip.chips.length} chips`);
  check('the graph chips carry the captions stored in the file',
    strip.chips.some(c => c.includes('DO160D Radiated emissions [H] Notch1'))
      && strip.chips.some(c => c.includes('DO160D Radiated emissions [V] Notch5')),
    JSON.stringify(strip.chips.slice(0, 3)));
  check('the graph note says each graph brings in only its own objects',
    /each graph carries its own figure and its own objects/.test(strip.note)
      && /staging one brings in only those/.test(strip.note), strip.note);

  // Land it in a view of its own, so the report fields are empty and get filled. A view is
  // made in the tab bar, where it can be named; the staged import then starts on it.
  await page.eval(`document.querySelector('.graph-tab-add').click()`);
  await sleep(400);
  const graphViewId = await page.eval(`window.__labProject.project.currentGraphId`);

  const clicked = await page.eval(`(() => {
    const chip = Array.from(document.querySelectorAll('#iws-file-list .iws-graph-chip'))
      .find(c => c.textContent.includes('[H] Notch1'));
    if (!chip) return false;
    chip.click();
    return true;
  })()`);
  check('a graph chip can be clicked', clicked);
  await sleep(400);
  // A chip opens the preview rather than staging on the spot; the decision is taken by the
  // preview's own Add button (see tests/e2e/import-graph-preview.e2e.mjs for that dialog's
  // checks). This test is about what the staged import then carries.
  check('the chip opens the preview instead of staging',
    await page.eval(`document.getElementById('iws-graph-preview-overlay').classList.contains('active')`));
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await sleep(600);

  const staged = await page.eval(`(() => {
    const row = document.querySelector('#iws-rule-list .iws-rule');
    const fileRow = Array.from(document.querySelectorAll('#iws-file-list .iws-file .iws-hint'))
      .find(el => /traces/.test(el.textContent)) || { textContent: '' };
    return {
      rows: document.querySelectorAll('#iws-rule-list .iws-rule').length,
      meta: row ? row.querySelector('.iws-rule-meta').textContent : '',
      commit: document.getElementById('iws-commit').textContent,
      picker: fileRow ? fileRow.textContent : '',
    };
  })()`);
  check('staging a graph produces one staged import that names the graph',
    staged.rows === 1 && staged.meta.includes('[H] Notch1') && staged.meta.includes('📈'),
    JSON.stringify(staged.meta));
  const lead = (t) => (t.match(/[0-9]+/g) || []).slice(0, 2).join('/');
  check('the staged graph brings in only the objects that graph draws',
    lead(staged.commit) !== '' && lead(staged.commit) !== lead(staged.picker),
    `staged ${lead(staged.commit)} vs picker ${lead(staged.picker)}`);

  // The row starts on the view the tab bar made, so the import needs no landing choice.
  const landedOn = await page.eval(`(() => {
    const sel = document.querySelector('#iws-rule-list .iws-dest-select');
    return sel ? { value: sel.value, text: sel.options[sel.selectedIndex].textContent } : null;
  })()`);
  check('the staged import starts on the view the tab bar made',
    !!landedOn && landedOn.value === graphViewId, JSON.stringify({ landedOn, graphViewId }));
  // What the file row itself says the test holds — the assertions below compare the tab
  // against that, so the check means the same thing for any fixture.
  const claimed = await page.eval(`(() => {
    const box = document.querySelector('#iws-file-list .iws-file');
    const chips = Array.from(box.querySelectorAll('.iws-facts .iws-fact')).map(c => c.textContent);
    const find = (p) => (chips.find(c => c.startsWith(p)) || '').replace(p, '').trim();
    return {
      serial: find('Serial:'),
      comment: (box.querySelector('.iws-fact-note') || {}).textContent || '',
    };
  })()`);

  await page.click('#iws-commit');
  await sleep(2500);
  const state = await page.eval(`(() => {
    const p = window.__labProject;
    const importedLimits = Object.keys(window.limitDefinitions || {})
      .filter(k => k.startsWith('limit-imported-')).length;
    return {
      current: p.currentGraph.id,
      tabs: Object.keys(p.project.graphs).map(id => ({
        id, name: p.project.graphs[id].name, traces: p.project.graphs[id].traces.length,
        limits: Object.keys(p.project.graphs[id].limits || {})
          .filter(k => k.startsWith('limit-imported-')).length,
        eut: p.project.graphs[id].doc.eut, serial: p.project.graphs[id].doc.serialNumber,
        mode: p.project.graphs[id].doc.operatingMode, notes: p.project.graphs[id].doc.notes,
      })),
      limits: importedLimits,
      // "eut" is a project-shared field: its value lives in sharedDoc, and doc.eut is only
      // what that tab would use if the field were unshared.
      sharedEut: p.project.sharedDoc.eut,
    };
  })()`);
  console.log('    tabs after commit:', JSON.stringify(state.tabs, null, 0).slice(0, 400));
  const tab = state.tabs.find(t => t.id === graphViewId) || { traces: 0, limits: 0, doc: {} };
  const landed = { traces: tab.traces, limits: tab.limits, doc: tab };
  const stagedCounts = lead(staged.commit).split('/');
  check('the graph\'s traces landed in the tab',
    landed.traces > 0 && String(landed.traces) === stagedCounts[0],
    `${landed.traces} traces, staged ${lead(staged.commit)}`);
  check('the graph\'s limit lines landed in the Limit Lines panel',
    landed.limits > 0 && String(landed.limits) === stagedCounts[1], `${landed.limits} limit lines`);
  check('the report text the file shows for Serial reached the tab',
    (claimed.serial === '' && (landed.doc.serial || '') === '')
      || (claimed.serial !== '' && landed.doc.serial === claimed.serial),
    `file row says ${JSON.stringify(claimed.serial)}, tab has ${JSON.stringify(landed.doc.serial)}`);
  check('the operating mode reached the tab', landed.doc.mode === 'QTP', String(landed.doc.mode));
  check('the placeholder in a fresh tab does not block the file\'s EUT',
    typeof state.sharedEut === 'string' && state.sharedEut !== 'Engineering Prototype Block' && state.sharedEut !== '',
    JSON.stringify(state.sharedEut));
  check('the comment the file carries became the notes of its tab',
    (claimed.comment === '' && (landed.doc.notes || '') === '')
      || (claimed.comment !== '' && landed.doc.notes === claimed.comment.replace(/^💬\s*/, '')),
    `file row says ${JSON.stringify(claimed.comment)}, tab notes ${JSON.stringify(landed.doc.notes)}`);
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
