import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { buildGraphReportSpec } from '../src/report/graph-report';

// Regression guard for the report/print escaping audit (item 222): page body HTML
// must escape attacker-controlled display fields once, and page headings stay plain
// text (the report shell escapes headings, so pre-escaping there double-escapes).
describe('report display-field escaping', () => {
  const payload = '"><img src=x onerror="window.__xss=1">';

  function build(projectName: string) {
    const project = normalizeProjectShape(new ProjectState().project);
    project.name = projectName;
    const g = createGraphShape('g', projectName, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.traces = [{ id: 't', label: payload, borderColor: '#000', hidden: false, freqs: [30, 1000], amps: [1, 2] }];
    g.markers = [{ freq: 100, amp: 40 }];
    g.doc = {
      eut: payload,
      engineer: '',
      notes: payload,
      equipmentId: payload,
      serialNumber: '',
      operationCondition: '',
      polarity: '',
      operatingMode: '',
      client: '',
      operator: '',
      customNotes: '',
      customFields: { [payload]: payload },
    };
    g.metaFieldOrder = ['eut', 'equipmentId', 'notes'];
    g.metaFieldVisible = { eut: true, equipmentId: true, notes: true };
    project.graphs = { g };
    project.currentGraphId = 'g';
    return buildGraphReportSpec(project, ['g'], {
      includePeaks: false,
      includeMarkers: true,
      showManualMarkers: true,
      generatedAt: '2026-12-18T00:00:00.000Z',
    });
  }

  test('escapes hostile metadata and trace labels in every page body', () => {
    const spec = build('Hostile & <img src=x>');
    const pages = spec.sections.flatMap((s) => s.pages);
    const html = pages.map((p) => p.bodyHtml).join('');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  test('data-table page headings keep the plain graph name for the shell to escape once', () => {
    const name = 'EUT & Mode <img src=x onerror="window.__xss=1">';
    const spec = build(name);
    const dataPage = spec.sections.flatMap((s) => s.pages).find((p) => p.heading.startsWith('Data Tables:'));
    expect(dataPage).toBeTruthy();
    expect(dataPage!.heading).toBe('Data Tables: ' + name);
    expect(dataPage!.heading).not.toContain('&amp;');
    expect(dataPage!.heading).not.toContain('&lt;');
  });
});
