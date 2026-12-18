// Records the animations and extra screenshots used by README.md, from the synthetic sample
// project only (run build-demo-assets.mjs first if samples/ is missing):
//
//   docs/assets/tour.gif       moving through tests and views, then zooming into a failure
//   docs/assets/import.gif     an EMC32 .Result re-measurement landed next to the original
//   docs/assets/compare.gif    Rev A against Rev B in the coverage matrix's compare mode
//   docs/assets/import.png     the import workspace with the EMC32 file staged
//
//   node scripts/demo/build-readme-media.mjs            (needs ffmpeg on PATH)
//
// Each GIF is a storyboard: one screenshot per step, held for a set time, plus a few
// in-between frames where something moves (zoom). Frames are taken from headless Chromium,
// so nothing appears on screen while this runs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openApp, setFiles, sleep, repo } from './media-lib.mjs';

const OUT = join(repo, 'docs/assets');
const WORK = join(tmpdir(), 'tracedeck-media');
const GIF_WIDTH = Number(process.env.GIF_WIDTH || 1000);
const VIEW = { width: 1200, height: 750 };
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

class Storyboard {
  constructor(page, name) {
    this.page = page;
    this.name = name;
    this.frames = [];
    this.dir = join(WORK, name);
    mkdirSync(this.dir, { recursive: true });
  }
  async shot(holdSeconds) {
    const file = join(this.dir, String(this.frames.length).padStart(3, '0') + '.png');
    await this.page.screenshot(file);
    this.frames.push({ file, hold: holdSeconds });
  }
  encode() {
    // The concat demuxer takes a duration per image; the last image is listed twice so
    // its duration is honoured.
    const list = this.frames.map((f) => `file '${f.file}'\nduration ${f.hold}`).join('\n')
      + `\nfile '${this.frames.at(-1).file}'\n`;
    const listFile = join(this.dir, 'frames.txt');
    writeFileSync(listFile, list);
    const out = join(OUT, this.name + '.gif');
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-vf', `fps=10,scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      '-loop', '0', out,
    ]);
    console.log(`wrote docs/assets/${this.name}.gif (${this.frames.length} steps)`);
  }
}

const testId = (page, name, mode = 'Full load') => page.eval(`(() => {
  const p = projectState.project;
  const mode = Object.values(p.modes || {}).find(m => m.name === ${JSON.stringify(mode)});
  const t = Object.values(p.tests).find(t => t.name === ${JSON.stringify(name)} && (!mode || t.modeId === mode.id));
  return t && t.id;
})()`);

async function openView(page, test, view) {
  await page.eval(`document.querySelector('.tg-hv-btn[data-test-id="${test}"][data-open-view="${view}"]').click()`);
  await sleep(900);
}

/** Wheel-zoom the main spectrum chart around a frequency, one storyboard frame per notch. */
async function zoomAround(page, board, freqMHz, notches) {
  const at = await page.eval(`(() => {
    const charts = Object.values(Chart.instances).filter(c => c.canvas.offsetParent && c.scales.x);
    const c = charts.sort((a, b) => b.width * b.height - a.width * a.height)[0];
    const r = c.canvas.getBoundingClientRect();
    return { x: r.left + c.scales.x.getPixelForValue(${freqMHz}), y: r.top + (c.chartArea.top + c.chartArea.bottom) / 2 };
  })()`);
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
  for (let i = 1; i <= notches; i++) {
    await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: -240 });
    await sleep(220);
    if (i % 2 === 0) await board.shot(0.2);
  }
  // Leave the pointer on the peak so the hover inspector reads it out.
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y - 40 });
  await sleep(400);
}

const scrollTop = (page) => page.eval('window.scrollTo(0, 0)');

// ---- Tour -------------------------------------------------------------------------------
async function recordTour() {
  const app = await openApp(VIEW);
  const { page } = app;
  try {
    const board = new Storyboard(page, 'tour');
    const revA = await testId(page, 'Radiated — Rev A');
    const revB = await testId(page, 'Radiated — Rev B');
    const line = await testId(page, 'Conducted — Line');
    await scrollTop(page);
    await openView(page, revA, 'horizontal');
    await board.shot(2.2);
    await openView(page, revA, 'vertical');
    await board.shot(1.4);
    await openView(page, revB, 'horizontal');
    await board.shot(1.8);
    await openView(page, line, 'qp');
    await board.shot(1.4);
    await openView(page, line, 'avg');
    await board.shot(1.4);
    await openView(page, revA, 'horizontal');
    await board.shot(1.0);
    await zoomAround(page, board, 150, 12);
    await board.shot(2.6);
    board.encode();
    if (page.errors.length) throw new Error('page errors: ' + page.errors.slice(0, 3).join(' | '));
  } finally { await app.close(); }
}

// ---- Import -----------------------------------------------------------------------------
// An EMC32 .Result re-measurement of the conducted Neutral line, landed next to the
// original sweep so the effect of the fix is visible against the QP limit.
async function recordImport() {
  const app = await openApp({ ...VIEW, httpPort: 8852, cdpPort: 9452 });
  const { page } = app;
  try {
    const board = new Storyboard(page, 'import');
    const neutral = await testId(page, 'Conducted — Neutral');
    await scrollTop(page);
    await openView(page, neutral, 'qp');
    await board.shot(1.6);
    await page.click('#btn-import-traces');
    await sleep(700);
    await setFiles(page, '#import-ws-input', [join(repo, 'samples/emc32-qp-after-x2-cap.Result')]);
    await sleep(1500);
    await board.shot(1.8);
    await page.click('#iws-add-each');
    await sleep(600);
    // Land it in the existing Neutral QP view (that view already belongs to the test's run).
    await page.eval(`(() => {
      const s = document.querySelector('#import-ws-dialog .iws-dest-select');
      s.value = 'ce-n-qp';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(500);
    await board.shot(2.4);
    await page.screenshot(join(OUT, 'import.png'));
    await page.click('#iws-commit');
    await sleep(2000);
    await scrollTop(page);
    await board.shot(3.2);
    board.encode();
    const landed = await page.eval(`(() => {
      const c = Object.values(Chart.instances).find(c => c.canvas.id === 'emcChart');
      const traces = c.data.datasets.filter(d => (d.data || []).length > 100).length;
      return { traces, view: projectState.project.currentGraphId, tab: document.querySelector('[role=tab][aria-selected=true]')?.textContent.trim() || '', views: projectState.project.tests[${JSON.stringify(neutral)}].runs?.length };
    })()`);
    if (landed.traces < 2 || landed.view !== 'ce-n-qp' || !/^QP/.test(landed.tab)) throw new Error('the EMC32 trace did not land next to the original: ' + JSON.stringify(landed));
    if (page.errors.length) throw new Error('page errors: ' + page.errors.slice(0, 3).join(' | '));
  } finally { await app.close(); }
}

// ---- Compare ----------------------------------------------------------------------------
async function recordCompare() {
  const app = await openApp({ ...VIEW, httpPort: 8853, cdpPort: 9453 });
  const { page } = app;
  try {
    const board = new Storyboard(page, 'compare');
    const revA = await testId(page, 'Radiated — Rev A');
    const revB = await testId(page, 'Radiated — Rev B');
    await page.click('#tg-coverage-open');
    await sleep(900);
    await scrollTop(page);
    await board.shot(2.0);
    await page.click('#tg-compare-mode');
    await sleep(500);
    await board.shot(1.0);
    for (const t of [revA, revB]) {
      await page.eval(`document.querySelector('[data-tg-cell="${t}"][data-tg-cell-view="horizontal"]').click()`);
      await sleep(500);
      await board.shot(0.9);
    }
    await page.click('#tg-compare-run');
    await page.waitFor('!!document.getElementById("tg-compare-chart") && !!tgUi.compareChart', { timeoutMs: 8000 });
    await sleep(1300);
    await scrollTop(page);
    await board.shot(3.0);
    board.encode();
    if (page.errors.length) throw new Error('page errors: ' + page.errors.slice(0, 3).join(' | '));
  } finally { await app.close(); }
}

const only = process.argv.slice(2);
const jobs = { tour: recordTour, import: recordImport, compare: recordCompare };
for (const [name, job] of Object.entries(jobs)) {
  if (only.length && !only.includes(name)) continue;
  console.log(`recording ${name}…`);
  await job();
}
