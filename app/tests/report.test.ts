import { describe, test, expect } from 'vitest';
import {
  printLimitChecked,
  buildGraphPrintPayload,
  buildGraphMetaTableHTML,
  buildPeaksTableHTML,
  buildMarkersTableHTML,
  getChartHeight,
  type PrintableGraph,
  type MetaTableGraph,
} from '../src/report/payload';

describe('printLimitChecked', () => {
  test('uses runtime checkbox state when recorded, even if false', () => {
    const graph = { limitCheckedStates: { 'limit-a': false }, limits: { 'limit-a': { label: 'A', data: [], defaultChecked: true } } };
    expect(printLimitChecked(graph, 'limit-a')).toBe(false);
  });

  test('falls back to defaultChecked when no runtime state was recorded', () => {
    const graph = { limitCheckedStates: {}, limits: { 'limit-a': { label: 'A', data: [], defaultChecked: true } } };
    expect(printLimitChecked(graph, 'limit-a')).toBe(true);
  });

  test('false when the key is unknown entirely', () => {
    expect(printLimitChecked({}, 'limit-missing')).toBe(false);
  });
});

describe('buildGraphPrintPayload', () => {
  function makeGraph(overrides: Partial<PrintableGraph> = {}): PrintableGraph {
    return {
      traces: [
        { id: 't1', label: 'Trace 1', borderColor: '#111', hidden: false, freqs: [30, 500, 1000], amps: [40, 45, 50] },
      ],
      limits: {},
      markers: [],
      zoomWindows: [],
      limitCheckedStates: {},
      ...overrides,
    };
  }

  test('hidden traces are excluded from both traces[] and the range', () => {
    const payload = buildGraphPrintPayload(
      makeGraph({
        traces: [
          { id: 't1', label: 'Visible', borderColor: '#111', hidden: false, freqs: [30, 1000], amps: [10, 20] },
          { id: 't2', label: 'Hidden', borderColor: '#222', hidden: true, freqs: [1, 5000], amps: [-50, 200] },
        ],
      }),
    );
    expect(payload.traces).toHaveLength(1);
    expect(payload.traces[0].label).toBe('Visible');
    expect(payload.range.xMin).toBe(30);
    expect(payload.range.xMax).toBe(1000);
  });

  test('a configured viewport overrides the data-derived range verbatim', () => {
    const graph = makeGraph({
      traces: [{ id: 't1', label: 'T', borderColor: '#111', hidden: false, freqs: [30, 1000], amps: [3.2, 46.5] }],
    });
    const payload = buildGraphPrintPayload(graph, { xMin: 150, xMax: 6000, yMin: 5, yMax: 95 });
    // No widening to fit the trace, and no rounding of the y extent.
    expect(payload.range).toEqual({ xMin: 150, xMax: 6000, yMin: 5, yMax: 95 });
  });

  test('a garbage viewport is sanitized rather than blanking the printed axis', () => {
    const payload = buildGraphPrintPayload(makeGraph(), { xMin: 0, xMax: NaN, yMin: 0, yMax: 0 });
    expect(payload.range.xMin).toBe(30);
    expect(payload.range.xMax).toBe(1000);
    expect(payload.range.yMax).toBe(10);
  });

  test('trace data zips freqs/amps into {x,y} points', () => {
    const payload = buildGraphPrintPayload(makeGraph());
    expect(payload.traces[0].data).toEqual([
      { x: 30, y: 40 },
      { x: 500, y: 45 },
      { x: 1000, y: 50 },
    ]);
  });

  test('Y range rounds out to whole multiples of 10', () => {
    const payload = buildGraphPrintPayload(makeGraph({ traces: [{ id: 't1', label: 'T', borderColor: '#111', hidden: false, freqs: [30, 1000], amps: [3.2, 46.5] }] }));
    expect(payload.range.yMin).toBe(0);
    expect(payload.range.yMax).toBe(50);
  });

  test('empty graph falls back to default 30-1000 MHz / 0-80 dB range', () => {
    const payload = buildGraphPrintPayload(makeGraph({ traces: [] }));
    expect(payload.range).toEqual({ xMin: 30, xMax: 1000, yMin: 0, yMax: 80 });
  });

  test('a checked limit line extends the overview range beyond the trace data', () => {
    const payload = buildGraphPrintPayload(
      makeGraph({
        limits: {
          'limit-imported-a': { label: 'L', color: '#f00', data: [{ x: 10, y: 90 }, { x: 2000, y: 90 }], defaultChecked: true },
        },
      }),
    );
    expect(payload.limits[0].checked).toBe(true);
    expect(payload.range.xMin).toBe(10);
    expect(payload.range.xMax).toBe(2000);
    expect(payload.range.yMax).toBe(90);
  });

  test('an unchecked limit line does not affect the range', () => {
    const payload = buildGraphPrintPayload(
      makeGraph({
        limits: {
          'limit-imported-a': { label: 'L', color: '#f00', data: [{ x: 10, y: 999 }], defaultChecked: false },
        },
      }),
    );
    expect(payload.limits[0].checked).toBe(false);
    expect(payload.range.yMax).toBe(50);
  });

  test('markers map freq/amp to x/y; enabled zoom windows are kept and escaped', () => {
    const payload = buildGraphPrintPayload(
      makeGraph({
        markers: [{ freq: 100, amp: 55 }],
        zoomWindows: [
          { name: '<script>', xMin: 1, xMax: 2, yMin: 3, yMax: 4, visible: true, enabled: true },
          { name: 'Disabled', xMin: 1, xMax: 2, yMin: 3, yMax: 4, visible: true, enabled: false },
        ],
      }),
    );
    expect(payload.markers).toEqual([{ x: 100, y: 55 }]);
    expect(payload.zoomWindows).toHaveLength(1);
    expect(payload.zoomWindows[0].name).toBe('&lt;script&gt;');
  });

  test('showManualMarkers: false strips markers from the printed payload', () => {
    const graph = makeGraph({ markers: [{ freq: 100, amp: 55 }] });
    expect(buildGraphPrintPayload(graph, null, false).markers).toEqual([]);
    // Still on by default, and unaffected by the viewport argument.
    expect(buildGraphPrintPayload(graph).markers).toEqual([{ x: 100, y: 55 }]);
    expect(buildGraphPrintPayload(graph, { xMin: 30, xMax: 1000, yMin: 0, yMax: 80 }).markers).toEqual([
      { x: 100, y: 55 },
    ]);
  });
});

describe('buildGraphMetaTableHTML', () => {
  const notShared = () => false;

  function makeGraph(overrides: Partial<MetaTableGraph> = {}): MetaTableGraph {
    return {
      doc: {
        eut: '', engineer: '', notes: '', equipmentId: '', serialNumber: '',
        operationCondition: '', polarity: '', operatingMode: '', client: '',
        operator: '', customNotes: '', customFields: {},
      },
      metaFieldOrder: [],
      metaFieldVisible: {},
      ...overrides,
    };
  }

  test('empty graph with no visible fields returns empty string', () => {
    expect(buildGraphMetaTableHTML(makeGraph(), notShared, {})).toBe('');
  });

  test('a visible short field renders in the compact grid', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, eut: 'Widget-9' }, metaFieldOrder: ['eut'], metaFieldVisible: { eut: true } }),
      notShared,
      {},
    );
    expect(html).toContain('Equipment Under Test (EUT)');
    expect(html).toContain('Widget-9');
    expect(html).toContain('meta-grid');
  });

  test('a hidden field is excluded even if it has a value', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, eut: 'Widget-9' }, metaFieldOrder: ['eut'], metaFieldVisible: { eut: false } }),
      notShared,
      {},
    );
    expect(html).toBe('');
  });

  test('notes render full-width in the clamped section, not the grid', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, notes: 'Long lab note' }, metaFieldOrder: ['notes'], metaFieldVisible: { notes: true } }),
      notShared,
      {},
    );
    expect(html).toContain('meta-value-clamp');
    expect(html).toContain('Long lab note');
    expect(html).not.toContain('meta-grid');
  });

  test('a shared field reads from sharedDoc instead of the graph doc', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, client: 'Wrong' }, metaFieldOrder: ['client'], metaFieldVisible: { client: true } }),
      (key) => key === 'client',
      { client: 'Shared Client' },
    );
    expect(html).toContain('Shared Client');
    expect(html).not.toContain('Wrong');
  });

  test('custom fields render alongside built-in fields', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, customFields: { 'Batch #': '42' } } }),
      notShared,
      {},
    );
    expect(html).toContain('Batch #');
    expect(html).toContain('42');
  });

  test('field values are HTML-escaped', () => {
    const html = buildGraphMetaTableHTML(
      makeGraph({ doc: { ...makeGraph().doc, eut: '<script>' }, metaFieldOrder: ['eut'], metaFieldVisible: { eut: true } }),
      notShared,
      {},
    );
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });
});

describe('buildPeaksTableHTML', () => {
  test('returns empty string for undefined/empty peaks', () => {
    expect(buildPeaksTableHTML(undefined as unknown as never[])).toBe('');
    expect(buildPeaksTableHTML([])).toBe('');
  });

  test('formats numbers to the right decimal places and includes table structure', () => {
    const peak = { trace: 't1', freq: 100.123456, amp: 50.1, limitVal: 60.1, margin: 10.123456 };
    const html = buildPeaksTableHTML([peak]);
    expect(html).toContain('<table>');
    expect(html).toContain('<td>100.1235</td>');
    expect(html).toContain('<strong>50.10</strong>');
    expect(html).toContain('<td>60.10</td>');
    expect(html).toContain('+10.12 dB');
  });

  test('sorts peaks descending by margin (mutates input)', () => {
    const peaks = [
      { trace: 'a', freq: 100, amp: 10, limitVal: 20, margin: 5 },
      { trace: 'b', freq: 200, amp: 20, limitVal: 30, margin: 15 },
      { trace: 'c', freq: 300, amp: 30, limitVal: 40, margin: 10 },
    ];
    buildPeaksTableHTML(peaks);
    expect(peaks.map((p) => p.margin)).toEqual([15, 10, 5]);
  });
});

describe('buildMarkersTableHTML', () => {
  test('returns empty string for undefined/empty markers', () => {
    expect(buildMarkersTableHTML(undefined as unknown as never[])).toBe('');
    expect(buildMarkersTableHTML([])).toBe('');
  });

  test('numbers markers starting at 1 and formats decimals', () => {
    const html = buildMarkersTableHTML([
      { freq: 123.45678, amp: -12.345 },
      { freq: 0, amp: 0 },
    ]);
    expect(html).toContain('Marker 1');
    expect(html).toContain('Marker 2');
    expect(html).toContain('<td>123.4568</td>');
    expect(html).toContain('<strong>-12.35</strong>');
    expect(html).toContain('—');
  });

  test('contains expected table structure', () => {
    const html = buildMarkersTableHTML([{ freq: 1.1, amp: 2.2 }]);
    expect(html).toContain('<table>');
    expect(html).toContain('Target Label');
    expect(html).toContain('Delta');
  });
});

describe('getChartHeight', () => {
  test('base height for 0 traces / 0 zoom windows', () => {
    expect(getChartHeight(0, 0)).toBe(90);
  });

  test('traceExtra caps at 20mm for many traces', () => {
    expect(getChartHeight(50, 0)).toBe(110);
  });

  test('overall cap of 130mm with large arguments', () => {
    expect(getChartHeight(50, 100)).toBe(130);
  });

  test('typical mid-range case', () => {
    expect(getChartHeight(5, 3)).toBe(111);
  });
});
