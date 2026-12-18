import { describe, test, expect } from 'vitest';
import { parseBinaryResultBuffer } from '../src/parsers/binary-result';
import { parseCsvRows } from '../src/parsers/csv';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function makeRecordBuffer(pairs: Array<[number, number]>, leadingOffset = 0): ArrayBuffer {
  const buffer = new ArrayBuffer(leadingOffset + pairs.length * 32);
  const view = new DataView(buffer);
  pairs.forEach(([freqHz, amp], i) => {
    const offset = leadingOffset + i * 32;
    view.setFloat64(offset, freqHz, true);
    view.setFloat64(offset + 8, amp, true);
  });
  return buffer;
}

describe('parseBinaryResultBuffer', () => {
  test('reads the synthetic EMC32 sample the README import demo uses', () => {
    const bytes = readFileSync(fileURLToPath(new URL('../../samples/emc32-qp-after-x2-cap.Result', import.meta.url)));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const { freqs, amps } = parseBinaryResultBuffer(buffer);
    expect(freqs.length).toBeGreaterThan(1000);
    expect(freqs[0]).toBeCloseTo(0.15, 2);
    expect(freqs[freqs.length - 1]).toBeCloseTo(30, 0);
    expect(Array.from(amps).every((a) => a > 0 && a < 120)).toBe(true);
  });

  test('reads the final record of a buffer that ends exactly on a record boundary', () => {
    const buffer = makeRecordBuffer([
      [30e6, 40],
      [100e6, 45],
      [1000e6, 50],
    ]);
    const { freqs, amps } = parseBinaryResultBuffer(buffer);
    expect(Array.from(freqs)).toEqual([30, 100, 1000]);
    expect(Array.from(amps)).toEqual([40, 45, 50]);
  });

  test('parses valid 32-byte records at offset 0, converting Hz to MHz', () => {
    const buffer = makeRecordBuffer([
      [30e6, 40],
      [100e6, 45],
      [1000e6, 50],
    ]);
    const { freqs, amps } = parseBinaryResultBuffer(buffer);
    expect(Array.from(freqs)).toEqual([30, 100, 1000]);
    expect(Array.from(amps)).toEqual([40, 45, 50]);
  });

  test('finds the correct alignment when records start at a non-zero byte offset', () => {
    const buffer = makeRecordBuffer(
      [
        [30e6, 40],
        [100e6, 45],
        [1000e6, 50],
        [2000e6, 55],
      ],
      5,
    );
    const { freqs, amps } = parseBinaryResultBuffer(buffer);
    expect(Array.from(freqs)).toEqual([30, 100, 1000, 2000]);
    expect(Array.from(amps)).toEqual([40, 45, 50, 55]);
  });

  test('drops records outside the valid frequency/amplitude range', () => {
    const buffer = makeRecordBuffer([
      [30e6, 40], // valid
      [100, 40], // freq too low (< 9000 Hz)
      [200e9, 40], // freq too high (> 110e9 Hz)
      [100e6, 500], // amp too high (>= 400), not near the 1e300 sentinel either
    ]);
    const { freqs } = parseBinaryResultBuffer(buffer);
    expect(freqs.length).toBe(1);
    expect(freqs[0]).toBe(30);
  });

  test('trims a leading-gap artifact sample from the front', () => {
    // First gap (30 -> 130 = 100 MHz) is >50x and >0.5MHz wider than the next
    // gap (130 -> 131 = 1 MHz), so the leading 30 MHz point should be trimmed.
    const buffer = makeRecordBuffer([
      [30e6, 40],
      [130e6, 41],
      [131e6, 42],
      [132e6, 43],
    ]);
    const { freqs } = parseBinaryResultBuffer(buffer);
    expect(Array.from(freqs)).toEqual([130, 131, 132]);
  });

  test('an empty/too-small buffer yields empty samples', () => {
    const { freqs, amps } = parseBinaryResultBuffer(new ArrayBuffer(10));
    expect(freqs.length).toBe(0);
    expect(amps.length).toBe(0);
  });
});

describe('parseCsvRows', () => {
  test('parses numeric rows into freqs/amps', () => {
    const { freqs, amps } = parseCsvRows([
      ['30', '40'],
      ['100', '45'],
    ]);
    expect(Array.from(freqs)).toEqual([30, 100]);
    expect(Array.from(amps)).toEqual([40, 45]);
  });

  test('auto-scales frequencies above 1e5 from Hz to MHz', () => {
    const { freqs } = parseCsvRows([['150000000', '40']]);
    expect(Array.from(freqs)).toEqual([150]);
  });

  test('leaves frequencies at or below 1e5 as-is (already MHz)', () => {
    const { freqs } = parseCsvRows([['30', '40']]);
    expect(Array.from(freqs)).toEqual([30]);
  });

  test('drops rows with a non-numeric frequency or amplitude', () => {
    const { freqs, amps } = parseCsvRows([
      ['30', '40'],
      ['not-a-number', '45'],
      ['100', 'nope'],
      ['200', '50'],
    ]);
    expect(Array.from(freqs)).toEqual([30, 200]);
    expect(Array.from(amps)).toEqual([40, 50]);
  });

  test('empty input yields empty samples', () => {
    const { freqs, amps } = parseCsvRows([]);
    expect(freqs.length).toBe(0);
    expect(amps.length).toBe(0);
  });
});
