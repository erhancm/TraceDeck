import { describe, test, expect } from 'vitest';
import { buildSpectrumSvg, type SvgDataset } from '../src/export/svg';

const RANGE = { xMin: 30, xMax: 1000, yMin: 0, yMax: 100 };

describe('buildSpectrumSvg', () => {
  test('produces a well-formed SVG document at the fixed 1200x600 size', () => {
    const svg = buildSpectrumSvg(RANGE, []);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1200" height="600">/);
    expect(svg.endsWith('</svg>')).toBe(true);
  });

  test('a hidden dataset is skipped entirely', () => {
    const ds: SvgDataset = { hidden: true, data: [{ x: 100, y: 50 }, { x: 200, y: 60 }], borderColor: '#123456' };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    expect(svg).not.toContain('#123456');
  });

  test('a dataset with fewer than 2 points is skipped', () => {
    const ds: SvgDataset = { data: [{ x: 100, y: 50 }], borderColor: '#123456' };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    expect(svg).not.toContain('#123456');
  });

  test('a scatter dataset without showLine renders circles, not a path', () => {
    const ds: SvgDataset = {
      type: 'scatter',
      showLine: false,
      data: [{ x: 100, y: 50 }, { x: 200, y: 60 }],
      borderColor: '#abcdef',
    };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    expect(svg).toContain('<circle');
    expect(svg).toContain('#abcdef');
    expect(svg).not.toMatch(/<path[^>]*stroke="#abcdef"/);
  });

  test('a line dataset renders a single path with M/L commands', () => {
    const ds: SvgDataset = { data: [{ x: 100, y: 50 }, { x: 200, y: 60 }, { x: 300, y: 70 }], borderColor: '#fedcba' };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    expect(svg).toMatch(/<path d="M[\d.]+,[\d.]+ L[\d.]+,[\d.]+ L[\d.]+,[\d.]+" fill="none" stroke="#fedcba"/);
  });

  test('points outside the axis range break the path into a new subpath', () => {
    const ds: SvgDataset = {
      data: [
        { x: 100, y: 50 },
        { x: 5000, y: 999 }, // out of range, should not appear
        { x: 200, y: 60 },
      ],
      borderColor: '#000',
    };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    const match = svg.match(/<path d="([^"]+)"/);
    expect(match).not.toBeNull();
    expect(match![1]).toContain('M');
    // two separate M-started subpaths since the middle point is out of view
    expect(match![1].split('M').length - 1).toBe(2);
  });

  test('a dashed border renders stroke-dasharray', () => {
    const ds: SvgDataset = { data: [{ x: 100, y: 50 }, { x: 200, y: 60 }], borderColor: '#000', borderDash: [4, 4] };
    const svg = buildSpectrumSvg(RANGE, [ds]);
    expect(svg).toContain('stroke-dasharray="4,4"');
  });

  test('x-axis tick marks are generated at each visible decade', () => {
    const svg = buildSpectrumSvg(RANGE, []);
    // decades within [30, 1000]: 100, 1000 (formatted via toLocaleString)
    expect(svg).toContain('>100<');
    expect(svg).toContain(`>${(1000).toLocaleString()}<`);
  });
});
