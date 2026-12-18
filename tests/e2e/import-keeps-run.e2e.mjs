// End-to-end check that adding a trace to a view that is already filed under a test and run
// leaves that view where it is.
//
// The report: importing the EMC32 sample into the demo project's Neutral QP view moved that
// view into a brand-new run and turned it into the Peak lane. The import's filing step re-filed
// every landing view, and guessed its role from its name — "Neutral" is a conductor, and
// conductor names land in the Peak lane. A view that already has its test and run keeps them.
//
// Uses only the public synthetic demo project and EMC32 sample (no private data).
//
//   node tests/e2e/import-keeps-run.e2e.mjs
import { join } from 'node:path';
import { openApp, setFiles, sleep, repo } from '../../scripts/demo/media-lib.mjs';

const app = await openApp({ httpPort: Number(process.env.PORT || 8857), cdpPort: Number(process.env.CDP_PORT || 9457) });
const { page } = app;
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !detail ? '' : ' — ' + detail));
  if (!ok) failures++;
};
const state = () => page.eval(`(() => {
  const p = projectState.project; const g = p.graphs['ce-n-qp'];
  return { viewKind: g.viewKind, runId: g.runId, runViews: JSON.stringify(p.runs[g.runId] && p.runs[g.runId].views), runs: Object.keys(p.runs).length };
})()`);

try {
  const before = await state();
  await page.click('#btn-import-traces'); await sleep(600);
  await setFiles(page, '#import-ws-input', [join(repo, 'samples/emc32-qp-after-x2-cap.Result')]); await sleep(1200);
  await page.click('#iws-add-each'); await sleep(500);
  await page.eval(`(() => { const s = document.querySelector('#import-ws-dialog .iws-dest-select'); s.value = 'ce-n-qp'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(400);
  await page.click('#iws-commit'); await sleep(1800);
  const after = await state();
  check('the Neutral QP view is still the QP lane', after.viewKind === 'qp', after.viewKind);
  check('it stays in its own run', after.runId === before.runId, before.runId + ' → ' + after.runId);
  check('that run still holds its QP and AVG views', after.runViews === before.runViews, after.runViews);
  check('no new run was made', after.runs === before.runs, before.runs + ' → ' + after.runs);
  const traces = await page.eval(`Object.values(Chart.instances).find(c => c.canvas.id === 'emcChart').data.datasets.filter(d => (d.data || []).length > 100).length`);
  check('the EMC32 trace is drawn next to the original', traces >= 2, String(traces));
  check('no uncaught page errors', page.errors.length === 0, page.errors.slice(0, 3).join(' | '));
} finally {
  await app.close();
}
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures ? 1 : 0);
