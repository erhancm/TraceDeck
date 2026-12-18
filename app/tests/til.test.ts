import { describe, test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  readCString,
  findAllMarkerPositions,
  findGuidMarkerPositions,
  extractFloatArrayAbsolute,
  extractBandItemLimitPoints,
  parseTILBinary,
  extractTILGraphs,
  extractTILProfileDate,
  extractTILDateStamps,
  readTileSetupBlock,
  summarizeTILBatchFile,
} from '../src/parsers/til';
import type { TILObjectType } from '../src/types/til';
import { hasFixture } from './fixtures';

function makeDoublesView(values: number[]) {
  const buf = new ArrayBuffer(values.length * 8);
  const view = new DataView(buf);
  values.forEach((v, i) => view.setFloat64(i * 8, v, true));
  return { bytes: new Uint8Array(buf), view: new DataView(buf) };
}

function buildMinimalTILBytes(version = 'test', pngSize = 0): Uint8Array {
  const verBytes = new TextEncoder().encode(version);
  const headerSize = 4 + 1 + 1 + verBytes.length + 1 + 4 + 4 + 4 + pngSize;
  const buf = new ArrayBuffer(headerSize);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  let pos = 0;
  bytes[pos++] = 0x54;
  bytes[pos++] = 0x49;
  bytes[pos++] = 0x4c;
  bytes[pos++] = 0x45; // TILE
  bytes[pos++] = 0x00;
  bytes[pos++] = verBytes.length;
  verBytes.forEach((b) => {
    bytes[pos++] = b;
  });
  bytes[pos++] = 0x00;
  view.setUint32(pos, 0, true);
  pos += 4;
  view.setUint32(pos, 0, true);
  pos += 4;
  view.setUint32(pos, pngSize, true);
  pos += 4;
  return bytes;
}

describe('readCString', () => {
  test('reads null-terminated ASCII and reports end offset', () => {
    const bytes = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00]); // "hello\0"
    expect(readCString(bytes, 0)).toEqual({ str: 'hello', end: 5 });
  });
  test('empty string for an immediate null byte', () => {
    expect(readCString(new Uint8Array([0x00, 0x41]), 0)).toEqual({ str: '', end: 0 });
  });
  test('reads from a mid-array offset', () => {
    const bytes = new Uint8Array([0x41, 0x42, 0x68, 0x69, 0x00]);
    expect(readCString(bytes, 2)).toEqual({ str: 'hi', end: 4 });
  });
  test('reads to end of buffer when no null present', () => {
    expect(readCString(new Uint8Array([0x41, 0x42, 0x43]), 0)).toEqual({ str: 'ABC', end: 3 });
  });
});

describe('findAllMarkerPositions', () => {
  test('[] when not found', () => {
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x42, 0x43]), 'XYZ', 0)).toEqual([]);
  });
  test('single and multiple occurrences, ascending', () => {
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x42, 0x43, 0x44]), 'BC', 0)).toEqual([1]);
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x42, 0x41, 0x42, 0x43]), 'AB', 0)).toEqual([0, 2]);
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x41, 0x41]), 'A', 0)).toEqual([0, 1, 2]);
  });
  test('respects fromIdx', () => {
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x42, 0x41, 0x42]), 'AB', 2)).toEqual([2]);
    expect(findAllMarkerPositions(new Uint8Array([0x41, 0x42, 0x43]), 'AB', 1)).toEqual([]);
  });
});

describe('extractFloatArrayAbsolute', () => {
  test('null when byteLen too small', () => {
    const { bytes, view } = makeDoublesView([1, 2]);
    expect(extractFloatArrayAbsolute(bytes, view, 0, 16, 'cf')).toBeNull();
  });
  test('null when everything decodes to NaN (0xFF fill)', () => {
    const bytes = new Uint8Array(80).fill(0xff);
    expect(extractFloatArrayAbsolute(bytes, new DataView(bytes.buffer), 0, 80, 'cf')).toBeNull();
  });
  test('extracts a scalar array for cf type', () => {
    const values = [1, 2, 3, 4, 5, 6];
    const { bytes, view } = makeDoublesView(values);
    const result = extractFloatArrayAbsolute(bytes, view, 0, values.length * 8, 'cf');
    expect(result).not.toBeNull();
    expect(result!.data.length).toBeGreaterThanOrEqual(4);
    expect(result).toHaveProperty('endBytePos');
  });
  test('respects absStart offset', () => {
    const values = [1, 2, 3, 4, 5, 6];
    const valueBuf = makeDoublesView(values).bytes;
    const padded = new Uint8Array(16 + values.length * 8);
    padded.set(valueBuf, 16);
    const result = extractFloatArrayAbsolute(padded, new DataView(padded.buffer), 16, values.length * 8, 'cf');
    expect(result).not.toBeNull();
    expect(result!.data.length).toBeGreaterThanOrEqual(4);
  });
  test('trace type yields {x, y} pairs; MHz kept, Hz normalized to MHz', () => {
    const mhz = [[30, 45], [31, 46], [32, 44], [33, 43], [34, 42], [35, 41]];
    const r1 = extractFloatArrayAbsolute(...withView(mhz.flat()), 0, mhz.length * 16, 'trace');
    expect(r1).not.toBeNull();
    const p0 = r1!.data[0] as { x: number; y: number };
    expect(p0).toHaveProperty('x');
    expect(p0.x).toBeCloseTo(30, 3);

    const hz = [[100e6, 50], [200e6, 51], [300e6, 52], [400e6, 53], [500e6, 54], [600e6, 55]];
    const r2 = extractFloatArrayAbsolute(...withView(hz.flat()), 0, hz.length * 16, 'trace');
    expect(r2).not.toBeNull();
    if (r2!.data.length > 0) {
      expect((r2!.data[0] as { x: number; y: number }).x).toBeCloseTo(100, 0);
    }
  });
});

// Helper: spread makeDoublesView into (bytes, view) argument positions.
function withView(values: number[]): [Uint8Array, DataView] {
  const { bytes, view } = makeDoublesView(values);
  return [bytes, view];
}

// Helper: 1-byte length-prefixed ASCII string, as BandItem labels are stored.
function pascalStr(s: string): number[] {
  return [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];
}

describe('extractBandItemLimitPoints', () => {
  test('reads freq/amp label pairs, ignoring binary padding between them', () => {
    const bytes = new Uint8Array([
      ...pascalStr('100.00M'),
      0, 0, 0, 0, 0xcc, 0xbf, // padding, as seen between real label pairs
      ...pascalStr('44.60'),
      0xcd, 0xcc, 0xcc, 0xcc, 0xcc, 0x4c, 0x46, 0x40, // trailing double bytes
    ]);
    const points = extractBandItemLimitPoints(bytes, 0, bytes.length);
    expect(points).toEqual([{ x: 100, y: 44.6 }]);
  });

  test('converts GHz labels to MHz and preserves duplicate-frequency jump pairs', () => {
    const bytes = new Uint8Array([
      ...pascalStr('108.00M'),
      ...pascalStr('45.14'),
      ...pascalStr('108.00M'),
      ...pascalStr('35.00'),
      ...pascalStr('1.22G'),
      ...pascalStr('52.00'),
    ]);
    const points = extractBandItemLimitPoints(bytes, 0, bytes.length);
    expect(points).toEqual([
      { x: 108, y: 45.14 },
      { x: 108, y: 35 },
      { x: 1220, y: 52 },
    ]);
  });

  test('ignores unit-less numeric tokens and non-matching text', () => {
    const bytes = new Uint8Array([...pascalStr('BandItem'), ...pascalStr('1'), ...pascalStr('960.00M'), ...pascalStr('60.29')]);
    const points = extractBandItemLimitPoints(bytes, 0, bytes.length);
    expect(points).toEqual([{ x: 960, y: 60.29 }]);
  });

  test('empty range yields no points', () => {
    expect(extractBandItemLimitPoints(new Uint8Array(0), 0, 0)).toEqual([]);
  });
});

describe('parseTILBinary', () => {
  test('throws when TILE magic missing', () => {
    expect(() => parseTILBinary(new Uint8Array(8))).toThrow('Not a valid TIL file');
    expect(() => parseTILBinary(new Uint8Array([0x54, 0x49, 0x4c, 0x46, 0x00]))).toThrow('Not a valid TIL file');
  });
  test('parses a minimal valid file with no objects', () => {
    const result = parseTILBinary(buildMinimalTILBytes('7.10.1.3', 0));
    expect(Array.isArray(result.objects)).toBe(true);
    expect(result.objects).toHaveLength(0);
    expect(result).toHaveProperty('pngUrl');
  });
  test('pngUrl is null in node (no Blob/URL.createObjectURL of size)', () => {
    expect(parseTILBinary(buildMinimalTILBytes('test', 0)).pngUrl).toBeNull();
  });
});

describe('summarizeTILBatchFile', () => {
  test('error result', () => {
    expect(summarizeTILBatchFile({ error: 'boom' })).toEqual({ status: 'error', message: 'boom' });
  });
  test('empty result', () => {
    expect(summarizeTILBatchFile({ objects: [] }).status).toBe('empty');
  });
  test('counts by type', () => {
    const mk = (type: TILObjectType) => ({
      name: 'x',
      type,
      byteOffset: 0,
      dataStart: 0,
      data: [{ x: 1, y: 2 }],
      pointCount: 1,
    });
    const s = summarizeTILBatchFile({ objects: [mk('trace'), mk('trace'), mk('limit'), mk('cf')] });
    expect(s.status).toBe('ok');
    if (s.status === 'ok') {
      expect(s.total).toBe(4);
      expect(s.counts.trace).toBe(2);
      expect(s.counts.limit).toBe(1);
      expect(s.counts.cf).toBe(1);
    }
  });
});

// ─── A window's series list ──────────────────────────────────────────────────────
// The graph/table windows are recognised by the series captions in their record, which the
// parser used to test for and throw away. They are now read out in legend order: they are the
// file's own answer to "what does this graph draw", and the import preview shows them.
describe('extractTILGraphs series list', () => {
  const GUID = '6AB1C6AE-CC79-4912-A2EC-C49E51EEB888';

  /**
   * A window record as TILE writes it: the class name (only on the first window of a class),
   * then one length-prefixed string holding `<caption>/{GUID}`, then one length-prefixed
   * caption per series drawn. The length byte is part of the printable run the parser walks
   * back over, which is why the real captions carry their GUID in the same string.
   */
  function buildWindow(className: string | null, caption: string, series: string[], trailing: string[] = []): Uint8Array {
    const bytes: number[] = [];
    const push = (s: string) => {
      bytes.push(s.length);
      for (const ch of s) bytes.push(ch.charCodeAt(0));
    };
    if (className) push(className);
    push(`${caption}/{${GUID}}`);
    for (const name of series) bytes.push(name.length, ...[...name].map((ch) => ch.charCodeAt(0)));
    // A real window record never ends at its caption: its item records and layout fields
    // follow, and the scan needs bytes past the GUID marker to see the marker at all.
    bytes.push(...new Array(24).fill(0x00));
    // The record also repeats the caption as the graph's own title, followed by the lines and
    // axis titles TILE writes there — the block the setup reader looks for.
    if (trailing.length > 0) {
      bytes.push(caption.length, ...[...caption].map((ch) => ch.charCodeAt(0)));
      for (const text of trailing) bytes.push(text.length, ...[...text].map((ch) => ch.charCodeAt(0)));
    }
    return new Uint8Array(bytes);
  }

  test('reads the series captions in legend order', () => {
    const bytes = buildWindow('CNDisplayObject', 'EN55014-1 Radiated Emissions',
      ['Limit', 'Emission', 'Suspects', 'Result QP', 'Result PK']);
    expect(extractTILGraphs(bytes)).toEqual([{
      name: 'EN55014-1 Radiated Emissions',
      kind: 'graph',
      series: ['Limit', 'Emission', 'Suspects', 'Result QP', 'Result PK'],
      // No title block in this fixture: the caption only appears with its GUID, so the record
      // holds no separate title string and the reader reports nothing rather than a guess.
      setup: {},
      // No Display Data list either: a window without one carries no membership of its own.
      display: [],
      members: [],
    }]);
  });

  test('a short caption keeps its class name and its kind', () => {
    // Captions shorter than three characters are treated as noise by the window scan.
    expect(extractTILGraphs(buildWindow('CTableObject', 'Pks', ['Peaks'])))
      .toEqual([{ name: 'Pks', kind: 'table', series: [], setup: {}, display: [], members: [] }]);
  });

  test('a series caption with a dB offset counts as its base series', () => {
    const bytes = buildWindow('CNDisplayObject', 'DO160D Radiated emissions [H] Notch1',
      ['Limit -2dB', 'Emission']);
    expect(extractTILGraphs(bytes)[0].series).toEqual(['Limit -2dB', 'Emission']);
  });

  test('a caption that is not a series is not collected', () => {
    const bytes = buildWindow('CNDisplayObject', 'A graph with axes', ['Limit', 'Frequency MHz', 'Emission']);
    expect(extractTILGraphs(bytes)[0].series).toEqual(['Limit', 'Emission']);
  });

  test('a class-named window with no series still yields the window, with an empty list', () => {
    const bytes = buildWindow('CNDisplayObject', 'Empty window', []);
    expect(extractTILGraphs(bytes)).toEqual([{
      name: 'Empty window', kind: 'graph', series: [], setup: {}, display: [], members: [],
    }]);
  });

  test('a back-referenced window (no class name) is recognised by its series', () => {
    // The second and later windows of a class carry no class name in front of the caption, so
    // the series list is the only thing that identifies them as windows at all.
    const first = buildWindow('CNDisplayObject', 'DO160D Radiated emissions [H]', ['Limit', 'Emission']);
    const second = buildWindow(null, 'DO160D Radiated emissions [V]', ['Limit', 'Emission']);
    // Real records are separated by the previous object's binary data; NUL padding stands in
    // for it, since a printable filler would join the two captions into one run.
    const bytes = new Uint8Array([...first, ...new Array(400).fill(0x00), ...second]);
    const windows = extractTILGraphs(bytes);
    expect(windows.map((w) => w.name)).toEqual(['DO160D Radiated emissions [H]', 'DO160D Radiated emissions [V]']);
    expect(windows[1].series).toEqual(['Limit', 'Emission']);
  });

  test('the title and the line under it are read from the record', () => {
    const bytes = buildWindow('CNDisplayObject', 'DO160D Radiated emissions [V] Notch1',
      ['Limit', 'Emission'], ['Vertical polarization', 'Frequency MHz', 'Amplitude (dBuV)']);
    const [w] = extractTILGraphs(bytes);
    expect(w.setup).toEqual({ title: 'DO160D Radiated emissions [V] Notch1', line1: 'Vertical polarization' });
  });

  test('a record with no title block reports no setup rather than a nearby string', () => {
    const bytes = buildWindow('CNDisplayObject', 'A graph with axes', ['Limit', 'Emission']);
    expect(extractTILGraphs(bytes)[0].setup).toEqual({});
  });
});

// ─── The Graph Setup block: fields that follow variable-length axis titles ───────
// The legend fields are written past the two axis titles, which are length-prefixed strings of
// the document's own choosing. A reader that pins them at fixed offsets reads the CISPR 14
// fixture's legend box in the middle of unrelated integers and throws the whole block away —
// that graph then gets drawn on axes taken from the data (10 MHz–1 GHz, Y to 50) where its own
// record says 30 MHz–1 GHz with Y to 70, which is what TILE's own render of the file shows.
describe('readTileSetupBlock finds the legend past the axis titles', () => {
  const AT = 64;

  /** A settings block as TILE writes one, with axis titles of the caller's choosing. */
  function buildBlock(titles: [string, string] | null, legend: number[]): { bytes: Uint8Array; at: number } {
    const bytes = new Uint8Array(512);
    const view = new DataView(bytes.buffer);
    view.setFloat64(AT - 8, 30, true); // X minimum, as TILE prints it (30 MHz)
    view.setFloat64(AT, 1000, true); // X maximum (1000 MHz)
    view.setFloat64(AT + 16, 100, true); // the anchor every block carries
    view.setFloat64(AT + 80, 200000000, true); // the sweep step it was drawn for
    view.setFloat64(AT + 188, 70, true); // Y maximum
    [60, 10, 18, 70].forEach((v, i) => view.setInt32(AT + 244 + i * 4, v, true));
    let end = AT + 260;
    if (titles) {
      for (const text of titles) {
        bytes[end] = text.length;
        for (let i = 0; i < text.length; i++) bytes[end + 1 + i] = text.charCodeAt(i);
        end += 1 + text.length;
      }
    } else {
      end = AT + 291; // a record with no readable titles: the DO160D/DO160G layout
    }
    view.setInt32(end + 24, 19, true); // Legend Background, Off White
    legend.forEach((v, i) => view.setInt32(end + 36 + i * 4, v, true));
    return { bytes, at: AT };
  }

  test('a longer Y title moves the legend with it', () => {
    const short = buildBlock(['Frequency MHz', 'Amplitude (dBuV)'], [60, 82, 18, 13]);
    const long = buildBlock(['Frequency MHz', 'Amplitude (dBuV/m)'], [60, 82, 18, 13]);
    for (const { bytes, at } of [short, long]) {
      const setup = readTileSetupBlock(bytes, at);
      expect(setup?.legendBox).toEqual({ height: 60, left: 82, top: 18, width: 13 });
      expect(setup?.legendBackgroundEnum).toBe(19);
      expect(setup?.xMinHz).toBe(30e6);
      expect(setup?.xMaxHz).toBe(1e9);
      expect(setup?.yMax).toBe(70);
      expect(setup?.xTitle).toBe('Frequency MHz');
    }
    // The two differ in where the legend sits, which is the whole point: the long-title block's
    // legend is not where the short-title block's is.
    expect(long.bytes.indexOf(60, AT + 300)).not.toBe(short.bytes.indexOf(60, AT + 300));
  });

  test('a record with no readable titles still reads at the pinned offsets', () => {
    const { bytes, at } = buildBlock(null, [60, 82, 18, 13]);
    const setup = readTileSetupBlock(bytes, at);
    expect(setup?.legendBox).toEqual({ height: 60, left: 82, top: 18, width: 13 });
    expect(setup?.legendBackgroundEnum).toBe(19);
  });

  test('a legend box that is not four percentages is refused, at either position', () => {
    const { bytes, at } = buildBlock(['Frequency MHz', 'Amplitude (dBuV/m)'], [3932160, 5373952, 1179648, 851968]);
    expect(readTileSetupBlock(bytes, at)).toBeNull();
    const pinned = buildBlock(null, [3932160, 5373952, 1179648, 851968]);
    expect(readTileSetupBlock(pinned.bytes, pinned.at)).toBeNull();
  });
});

describe('extractTILProfileDate — the date TILE prints for the test', () => {
  /** A buffer holding one object stamp: tag 0x8000000a, seconds, then four zero bytes. */
  function stamp(seconds: number, pad = 8): Uint8Array {
    const bytes = new Uint8Array(pad + 12 + 4);
    bytes.set([0x0a, 0x00, 0x00, 0x80], pad);
    new DataView(bytes.buffer).setUint32(pad + 4, seconds, true);
    return bytes;
  }

  test('reads the stamp as UTC and returns an ISO date-time', () => {
    // 2026-06-04T08:32:50Z is what the owner's DO160D profile stamps; TILE shows it as
    // 10:32:50 local in the document's table header.
    const iso = extractTILProfileDate(stamp(1780561970));
    expect(iso).toBe('2026-06-04T08:32:50.000Z');
  });

  test('the first stamp wins — it is the profile\'s session date, not a later edit', () => {
    const first = stamp(1780561970, 8);
    const second = stamp(1790683520, 64);
    const bytes = new Uint8Array(first.length + second.length + 16);
    bytes.set(first, 0);
    bytes.set(second, first.length + 16);
    expect(extractTILProfileDate(bytes)).toBe('2026-06-04T08:32:50.000Z');
  });

  test('byte noise that looks like a tag but not a date is skipped', () => {
    // Out of the sane range (1970), and a value with a non-zero high half: neither is a stamp.
    const old = stamp(0);
    const split = stamp(1780561970);
    split[16] = 1;
    const bytes = new Uint8Array(old.length + split.length);
    bytes.set(old, 0);
    bytes.set(split, old.length);
    expect(extractTILProfileDate(bytes)).toBeNull();
  });

  test('a document with no stamp reports null', () => {
    expect(extractTILProfileDate(new Uint8Array(256))).toBeNull();
  });

  test.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('the example fixtures carry the session stamp, and parseTILBinary reports it', () => {
    const fixture = fileURLToPath(new URL('../../data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL', import.meta.url));
    const bytes = new Uint8Array(readFileSync(fixture));
    expect(extractTILProfileDate(bytes)).toBe('2026-06-01T07:38:37.000Z');
    expect(parseTILBinary(bytes).profileDate).toBe('2026-06-01T07:38:37.000Z');
  });

  test('every distinct stamp is reported, oldest first, so a later session can be offered', () => {
    const profile = stamp(1780561970, 8);   // 2026-06-04T08:32:50Z
    const later = stamp(1790683520, 64);    // 2026-09-29T12:05:20Z
    const laterAgain = stamp(1790683520, 128);
    const bytes = new Uint8Array(300);
    bytes.set(profile, 0);
    bytes.set(later, profile.length + 16);
    bytes.set(laterAgain, 128);
    expect(extractTILDateStamps(bytes)).toEqual([
      '2026-06-04T08:32:50.000Z',
      '2026-09-29T12:05:20.000Z',
    ]);
    // The profile date keeps its own rule: the first stamp still wins.
    expect(extractTILProfileDate(bytes)).toBe('2026-06-04T08:32:50.000Z');
  });

  test.skipIf(!hasFixture('testfile.TIL'))('a fixture with later activity reports both days, in order', () => {
    const fixture = fileURLToPath(new URL('../../data/testfile.TIL', import.meta.url));
    const bytes = new Uint8Array(readFileSync(fixture));
    const stamps = extractTILDateStamps(bytes);
    // The file also carries old limit-table stamps (2022/2023/2025), so the array starts
    // with those — what matters is that every day is present, oldest first.
    expect(stamps).toContain('2026-06-01T07:38:37.000Z');
    expect(stamps).toContain('2026-06-05T12:23:23.000Z');
    expect(stamps).toEqual(stamps.slice().sort());
    expect(new Set(stamps).size).toBe(stamps.length);
  });
});

// The scanner helpers now find the markers through the typed array's native byte search
// instead of checking every byte in JS. Their results are compared here against a plain
// brute-force walk, on a synthetic buffer that holds the awkward cases: a marker right at
// the start, two markers a byte apart, a GUID with an invalid character, and a trailing
// partial marker that must not be reported.
describe('fast scans agree with a brute-force byte walk', () => {
  const guid = '3F2504E0-4F89-11D3-9A0C-0305E82C3301';
  const text = `a/{${guid}}/{${guid}}x/{${guid.replace('3', 'z')}} /{${guid.slice(0, 30)}} id="tile_document"`;
  const bytes = new TextEncoder().encode(text);

  const bruteGuid = (buf: Uint8Array): number[] => {
    const out: number[] = [];
    for (let i = 0; i < buf.length - 39; i++) {
      if (buf[i] !== 0x2f || buf[i + 1] !== 0x7b || buf[i + 38] !== 0x7d) continue;
      let ok = true;
      for (let j = i + 2; j < i + 38; j++) {
        const c = buf[j];
        if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45)) {
          ok = false;
          break;
        }
      }
      if (ok) out.push(i);
    }
    return out;
  };
  const bruteFind = (buf: Uint8Array, str: string, from: number): number[] => {
    const out: number[] = [];
    for (let i = from; i <= buf.length - str.length; i++) {
      let ok = true;
      for (let j = 0; j < str.length; j++) if (buf[i + j] !== str.charCodeAt(j)) { ok = false; break; }
      if (ok) { out.push(i); i += str.length - 1; }
    }
    return out;
  };

  test('findGuidMarkerPositions agrees, including invalid and partial markers', () => {
    expect(findGuidMarkerPositions(bytes)).toEqual(bruteGuid(bytes));
    // Two adjacent markers, then the third behind a printable prefix; the invalid GUID and
    // the truncated one at the end are left out.
    expect(findGuidMarkerPositions(bytes)).toEqual([1, 40, 80]);
  });

  test('findAllMarkerPositions agrees for a pattern at the very end of the buffer', () => {
    expect(findAllMarkerPositions(bytes, 'id="tile_document"', 0))
      .toEqual(bruteFind(bytes, 'id="tile_document"', 0));
    expect(findAllMarkerPositions(bytes, 'x', 0)).toEqual(bruteFind(bytes, 'x', 0));
    // A pattern the buffer does not hold, and a start past the end, both come back empty.
    expect(findAllMarkerPositions(bytes, 'not-there', 0)).toEqual([]);
    expect(findAllMarkerPositions(bytes, 'a', bytes.length + 10)).toEqual([]);
  });

  test.skipIf(!hasFixture('examples/01 - Sample A, Vertical, 30-1000 MHz.TIL'))('on a real fixture both helpers agree with the brute-force walk', () => {
    const fixture = fileURLToPath(new URL('../../data/examples/01 - Sample A, Vertical, 30-1000 MHz.TIL', import.meta.url));
    const buf = new Uint8Array(readFileSync(fixture));
    expect(findGuidMarkerPositions(buf)).toEqual(bruteGuid(buf));
    expect(findAllMarkerPositions(buf, 'CEUTObject', 0)).toEqual(bruteFind(buf, 'CEUTObject', 0));
  });
});
