import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape } from '../src/state/store';
import { addEut, addMode, addTest } from '../src/state/organizer-create';
import {
  coverageCompareTrayChipsHtml,
  coverageCompareTrayState,
  type CoverageCompareTrayState,
} from '../src/ui/coverage-compare-tray';
import type { Project } from '../src/types/project';

function freshProject(): Project {
  const s = new ProjectState();
  return normalizeProjectShape(s.project);
}

function fixture() {
  const project = freshProject();
  const alpha = addEut(project, { name: 'Alpha', serial: 'A1' })!;
  const standby = addMode(project, alpha.id, { name: 'Standby', condition: '120 V' })!;
  const rad1 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'CISPR 11 radiated', standard: 'CISPR 11',
    category: 'radiated',
  })!;
  const rad2 = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'CISPR 11 radiated 2', standard: 'CISPR 11',
    category: 'radiated',
  })!;
  const cond = addTest(project, {
    eutId: alpha.id, modeId: standby.id, name: 'Conducted Line', standard: 'CISPR 11',
    category: 'conducted', conductor: 'L', rangeMin: 0.15, rangeMax: 30,
  })!;
  return { project, alpha, standby, rad1, rad2, cond };
}

function state(
  project: Project,
  picks: Array<{ testId: string; view: 'horizontal' | 'vertical' | 'qp' | 'avg' | 'pk' }>,
  active = false,
): CoverageCompareTrayState {
  return coverageCompareTrayState(project, picks, { active });
}

describe('coverage compare tray state', () => {
  test('inactive with no picks hides the tray and hint, and disables Compare and Clear', () => {
    const f = fixture();
    const s = state(f.project, []);
    expect(s.active).toBe(false);
    expect(s.trayHidden).toBe(true);
    expect(s.modeText).toBe('⇄ Compare');
    expect(s.hintHidden).toBe(true);
    expect(s.hintText).toBe('Tip: Ctrl/⌘-click a cell, or turn on Compare mode, to pick measurements for the overlay.');
    expect(s.kind).toBeNull();
    expect(s.picks).toEqual([]);
    expect(s.runDisabled).toBe(true);
    expect(s.runTitle).toBe('Overlay the picked measurements');
    expect(s.runText).toBe('Compare');
    expect(s.clearDisabled).toBe(true);
    expect(coverageCompareTrayChipsHtml(s)).toBe(
      '<span class="tg-compare-chip-empty">No measurements picked yet — click a role cell (H/V or L/N).</span>',
    );
  });

  test('a single radiated pick shows the tray, kind badge, chip and Compare 1', () => {
    const f = fixture();
    const s = state(f.project, [{ testId: f.rad1.id, view: 'horizontal' }]);
    expect(s.trayHidden).toBe(false);
    expect(s.modeText).toBe('⇄ Compare');
    expect(s.hintHidden).toBe(false);
    expect(s.hintText).toContain('Tip: Ctrl/⌘-click a cell');
    expect(s.kind).toEqual({ categoryKey: 'radiated', category: 'Radiated', unit: 'dBµV/m' });
    expect(s.picks).toEqual([{
      index: 0,
      key: f.rad1.id + '|horizontal',
      name: 'Alpha · Standby · CISPR 11 radiated · H',
      colorClass: 'cp-0',
    }]);
    expect(s.runDisabled).toBe(true);
    expect(s.runTitle).toBe('Overlay the picked measurements');
    expect(s.runText).toBe('Compare 1');
    expect(s.clearDisabled).toBe(false);
    expect(coverageCompareTrayChipsHtml(s)).toBe(
      '<span class="tg-compare-kind tg-compare-kind-radiated"><span class="tg-compare-kind-dot"></span>Radiated · dBµV/m</span>'
      + '<span class="tg-compare-chip" title="Alpha · Standby · CISPR 11 radiated · H">'
      + '<span class="tg-compare-dot cp-0"></span>'
      + '<span class="tg-compare-chip-label">Alpha · Standby · CISPR 11 radiated · H</span>'
      + '<button type="button" data-tg-compare-remove="' + f.rad1.id + '|horizontal" title="Remove Alpha · Standby · CISPR 11 radiated · H from comparison" aria-label="Remove Alpha · Standby · CISPR 11 radiated · H from comparison">×</button>'
      + '</span>',
    );
  });

  test('compare mode with no picks shows the mode hint and hides the kind badge', () => {
    const f = fixture();
    const s = state(f.project, [], true);
    expect(s.active).toBe(true);
    expect(s.trayHidden).toBe(false);
    expect(s.modeText).toBe('✓ Compare mode');
    expect(s.hintHidden).toBe(false);
    expect(s.hintText).toBe('Compare mode: click a role cell (H/V or L/N) to add it; click one again to take it out.');
    expect(s.kind).toBeNull();
    expect(s.runDisabled).toBe(true);
    expect(s.clearDisabled).toBe(true);
    expect(coverageCompareTrayChipsHtml(s)).toContain('tg-compare-chip-empty');
  });

  test('two same-category picks enable Compare and render both chips in order', () => {
    const f = fixture();
    const s = state(f.project, [
      { testId: f.rad2.id, view: 'vertical' },
      { testId: f.rad1.id, view: 'horizontal' },
    ], true);
    expect(s.hintHidden).toBe(false);
    expect(s.hintText).toBe(
      'Compare mode: click a role cell (H/V or L/N) to add it; click one again to take it out.'
      + ' Comparing Radiated measurements · dBµV/m.',
    );
    expect(s.picks.map((p) => p.index)).toEqual([0, 1]);
    expect(s.picks.map((p) => p.colorClass)).toEqual(['cp-0', 'cp-1']);
    expect(s.picks.map((p) => p.key)).toEqual([
      f.rad2.id + '|vertical',
      f.rad1.id + '|horizontal',
    ]);
    expect(s.picks.map((p) => p.name)).toEqual([
      'Alpha · Standby · CISPR 11 radiated 2 · V',
      'Alpha · Standby · CISPR 11 radiated · H',
    ]);
    expect(s.runDisabled).toBe(false);
    expect(s.runText).toBe('Compare 2');
    expect(s.clearDisabled).toBe(false);
    const html = coverageCompareTrayChipsHtml(s);
    expect(html).toContain('tg-compare-dot cp-0');
    expect(html).toContain('tg-compare-dot cp-1');
    expect(html).toContain('data-tg-compare-remove="' + f.rad2.id + '|vertical"');
    expect(html).toContain('data-tg-compare-remove="' + f.rad1.id + '|horizontal"');
  });

  test('mixed radiated and conducted picks disable Compare with the mixed-category title', () => {
    const f = fixture();
    const s = state(f.project, [
      { testId: f.rad1.id, view: 'horizontal' },
      { testId: f.cond.id, view: 'qp' },
    ]);
    expect(s.kind).toEqual({ categoryKey: 'radiated', category: 'Radiated', unit: 'dBµV/m' });
    expect(s.runDisabled).toBe(true);
    expect(s.runTitle).toBe('Radiated and conducted measurements cannot share a comparison.');
    expect(s.runText).toBe('Compare 2');
    expect(s.clearDisabled).toBe(false);
    expect(coverageCompareTrayChipsHtml(s)).toContain(f.cond.id + '|qp');
  });

  test('conducted first pick uses the conducted category badge and hint suffix', () => {
    const f = fixture();
    const s = state(f.project, [{ testId: f.cond.id, view: 'qp' }], true);
    expect(s.kind).toEqual({ categoryKey: 'conducted', category: 'Conducted', unit: 'dBµV' });
    expect(s.hintText).toContain(' Comparing Conducted measurements · dBµV.');
    expect(coverageCompareTrayChipsHtml(s)).toContain('tg-compare-kind-conducted');
  });

  test('a removed first test leaves no kind badge but still lists its chip', () => {
    const f = fixture();
    const s = state(f.project, [
      { testId: 'test_missing', view: 'horizontal' },
      { testId: f.rad1.id, view: 'horizontal' },
    ]);
    expect(s.kind).toBeNull();
    expect(s.picks[0].name).toBe('Removed test');
    expect(s.picks[1].name).toBe('Alpha · Standby · CISPR 11 radiated · H');
    expect(s.runDisabled).toBe(false);
    const html = coverageCompareTrayChipsHtml(s);
    expect(html).not.toContain('tg-compare-kind');
    expect(html).toContain('title="Removed test"');
  });

  test('hostile names are escaped in chip titles, labels and remove keys', () => {
    const f = fixture();
    const tests = { ...f.project.tests };
    tests[f.rad1.id] = { ...tests[f.rad1.id], name: 'CISPR <img src=x> "q" & \'s\'' };
    const euts = { ...f.project.euts!, [f.alpha.id]: { ...f.project.euts![f.alpha.id], name: '<b>EUT</b>' } };
    const project = { ...f.project, tests, euts };
    const s = state(project, [{ testId: f.rad1.id, view: 'horizontal' }]);
    const html = coverageCompareTrayChipsHtml(s);
    expect(s.picks[0].name).toBe("<b>EUT</b> · Standby · CISPR <img src=x> \"q\" & 's' · H");
    expect(html).toContain('title="&lt;b&gt;EUT&lt;/b&gt; · Standby · CISPR &lt;img src=x&gt; &quot;q&quot; &amp; &#39;s&#39; · H"');
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('<b>EUT</b>');
  });

  test('explicit state renders the chip markup without a project', () => {
    const s: CoverageCompareTrayState = {
      active: true,
      trayHidden: false,
      modeText: '✓ Compare mode',
      hintHidden: false,
      hintText: 'hint',
      kind: { categoryKey: 'conducted', category: 'Conducted', unit: 'dBµV' },
      picks: [
        { index: 0, key: 'test_x|qp', name: 'EUT · Mode · Test · QP', colorClass: 'cp-0' },
      ],
      runDisabled: true,
      runTitle: 'Overlay the picked measurements',
      runText: 'Compare 1',
      clearDisabled: false,
    };
    const html = coverageCompareTrayChipsHtml(s);
    expect(html.startsWith(
      '<span class="tg-compare-kind tg-compare-kind-conducted"><span class="tg-compare-kind-dot"></span>Conducted · dBµV</span>',
    )).toBe(true);
    expect(html).toContain('data-tg-compare-remove="test_x|qp"');
    expect(coverageCompareTrayChipsHtml({ ...s, picks: [] })).toBe(
      '<span class="tg-compare-chip-empty">No measurements picked yet — click a role cell (H/V or L/N).</span>',
    );
  });
});
