import { describe, expect, test } from 'vitest';
import { ProjectState, normalizeProjectShape, createGraphShape } from '../src/state/store';
import { buildGraphReportSpec } from '../src/report/graph-report';

describe('report zoom window caption escaping', () => {
  test('escapes HTML in zoom window bounds and name', () => {
    const payload = '"><img src=x onerror="window.__xss=1">';
    const project = normalizeProjectShape(new ProjectState().project);
    project.name = 'Zoom escape';
    const g = createGraphShape('g', 'View', { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
    g.traces = [{ id: 't', label: 'T', borderColor: '#000', hidden: false, freqs: [30, 1000], amps: [1, 2] }];
    // Untrusted snapshot data: the type says number, but validation does not coerce
    // individual zoom-window fields, so a hostile file can carry markup here.
    g.zoomWindows = [{
      name: payload,
      xMin: payload as unknown as number,
      xMax: 100,
      yMin: 0,
      yMax: 80,
      visible: true,
      enabled: true,
    }];
    project.graphs['g'] = g;
    project.currentGraphId = 'g';

    const spec = buildGraphReportSpec(project, ['g'], {
      includePeaks: false,
      includeMarkers: false,
      showManualMarkers: false,
      generatedAt: '2026-12-18T00:00:00.000Z',
    });
    const html = spec.sections.flatMap((s) => s.pages).map((p) => p.bodyHtml).join('');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('zoom-caption');
  });
});
