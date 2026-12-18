// End-to-end check of where a staged import lands, and how a graph's traces land there.
//
// Four things the owner hit in one sitting, all of them in the same corner of the workspace:
//
//   1. The limit-line note ("2 limit lines → Limit Lines panel of the tab on screen") was a
//      *child of the destination row*. Between the tab dropdown and the tab-name field it ate
//      the row: the name was pushed onto a line of its own, and in a narrow pane the sentence
//      ran under the field. It is now a line of its own, under the row it is about.
//   2. The dropdown was `flex: 1; min-width: 0`, so the fields beside it squeezed it down to the
//      width of "Tab — ": a real view name ("20 - Radiated Emission TEST - DO160D") was clipped
//      and unreadable. It is now a full-width select inside a "Landing" block, and the list is
//      grouped by the test each view belongs to instead of a flat list of graph names.
//   3. Every newly staged import started at "the tab on screen" — the first tab in the bar. So
//      staging a graph, giving it a tab of its own, then staging the next one put the second in
//      the *first* tab, as though the new tab had never been made. The last destination the user
//      chose is now remembered; a rule whose own dropdown says otherwise still wins.
//   4. A graph's traces could only land as the sweeps it draws, one trace each. Folding a window
//      into one envelope meant going through Manual import and ticking its objects by hand. The
//      preview now offers the landing itself ("each trace on its own" / "one combined trace"),
//      and remembers it, because a test's twelve windows are normally wanted the same way.
//
// Everything asserted is read out of the running app's own DOM and project model: the rows the
// real buttons produced, the landing option selected, and the traces that landed in each view.
//
//   node tests/e2e/import-destination.e2e.mjs
//   PORT=8803 CDP_PORT=9395 node tests/e2e/import-destination.e2e.mjs   # if 8799 is taken
//
// BIG=1 swaps the small example tests for the owner's own DO160D test (19 MB of parsing) — the
// file this behaviour was reported against.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, skipWithoutPrivateData } from './cdp.mjs';

skipWithoutPrivateData(import.meta.url);

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SMALL_FIXTURES = [
  join(repo, 'data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'),
  join(repo, 'data/examples/03 - Sample A, Horizontal, 30-1000 MHz.TIL'),
];
const BIG_FIXTURE = join(repo, 'data/20 - Radiated Emission TEST - DO160D.TIL');
const FIXTURES = process.env.BIG ? [BIG_FIXTURE] : SMALL_FIXTURES;
const HTTP_PORT = Number(process.env.PORT || 8799);
const CDP_PORT = Number(process.env.CDP_PORT || 9393);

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

/** "2 traces + 3 limit lines" as { traces: 2, limits: 3 }, from any sentence that says it. */
function countsIn(text) {
  const traces = /(\d+) traces?\b/.exec(text || '');
  const limits = /(\d+) limit lines?\b/.exec(text || '');
  return { traces: traces ? Number(traces[1]) : 0, limits: limits ? Number(limits[1]) : 0 };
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

async function setFileInput(page, selector, files) {
  await page.cdp.send('DOM.enable');
  const { root } = await page.cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  if (!nodeId) throw new Error(`no ${selector}`);
  await page.cdp.send('DOM.setFileInputFiles', { files, nodeId });
}

const openCard = (index) => `(() => {
  const boxes = document.querySelectorAll('#iws-file-list .iws-file');
  const box = boxes[${index}];
  if (!box) return false;
  if (!box.classList.contains('iws-file-expanded')) box.querySelector('.iws-file-head').click();
  return true;
})()`;

const clickChip = (index) => `(() => {
  const box = document.querySelector('#iws-file-list .iws-file.iws-file-expanded');
  const chips = box ? box.querySelectorAll('.iws-graph-chip') : [];
  if (!chips[${index}]) return false;
  chips[${index}].click();
  return true;
})()`;

const previewState = `(() => {
  const mode = document.getElementById('iws-graph-preview-mode');
  return {
    open: document.getElementById('iws-graph-preview-overlay').classList.contains('active'),
    title: document.getElementById('iws-graph-preview-title').textContent,
    summary: document.getElementById('iws-graph-preview-summary').textContent,
    mode: mode ? mode.value : null,
    modeDisabled: mode ? mode.disabled : null,
    modeShown: mode ? mode.style.display !== 'none' : null,
    modeOptions: mode ? Array.from(mode.options).map(o => o.value) : [],
  };
})()`;

/** The n-th staged row as the browser lays it out: the fields, and what sits between them. */
const rowAt = (index) => `(() => {
  const row = document.querySelectorAll('#iws-rule-list .iws-rule')[${index}];
  if (!row) return null;
  const dest = row.querySelector('.iws-landing');
  const landingLabel = row.querySelector('.iws-landing-label');
  const landingSub = row.querySelector('.iws-landing-sub');
  const scope = row.querySelector('.iws-landing-scope');
  const sel = row.querySelector('.iws-dest-select');
  const name = row.querySelector('.iws-tab-name');
  const note = row.querySelector('.iws-limit-dest');
  const box = (el) => (el ? el.getBoundingClientRect() : null);
  return {
    kind: (row.querySelector('.iws-rule-kind') || {}).textContent || '',
    meta: (row.querySelector('.iws-rule-meta') || {}).textContent || '',
    label: name ? name.value : null,
    hasDestRow: !!dest, hasSelect: !!sel, hasNameField: !!name, hasNote: !!note,
    landingLabel: landingLabel ? landingLabel.textContent : null,
    landingSub: landingSub ? landingSub.textContent : null,
    scope: scope ? scope.textContent : '',
    groupLabels: sel ? Array.from(sel.querySelectorAll('optgroup')).map(g => g.label) : [],
    optionValues: sel ? Array.from(sel.options).map(o => o.value) : [],
    optionLabels: sel ? Array.from(sel.options).map(o => o.textContent) : [],
    groups: sel ? Array.from(sel.querySelectorAll('optgroup')).map(g => ({
      label: g.label,
      options: Array.from(g.querySelectorAll('option')).map(o => ({ value: o.value, label: o.textContent })),
    })) : [],
    // 1. The note belongs to the row but not *inside* it, and it sits under it.
    noteInsideDestRow: dest && note ? dest.contains(note) : null,
    noteBelowDestRow: dest && note ? box(note).top >= box(dest).bottom - 1 : null,
    noteText: note ? note.textContent : '',
    // 2. The dropdown is wide enough that a real tab name is not clipped.
    selectWidth: sel ? Math.round(box(sel).width) : 0,
    selectClipped: sel ? sel.scrollWidth > sel.clientWidth + 2 : null,
    selectText: sel ? sel.options[sel.selectedIndex].textContent : null,
    selectValue: sel ? sel.value : null,
    // Nothing of the note lies between the dropdown and the name field.
    noteBetweenSelectAndName: (sel && name && note)
      ? box(note).top < box(name).bottom && box(note).top >= box(sel).bottom - 1
      : false,
  };
})()`;

/** Every staged row's destination, in order. */
const rowDestinations = `(() => Array.from(document.querySelectorAll('#iws-rule-list .iws-rule')).map(r => {
  const sel = r.querySelector('.iws-dest-select');
  return {
    kind: (r.querySelector('.iws-rule-kind') || {}).textContent || '',
    value: sel ? sel.value : null,
    text: sel ? sel.options[sel.selectedIndex].textContent : null,
    meta: (r.querySelector('.iws-rule-meta') || {}).textContent || '',
  };
}))()`;

/** The tabs of the project, with what an import put in each. */
const tabState = `(() => {
  const p = window.__labProject.project;
  return {
    currentId: p.currentGraphId,
    currentName: window.__labProject.currentGraph ? window.__labProject.currentGraph.name : null,
    tabs: Object.keys(p.graphs).map(id => ({
      id,
      name: p.graphs[id].name,
      traces: p.graphs[id].traces.length,
      labels: p.graphs[id].traces.map(t => t.label),
      importedLimits: Object.keys(p.graphs[id].limits || {}).filter(k => k.startsWith('limit-imported-')).length,
    })),
  };
})()`;

const footer = `(() => ({
  landing: (document.getElementById('iws-target-hint') || {}).textContent || '',
  commit: (document.getElementById('iws-commit') || {}).textContent || '',
  staged: (document.getElementById('iws-stage-count') || {}).textContent || '',
}))()`;

const stagedRows = `document.querySelectorAll('#iws-rule-list .iws-rule').length`;

/** True when every group and every group's options run in the app's natural A–Z order. */
function orderedWithinGroups(row) {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const labels = row.groups.map(g => g.label);
  const labelsSorted = labels.slice().sort(collator.compare);
  const groupsSorted = JSON.stringify(labels) === JSON.stringify(labelsSorted);
  const optionsSorted = row.groups.every(g => {
    const opts = g.options.map(o => o.label);
    return JSON.stringify(opts) === JSON.stringify(opts.slice().sort(collator.compare));
  });
  return groupsSorted && optionsSorted;
}

const pointRowAt = (index, value) => `(() => {
  const sels = document.querySelectorAll('#iws-rule-list .iws-rule .iws-dest-select');
  const sel = sels[${index}];
  if (!sel) return false;
  if (!Array.from(sel.options).some(o => o.value === ${JSON.stringify(value)})) return false;
  sel.value = ${JSON.stringify(value)};
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

const setPreviewMode = (value) => `(() => {
  const s = document.getElementById('iws-graph-preview-mode');
  if (!s) return false;
  s.value = ${JSON.stringify(value)};
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

const openPreview = async (page, chipIndex) => {
  await page.eval(clickChip(chipIndex));
  await page.waitFor(`document.getElementById('iws-graph-preview-overlay').classList.contains('active')`, { timeoutMs: 30000 });
  // The figure is fitted after the dialog is on screen; the summary and the landing control are
  // written as it opens, so a short settle is enough for the state this test reads.
  await sleep(500);
  return page.eval(previewState);
};

const addFromPreview = async (page) => {
  await page.eval(`document.getElementById('iws-graph-preview-add').click()`);
  await sleep(400);
};

const server = await startServer();
let browser;
try {
  browser = await launch({ port: CDP_PORT, extraArgs: ['--window-size=1600,1000'] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${HTTP_PORT}/graph_viewer.html`, { waitMs: 1500 });
  await page.waitFor(`!!document.getElementById('btn-import-traces')`, { timeoutMs: 15000 });
  const initialView = await page.eval(`({
    id: window.__labProject.project.currentGraphId,
    name: window.__labProject.currentGraph.name,
  })`);
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(400);
  await setFileInput(page, '#import-ws-input', FIXTURES);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === ${FIXTURES.length}`, { timeoutMs: 120000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === ${FIXTURES.length}`, { timeoutMs: 240000 });
  await page.eval(openCard(0));
  await sleep(500);

  // ---- 1. The preview offers how the graph's traces land ----
  const first = await openPreview(page, 0);
  check('the preview offers the landing for the graph it is showing',
    first.open && first.modeShown === true && JSON.stringify(first.modeOptions) === '["each","merge"]',
    JSON.stringify({ mode: first.mode, options: first.modeOptions }));
  check('and starts on the landing every earlier import used — one trace per object',
    first.mode === 'each' && !first.modeDisabled,
    JSON.stringify({ mode: first.mode, disabled: first.modeDisabled }));
  const firstCounts = countsIn(first.summary);
  check('a graph that draws more than one sweep can be folded, and the summary still counts what lands',
    firstCounts.traces > 1 && firstCounts.limits > 0 && /^Adds /.test(first.summary),
    JSON.stringify({ counts: firstCounts, summary: first.summary.split('\n')[0] }));

  // ---- 2. Add stages it, and the row is laid out so both fields are readable ----
  await addFromPreview(page);
  const row1 = await page.eval(rowAt(0));
  check('Add stages the graph, and the row offers a landing view',
    (await page.eval(stagedRows)) === 1 && row1.hasDestRow && row1.hasSelect
      && row1.landingLabel === 'Landing',
    JSON.stringify({ rows: 1, row: row1 && row1.selectText, label: row1 && row1.landingLabel }));
  // A landing choice is a view: the list carries no "on screen" pseudo-target and no
  // "create a view" entry, only the views the project already has.
  const tabsAtStage = await page.eval(tabState);
  check('the landing list offers only real views — no "on screen", no "create a view"',
    row1.optionValues.length === tabsAtStage.tabs.length
      && row1.optionValues.every(v => tabsAtStage.tabs.some(t => t.id === v))
      && !row1.optionLabels.some(t => /^(On screen|\+ New view)/.test(t)),
    JSON.stringify({ options: row1.optionLabels, tabs: tabsAtStage.tabs.length }));
  check('and it starts on the view on screen, named the way the tab bar names it',
    row1.selectValue === initialView.id && row1.selectText === initialView.name,
    JSON.stringify({ value: row1.selectValue, text: row1.selectText, expected: initialView }));
  check('grouped under the view\'s own test path — here, the views with no test',
    JSON.stringify(row1.groupLabels) === '["Unassigned views"]', JSON.stringify(row1.groupLabels));
  check('and the line under it says that this view has no test or run',
    /^Unassigned view — no test or run; it stays an ordinary tab\.$/.test(row1.scope), row1.scope);

  // 1. The note the owner pointed at is out of the row: it used to come between the dropdown and
  // the tab-name field, which is what pushed the name onto a line of its own.
  check('the limit-line note is a line of its own under the landing block, not inside it',
    row1.hasNote && row1.noteInsideDestRow === false && row1.noteBelowDestRow === true
      && /limit lines? → Limit Lines panel/.test(row1.noteText),
    JSON.stringify({ inside: row1.noteInsideDestRow, below: row1.noteBelowDestRow, note: row1.noteText }));
  check('and never between the dropdown and the view-name field',
    row1.noteBetweenSelectAndName === false, JSON.stringify({ between: row1.noteBetweenSelectAndName }));

  // 2. The dropdown is wide enough for a real view name.
  check('the landing dropdown has room for a view name, not just its own prefix',
    row1.selectWidth >= 200, `${row1.selectWidth}px wide`);

  // ---- 3. A view made in the tab bar is a landing choice, and the next Add starts on it ----
  const viewBeforeTab = await page.eval('window.__labProject.project.currentGraphId');
  await page.eval(`document.querySelector('.graph-tab-add').click()`);
  await sleep(700);
  const afterTab = await page.eval(tabState);
  const created = afterTab.tabs.find(t => t.id === afterTab.currentId) || null;
  check('the tab bar made a view, and it is the one on screen',
    !!created && created.id !== viewBeforeTab,
    JSON.stringify({ id: created && created.id, before: viewBeforeTab }));

  const onScreenBefore = (await page.eval(tabState)).currentId;
  await page.eval(FIXTURES.length > 1 ? openCard(1) : openCard(0));
  await sleep(500);
  await openPreview(page, 0);
  await addFromPreview(page);
  const rows2 = await page.eval(rowDestinations);
  check('the next staged import starts on the view the tab bar just made',
    rows2.length === 2 && rows2[1].value === created.id && rows2[1].text === created.name,
    JSON.stringify({ second: rows2[1], created }));
  check('and the already-staged row keeps the view it named',
    rows2[0].value === viewBeforeTab && rows2[0].text === initialView.name,
    JSON.stringify({ first: rows2[0], expected: initialView }));
  check('while the view on screen is still the one the tab bar made',
    (await page.eval(tabState)).currentId === onScreenBefore,
    JSON.stringify({ current: onScreenBefore }));

  // The name field and the landing list are the same view seen twice. Typing a new name has
  // to relabel every list that offers that view (and the tab) without a re-render that would
  // steal the caret.
  await page.eval(`(() => {
    const fields = document.querySelectorAll('#iws-rule-list .iws-tab-name');
    const field = fields[1];
    if (!field) return false;
    field.focus();
    field.value = 'Landing rename check';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(500);
  const renamed = await page.eval(`(() => {
    const sels = document.querySelectorAll('#iws-rule-list .iws-dest-select');
    const first = sels[0];
    const offered = first ? Array.from(first.options).find(o => o.value === ${JSON.stringify(created.id)}) : null;
    return {
      text: sels[1] ? sels[1].options[sels[1].selectedIndex].textContent : null,
      offeredElsewhere: offered ? offered.textContent : null,
      tabLabels: Array.from(document.querySelectorAll('#graph-tab-bar .graph-tab .tab-label')).map(el => el.textContent),
      focused: document.activeElement === document.querySelectorAll('#iws-rule-list .iws-tab-name')[1],
    };
  })()`);
  check('typing a new view name relabels the landing list and the tab, in place',
    renamed.text === 'Landing rename check' && renamed.tabLabels.includes('Landing rename check') && renamed.focused,
    JSON.stringify(renamed));
  check('and the same view is renamed in the other row that offers it',
    renamed.offeredElsewhere === 'Landing rename check', JSON.stringify(renamed));
  const renamedRow = await page.eval(rowAt(0));
  check('the landing list stays alphabetical inside its group',
    orderedWithinGroups(renamedRow),
    JSON.stringify(renamedRow.groups));
  // Put the name back: the checks after this one use the tab's own name.
  await page.eval(`(() => {
    const fields = document.querySelectorAll('#iws-rule-list .iws-tab-name');
    const field = fields[1];
    field.value = ${JSON.stringify(created.name)};
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.blur();
  })()`);
  await sleep(500);

  // ---- 4. Pointing a row at another view sticks for the imports that follow ----
  check('the first staged row can be pointed at that view', await page.eval(pointRowAt(0, created.id)));
  await sleep(300);
  const row1b = await page.eval(rowAt(0));
  check('a row names the view it was pointed at rather than a placeholder',
    row1b.selectValue === created.id && row1b.selectText === created.name,
    JSON.stringify({ value: row1b.selectValue, text: row1b.selectText, name: created.name }));
  check('and the view\'s name is in the row\'s own field',
    row1b.hasNameField && row1b.label === created.name,
    JSON.stringify({ hasNameField: row1b.hasNameField, label: row1b.label }));
  check('that name is readable in the dropdown — the field is not narrower than its text',
    row1b.selectClipped === false && row1b.selectWidth >= 200,
    JSON.stringify({ clipped: row1b.selectClipped, width: row1b.selectWidth, text: row1b.selectText }));

  // ---- 5. A graph staged as one combined trace ----
  // The landing control is the whole point of the report: the sweeps of one window are one
  // envelope when the user says so, without a detour through Manual import.
  await page.eval(openCard(0));
  await sleep(400);
  await openPreview(page, 0);
  check('the preview can be told to fold the graph into one combined trace',
    await page.eval(setPreviewMode('merge')));
  await sleep(200);
  const merged = await page.eval(previewState);
  const mergeCounts = countsIn(merged.summary);
  const sweepsSaid = /\((\d+) sweeps combined into one envelope\)/.exec(merged.summary);
  check('and the summary says so in the counts that will land, keeping the sweeps visible',
    mergeCounts.traces === 1 && mergeCounts.limits === firstCounts.limits
      && !!sweepsSaid && Number(sweepsSaid[1]) === firstCounts.traces,
    JSON.stringify({ counts: mergeCounts, summary: merged.summary.split('\n')[0] }));
  await addFromPreview(page);
  // The queue is alphabetical by source file, so this merge — staged from the first
  // fixture after a graph from the second — sits with its own file rather than last.
  const mergeIndex = (await page.eval(rowDestinations)).findIndex(r => r.kind === 'Combine');
  const row3 = await page.eval(rowAt(mergeIndex));
  check('Add stages it as a combined trace, not as the sweeps it is made of',
    row3.kind === 'Combine' && countsIn(row3.meta).traces === 1 && /merged into one envelope/.test(row3.meta),
    JSON.stringify({ kind: row3.kind, meta: row3.meta.slice(0, 130) }));
  check('and the next staged import follows the view the last one was pointed at',
    row3.selectValue === created.id && row3.selectText === created.name,
    JSON.stringify({ value: row3.selectValue, text: row3.selectText, expected: created.name }));

  // ---- 6. A rule that says otherwise still wins over the remembered destination ----
  // The landing is a preference, not a one-off: the next graph opens on it. (Checked on a graph
  // that draws more than one sweep — a window with a single sweep has nothing to fold, so its
  // control is disabled and reads "each trace on its own" whatever was chosen last.)
  await page.eval(openCard(0));
  await sleep(400);
  const again = await openPreview(page, 0);
  check('the folded landing is remembered for the next graph, not re-picked every time',
    again.mode === 'merge', JSON.stringify({ mode: again.mode }));
  await page.eval(`document.getElementById('iws-graph-preview-close').click()`);
  await sleep(300);

  await page.eval(openCard(FIXTURES.length > 1 ? 1 : 0));
  await sleep(400);
  const opened = await openPreview(page, 0);
  check('and it can be changed back for this graph alone',
    (await page.eval(setPreviewMode('each'))) && (await page.eval(previewState)).mode === 'each');
  const single = await page.eval(previewState);
  const singleCounts = countsIn(single.summary);
  check('the fold is offered where it means something: a window with one sweep has nothing to fold',
    single.modeDisabled === (singleCounts.traces < 2),
    JSON.stringify({ disabled: single.modeDisabled, counts: singleCounts, openedOn: opened.mode }));
  await addFromPreview(page);
  check('the fourth row can be pointed back at the first view, overriding what was remembered',
    await page.eval(pointRowAt(3, initialView.id)));
  await sleep(300);
  const rows4 = await page.eval(rowDestinations);
  check('and it stays there: the remembered destination is a default, not a rule',
    rows4.length === 4 && rows4[3].value === initialView.id && rows4[3].text === initialView.name,
    JSON.stringify(rows4.map(r => r.text)));
  const landing = await page.eval(footer);
  check('the footer counts the queue by destination, naming the made view and the first one',
    landing.landing.includes('Lands in:') && landing.landing.includes(created.name) && landing.landing.includes(initialView.name),
    landing.landing);

  // ---- 7. Commit: the traces are where the rows said they would be ----
  // The fourth row's own preview counts are what it lands: the queue is sorted by source
  // file, so the row's position among its peers is not what identifies it.
  const secondCounts = singleCounts;
  await page.click('#iws-commit');
  await sleep(2000);
  const afterCommit = await page.eval(tabState);
  const newTab = afterCommit.tabs.find(t => t.id === created.id);
  const firstTab = afterCommit.tabs.find(t => t.id === initialView.id);
  // What landed in the new tab: the first graph's sweeps, the second graph's sweeps, and one
  // envelope for the graph staged as a fold — one trace, where "each" would have been two.
  check('the tab the user made holds every import that was pointed at it',
    !!newTab && newTab.traces === firstCounts.traces + secondCounts.traces + 1,
    JSON.stringify({ landed: newTab && newTab.traces, expected: firstCounts.traces + secondCounts.traces + 1 }));
  check('the folded graph landed as one trace, not as its sweeps',
    !!newTab && newTab.labels.length === newTab.traces
      && newTab.traces - (firstCounts.traces + secondCounts.traces) === 1,
    JSON.stringify(newTab && newTab.labels));
  check('its limit lines came with it',
    !!newTab && newTab.importedLimits >= firstCounts.limits,
    JSON.stringify({ limits: newTab && newTab.importedLimits, expected: firstCounts.limits }));
  check('the first view holds only the import that was pointed back at it',
    !!firstTab && firstTab.traces === secondCounts.traces,
    JSON.stringify({ landed: firstTab && firstTab.traces, expected: secondCounts.traces }));
  check('and the first view was not used by the imports aimed at the made one',
    !!firstTab && firstTab.traces < newTab.traces,
    JSON.stringify({ first: firstTab && firstTab.traces, new: newTab && newTab.traces }));

  // ---- 8. A tab made in the tab bar is where the next import goes ----
  // The same complaint from the other side: the workspace is closed, the user makes (or picks)
  // a tab, and the import they stage next belongs there — an older remembered destination must
  // not outrank the tab they deliberately went to.
  await page.eval(`document.getElementById('btn-import-traces').click()`);
  await sleep(300);
  await page.eval(`document.querySelector('.graph-tab-add').click()`);
  await sleep(600);
  const barTabId = await page.eval(`window.__labProject.project.currentGraphId`);
  const barTab = await page.eval(`window.__labProject.currentGraph.name`);
  check('the tab bar made a tab of its own, named apart from the one the import made',
    !!barTab && barTab !== created.name, JSON.stringify({ barTab, created: created.name }));
  await setFileInput(page, '#import-ws-input', [FIXTURES[0]]);
  await page.waitFor(`document.querySelectorAll('#iws-file-list .iws-file').length === 1`, { timeoutMs: 120000 });
  await page.waitFor(`Array.from(document.querySelectorAll('#iws-file-list .iws-hint')).filter(h => /trace/.test(h.textContent)).length === 1`, { timeoutMs: 240000 });
  await page.eval(openCard(0));
  await sleep(500);
  await openPreview(page, 0);
  await addFromPreview(page);
  const row5 = await page.eval(rowAt(0));
  check('a staged import made after that click lands in that new tab, not in the remembered one',
    row5.selectValue === barTabId && row5.selectText === barTab
      && row5.selectText !== created.name,
    JSON.stringify({ select: row5.selectText, barTab, remembered: created.name }));

  if (process.env.SHOT) {
    await page.eval(`document.getElementById('btn-import-traces').click()`);
    await sleep(400);
    await page.screenshot(process.env.SHOT);
    console.log(`     screenshot: ${process.env.SHOT}`);
  }
  check('no uncaught page errors', (page.errors || []).length === 0, JSON.stringify((page.errors || []).slice(0, 2)));
} finally {
  if (browser) await browser.close();
  server.close();
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
