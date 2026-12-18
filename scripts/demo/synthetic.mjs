// Synthetic EMC sweeps for the public demo: a made-up motor controller measured against
// CISPR 11 Class B. Everything comes from a fixed-seed generator, so every run of
// build-demo-assets.mjs writes byte-identical samples. No lab measurement is used.

/** Small, fast, seedable PRNG (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
const logSpace = (lo, hi, n) => Array.from({ length: n }, (_, i) => lo * (hi / lo) ** (i / (n - 1)));
/** A spectral line: a narrow peak on a log axis, `width` in decades. */
const line = (f, centre, height, width) => height * Math.exp(-0.5 * (Math.log10(f / centre) / width) ** 2);

/** One radiated sweep (MHz, dBµV/m). `fix` lowers the clock harmonics, as a ferrite would. */
function radiatedSweep({ seed, label, color, polarityOffset, fix }) {
  const r = rng(seed);
  const freqs = logSpace(30, 1000, 2400);
  const amps = freqs.map((f) => {
    // Receiver noise floor, rising slowly with frequency (antenna factor).
    let a = 14 + 7 * Math.log10(f / 30) + (r() - 0.5) * 2.4;
    // Broadband hump from the motor drive's switching edges.
    a += 8 * Math.exp(-0.5 * (Math.log10(f / 70) / 0.18) ** 2) * (1 - 0.55 * fix);
    // Harmonics of a 25 MHz clock; the 6th (150 MHz) is the one that fails in Rev A.
    for (let k = 2; k <= 36; k++) {
      const h = 25 * k;
      if (h < 30 || h > 1000) continue;
      const strength = (k === 6 ? 22 : 14 - 0.15 * k) * (1 - 0.32 * fix) + polarityOffset;
      a += line(f, h, strength, 0.0016);
    }
    return round(a, 2);
  });
  return { label, color, freqs: freqs.map((f) => round(f, 4)), amps };
}

/** One conducted sweep (MHz, dBµV): a decaying switcher spectrum with 65 kHz harmonics. */
function conductedSweep({ seed, label, color, detectorOffset }) {
  const r = rng(seed);
  const freqs = logSpace(0.15, 30, 2400);
  const amps = freqs.map((f) => {
    let a = 50 - 12 * Math.log10(f / 0.15) + (r() - 0.5) * 2 + detectorOffset;
    for (let k = 3; k <= 460; k++) {
      const h = 0.065 * k;
      if (h < 0.15 || h > 30) continue;
      if (Math.abs(Math.log10(f / h)) > 0.01) continue;
      a += line(f, h, 9 - 2.5 * Math.log10(k), 0.0025);
    }
    // A resonance in the input filter around 12 MHz.
    a += line(f, 12, 9, 0.05);
    return round(a, 2);
  });
  return { label, color, freqs: freqs.map((f) => round(f, 5)), amps };
}

export const RADIATED_LIMIT = {
  key: 'limit-cispr11-b-3m',
  label: 'CISPR 11 Class B (3 m)',
  color: '#dc2626',
  points: [[30, 40], [230, 40], [230, 47], [1000, 47]],
};

/** CISPR 11 Class B mains-port limits: the QP and Average staircases. */
export const CONDUCTED_LIMITS = {
  qp: {
    key: 'limit-cispr11-b-qp-ce',
    label: 'CISPR 11 Class B QP',
    color: '#dc2626',
    points: [[0.15, 66], [0.5, 56], [5, 56], [5, 60], [30, 60]],
  },
  avg: {
    key: 'limit-cispr11-b-avg-ce',
    label: 'CISPR 11 Class B AVG',
    color: '#ea580c',
    points: [[0.15, 56], [0.5, 46], [5, 46], [5, 50], [30, 50]],
  },
};

export function buildDemoSweeps() {
  const radRevA = {
    horizontal: radiatedSweep({ seed: 11, label: 'Rev A · H · QP', color: '#2563eb', polarityOffset: 0, fix: 0 }),
    vertical: radiatedSweep({ seed: 12, label: 'Rev A · V · QP', color: '#7c3aed', polarityOffset: -3, fix: 0 }),
  };
  const i150 = radRevA.horizontal.freqs.reduce((best, f, i, all) =>
    Math.abs(f - 150) < Math.abs(all[best] - 150) ? i : best, 0);
  radRevA.peak = { freq: radRevA.horizontal.freqs[i150], amp: radRevA.horizontal.amps[i150] };
  return {
    radRevA,
    radRevB: {
      horizontal: radiatedSweep({ seed: 21, label: 'Rev B · H · QP', color: '#059669', polarityOffset: 0, fix: 1 }),
      vertical: radiatedSweep({ seed: 22, label: 'Rev B · V · QP', color: '#0d9488', polarityOffset: -3, fix: 1 }),
    },
    standby: {
      horizontal: radiatedSweep({ seed: 31, label: 'Standby · H · QP', color: '#64748b', polarityOffset: -6, fix: 1 }),
    },
    ceLine: {
      qp: conductedSweep({ seed: 41, label: 'Line · QP', color: '#2563eb', detectorOffset: 0 }),
      avg: conductedSweep({ seed: 42, label: 'Line · AVG', color: '#0891b2', detectorOffset: -9 }),
    },
    ceNeutral: {
      qp: conductedSweep({ seed: 43, label: 'Neutral · QP', color: '#7c3aed', detectorOffset: -1.5 }),
      avg: conductedSweep({ seed: 44, label: 'Neutral · AVG', color: '#9333ea', detectorOffset: -10.5 }),
    },
  };
}

/** Two-column CSV the importer reads directly: frequency in MHz, amplitude in dB. */
export function toCsv(sweep) {
  const rows = sweep.freqs.map((f, i) => `${f},${sweep.amps[i]}`);
  return `Frequency (MHz),${sweep.label}\n${rows.join('\n')}\n`;
}

/**
 * A sweep in the record layout of an R&S EMC32 `.Result` file: after a header, repeating
 * 32-byte little-endian records of four float64 values — frequency (Hz), level, and two
 * fields TraceDeck does not read (left at 0). The header here is filler of an odd length,
 * so the importer has to find the record alignment the way it does for real files.
 */
export function toEmc32Result(sweep) {
  const HEADER = 77;
  const buf = Buffer.alloc(HEADER + sweep.freqs.length * 32);
  buf.write('TraceDeck synthetic sample in the EMC32 .Result record layout', 0, 'latin1');
  sweep.freqs.forEach((f, i) => {
    const o = HEADER + i * 32;
    buf.writeDoubleLE(f * 1e6, o);
    buf.writeDoubleLE(sweep.amps[i], o + 8);
  });
  return buf;
}
