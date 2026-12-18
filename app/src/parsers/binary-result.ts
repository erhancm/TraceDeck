// Parser for imported "result" files: raw binary spectrum-analyzer dumps of
// 32-byte records (float64 frequency-in-Hz + float64 amplitude, little-endian),
// with an unknown byte-offset alignment. Pure — takes an ArrayBuffer, returns
// parallel typed arrays. No FileReader, no DOM.

import type { ParsedSamples } from '../types/chart';

const RECORD_SIZE = 32;
const MIN_FREQ_HZ = 9000;
const MAX_FREQ_HZ = 110e9;
const MAX_AMP_DBUV = 400;

/**
 * The record layout's byte offset within the file isn't known up front, so
 * scan all 32 possible starting offsets and pick whichever yields the most
 * records that look like valid (freq, amp) pairs — the correct alignment
 * reliably wins by a wide margin over misaligned reads, which mostly produce
 * garbage that fails the range checks.
 */
function findBestAlignment(view: DataView): number {
  let bestOffset = 0;
  let maxValidCount = 0;
  for (let m = 0; m < RECORD_SIZE; m++) {
    let validCount = 0;
    for (let offset = m; offset + RECORD_SIZE <= view.byteLength; offset += RECORD_SIZE) {
      try {
        const f = view.getFloat64(offset, true);
        const a = view.getFloat64(offset + 8, true);
        if (f >= MIN_FREQ_HZ && f <= MAX_FREQ_HZ && (a < MAX_AMP_DBUV || Math.abs(a - 1e300) < 1e295)) {
          validCount++;
        }
      } catch {
        break;
      }
    }
    if (validCount > maxValidCount) {
      maxValidCount = validCount;
      bestOffset = m;
    }
  }
  return bestOffset;
}

/**
 * Parse a raw binary result-file buffer into frequency (MHz) / amplitude
 * (dBµV) samples. After extraction, trims a leading-gap artifact some files
 * have at their start: if the very first gap between samples is >50x and
 * >0.5 MHz wider than the next gap, that first point is treated as a
 * misaligned lead-in sample rather than real data.
 */
export function parseBinaryResultBuffer(buffer: ArrayBuffer): ParsedSamples {
  const view = new DataView(buffer);
  const bestOffset = findBestAlignment(view);

  const rawCap = Math.floor((buffer.byteLength - bestOffset) / RECORD_SIZE);
  const fArr = new Float64Array(rawCap);
  const aArr = new Float64Array(rawCap);
  let validIdx = 0;

  for (let offset = bestOffset; offset + RECORD_SIZE <= buffer.byteLength; offset += RECORD_SIZE) {
    try {
      const rawFreqHz = view.getFloat64(offset, true);
      const rawAmp = view.getFloat64(offset + 8, true);
      if (rawFreqHz >= MIN_FREQ_HZ && rawFreqHz <= MAX_FREQ_HZ && rawAmp < MAX_AMP_DBUV) {
        fArr[validIdx] = rawFreqHz / 1e6;
        aArr[validIdx] = rawAmp;
        validIdx++;
      }
    } catch {
      break;
    }
  }

  let startShift = 0;
  while (validIdx - startShift > 2) {
    const gap0 = fArr[startShift + 1] - fArr[startShift];
    const gap1 = fArr[startShift + 2] - fArr[startShift + 1];
    if (gap0 > 50 * gap1 && gap0 > 0.5) startShift++;
    else break;
  }

  return {
    freqs: fArr.slice(startShift, validIdx),
    amps: aArr.slice(startShift, validIdx),
  };
}
