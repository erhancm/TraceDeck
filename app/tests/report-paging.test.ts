import { describe, expect, test } from 'vitest';
import {
  MAX_TABLE_ROWS,
  ROWS_PER_PAGE,
  chunk,
  createCanvasIdFactory,
} from '../src/report/paging';

describe('report paging helpers', () => {
  test('chunk splits a list into ordered pages without dropping or duplicating items', () => {
    const pages = chunk([1, 2, 3, 4, 5], 2);
    expect(pages).toEqual([[1, 2], [3, 4], [5]]);
    expect(pages.flat()).toEqual([1, 2, 3, 4, 5]);
  });

  test('chunk returns one empty page only for an empty input', () => {
    expect(chunk([], 22)).toEqual([]);
    expect(chunk(['a'], 22)).toEqual([['a']]);
  });

  test('the shared limits keep the established report pagination', () => {
    expect(ROWS_PER_PAGE).toBe(22);
    expect(MAX_TABLE_ROWS).toBe(250);
  });

  test('canvas id factories keep their namespace prefix and increment monotonically', () => {
    const reportIds = createCanvasIdFactory('report');
    const compareIds = createCanvasIdFactory('compare');
    expect([reportIds('overview'), reportIds('zoom')]).toEqual(['canvas_report_overview_1', 'canvas_report_zoom_2']);
    expect([compareIds('overview'), compareIds('overview')]).toEqual(['canvas_compare_overview_1', 'canvas_compare_overview_2']);
  });
});
