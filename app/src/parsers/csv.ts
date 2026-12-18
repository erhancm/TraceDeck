// Parser for imported trace CSV rows (frequency, amplitude columns as parsed
// by Papa Parse). Pure — no Papa.parse call, no state/DOM.

import type { ParsedSamples } from '../types/chart';

/**
 * Convert parsed CSV rows (`[freqCell, ampCell, ...]`) into frequency (MHz) /
 * amplitude (dBµV) samples. Rows with a non-numeric frequency or amplitude
 * are dropped. Frequencies above 1e5 are assumed to already be in Hz and are
 * auto-scaled down to MHz; anything at or below that is assumed to already be
 * MHz — CSV exports vary in which unit they use and rarely label it.
 */
export function parseCsvRows(rows: ReadonlyArray<ReadonlyArray<string | number>>): ParsedSamples {
  const totalRows = rows.length;
  const freqsArray = new Float64Array(totalRows);
  const ampsArray = new Float64Array(totalRows);

  let validCount = 0;
  for (let i = 0; i < totalRows; i++) {
    const hz = parseFloat(String(rows[i][0]));
    const amp = parseFloat(String(rows[i][1]));
    if (!isNaN(hz) && !isNaN(amp)) {
      freqsArray[validCount] = hz > 1e5 ? hz / 1e6 : hz;
      ampsArray[validCount] = amp;
      validCount++;
    }
  }

  return {
    freqs: validCount === totalRows ? freqsArray : freqsArray.slice(0, validCount),
    amps: validCount === totalRows ? ampsArray : ampsArray.slice(0, validCount),
  };
}
