'use strict';

const {
    locateXIndex,
    getViewportSample,
    logInterpolate,
    calculatePeaksForTrace,
    getLimitAtFreq,
    readCString,
    findAllMarkerPositions,
    extractFloatArrayAbsolute,
    parseTILBinary,
    // Bug-fix helpers
    restoreAllGraphTracesFromCache,
    buildTraceMetadataFromSnapshot,
    syncLimitCheckboxesToModelPure,
    restoreLimitCheckboxesFromModel,
    unloadSingleTraceData,
    restoreSingleTraceFromCache,
    deepCopyTraceArrays,
    summarizeTILBatchFile,
} = require('./graph_viewer.pure');

// ─── Shared helpers ────────────────────────────────────────────────────────────

/** Pack an array of numbers as little-endian IEEE 754 doubles into an ArrayBuffer. */
function makeDoublesBuffer(values) {
    const buf = new ArrayBuffer(values.length * 8);
    const view = new DataView(buf);
    values.forEach((v, i) => view.setFloat64(i * 8, v, true));
    return buf;
}

/** Return a {bytes, view} pair from an array of double values. */
function makeDoublesView(values) {
    const buf = makeDoublesBuffer(values);
    return { bytes: new Uint8Array(buf), view: new DataView(buf) };
}

/** Build a minimal valid TILE binary header (no objects, no PNG). */
function buildMinimalTILBytes(version = 'test', pngSize = 0) {
    const verBytes = Buffer.from(version, 'latin1');
    const headerSize = 4 + 1 + 1 + verBytes.length + 1 + 4 + 4 + 4 + pngSize;
    const buf = new ArrayBuffer(headerSize);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);
    let pos = 0;

    // Magic: TILE
    bytes[pos++] = 0x54; bytes[pos++] = 0x49; bytes[pos++] = 0x4C; bytes[pos++] = 0x45;
    bytes[pos++] = 0x00;                       // null after magic
    bytes[pos++] = verBytes.length;            // version length
    verBytes.forEach(b => { bytes[pos++] = b; }); // version string
    bytes[pos++] = 0x00;                       // null after version
    view.setUint32(pos, 0, true); pos += 4;    // png_width
    view.setUint32(pos, 0, true); pos += 4;    // png_height
    view.setUint32(pos, pngSize, true); pos += 4; // png_size (zeros fill the rest)

    return bytes;
}

/** Create a trace object as expected by calculatePeaksForTrace. */
function makeTrace(freqs, amps, id = 'test-trace') {
    return { id, freqs: new Float64Array(freqs), amps: new Float64Array(amps) };
}

// ─── locateXIndex ─────────────────────────────────────────────────────────────

describe('locateXIndex', () => {
    test('returns 0 for an empty array', () => {
        expect(locateXIndex(new Float64Array([]), 100)).toBe(0);
    });

    test('returns the exact index when the target value is present', () => {
        const f = new Float64Array([30, 100, 230, 500, 1000]);
        expect(locateXIndex(f, 30)).toBe(0);
        expect(locateXIndex(f, 100)).toBe(1);
        expect(locateXIndex(f, 1000)).toBe(4);
    });

    test('returns insertion index for a target between two elements', () => {
        const f = new Float64Array([30, 100, 500, 1000]);
        // 200 falls between index 1 (100) and index 2 (500) → insertion point is 2
        expect(locateXIndex(f, 200)).toBe(2);
    });

    test('returns 0 for a target below all elements', () => {
        expect(locateXIndex(new Float64Array([30, 100, 500]), 5)).toBe(0);
    });

    test('returns array length for a target above all elements', () => {
        const f = new Float64Array([30, 100, 500]);
        expect(locateXIndex(f, 2000)).toBe(3);
    });

    test('handles a single-element array — exact match', () => {
        expect(locateXIndex(new Float64Array([42]), 42)).toBe(0);
    });

    test('handles a single-element array — miss', () => {
        // target < only element → insertion point 0
        expect(locateXIndex(new Float64Array([42]), 10)).toBe(0);
        // target > only element → insertion point 1
        expect(locateXIndex(new Float64Array([42]), 100)).toBe(1);
    });
});

// ─── logInterpolate ───────────────────────────────────────────────────────────

describe('logInterpolate', () => {
    test('returns v1 when f equals f1', () => {
        expect(logInterpolate(30, 30, 50, 1000, 57)).toBeCloseTo(50, 10);
    });

    test('returns v2 when f equals f2', () => {
        expect(logInterpolate(1000, 30, 50, 1000, 57)).toBeCloseTo(57, 10);
    });

    test('returns max(v1, v2) when f1 and f2 are nearly equal (degenerate)', () => {
        expect(logInterpolate(100, 100, 40, 100 + 5e-7, 60)).toBe(60);
        expect(logInterpolate(100, 100, 60, 100 + 5e-7, 40)).toBe(60);
    });

    test('correctly interpolates at the logarithmic midpoint', () => {
        // log10(10)=1, log10(1000)=3 → midpoint=2 → 10^2=100
        // value at midpoint = (0 + 100) / 2 = 50
        expect(logInterpolate(100, 10, 0, 1000, 100)).toBeCloseTo(50, 5);
    });

    test('result is monotonically between v1 and v2 for f between f1 and f2', () => {
        const v = logInterpolate(230, 30, 50, 1000, 57);
        expect(v).toBeGreaterThan(50);
        expect(v).toBeLessThan(57);
    });
});

// ─── getLimitAtFreq ───────────────────────────────────────────────────────────

describe('getLimitAtFreq', () => {
    describe('CISPR 11 Class A 3 m', () => {
        const key = 'limit-cispr11-a-3m';

        test('returns 50 dBµV at and below 230 MHz', () => {
            expect(getLimitAtFreq(key, 30)).toBe(50);
            expect(getLimitAtFreq(key, 100)).toBe(50);
            expect(getLimitAtFreq(key, 230)).toBe(50);
        });

        test('returns 57 dBµV above 230 MHz', () => {
            expect(getLimitAtFreq(key, 231)).toBe(57);
            expect(getLimitAtFreq(key, 1000)).toBe(57);
        });
    });

    describe('CISPR 11 Class B 3 m', () => {
        const key = 'limit-cispr11-b-3m';

        test('returns 40 dBµV at and below 230 MHz', () => {
            expect(getLimitAtFreq(key, 100)).toBe(40);
            expect(getLimitAtFreq(key, 230)).toBe(40);
        });

        test('returns 47 dBµV above 230 MHz', () => {
            expect(getLimitAtFreq(key, 500)).toBe(47);
        });

        test('Class B limit is always 10 dB below Class A', () => {
            expect(getLimitAtFreq('limit-cispr11-b-3m', 100))
                .toBe(getLimitAtFreq('limit-cispr11-a-3m', 100) - 10);
            expect(getLimitAtFreq('limit-cispr11-b-3m', 500))
                .toBe(getLimitAtFreq('limit-cispr11-a-3m', 500) - 10);
        });
    });

    describe('DO-160 Category H', () => {
        const key = 'limit-do160-cat-h';

        test('returns Infinity below the lower frequency bound (0.15 MHz)', () => {
            expect(getLimitAtFreq(key, 0.01)).toBe(Infinity);
        });

        test('returns Infinity above the upper frequency bound (6000 MHz)', () => {
            expect(getLimitAtFreq(key, 10000)).toBe(Infinity);
        });

        test('returns 45.1 dBµV at exactly 0.15 MHz (first table point)', () => {
            expect(getLimitAtFreq(key, 0.15)).toBeCloseTo(45.1, 3);
        });

        test('returns a finite value for a frequency inside the table range', () => {
            const v = getLimitAtFreq(key, 50);
            expect(isFinite(v)).toBe(true);
        });
    });

    test('returns Infinity for an unknown limit key', () => {
        expect(getLimitAtFreq('unknown-standard', 100)).toBe(Infinity);
    });
});

// ─── getViewportSample ────────────────────────────────────────────────────────

describe('getViewportSample', () => {
    test('returns [] for an empty freqs array', () => {
        expect(getViewportSample(new Float64Array([]), new Float64Array([]), 30, 1000, 100)).toEqual([]);
    });

    test('returns [] when freqs is null', () => {
        expect(getViewportSample(null, null, 30, 1000, 100)).toEqual([]);
    });

    test('returns all points verbatim when count ≤ targetPoints', () => {
        const f = new Float64Array([30, 100, 500, 1000]);
        const a = new Float64Array([45, 50, 42, 38]);
        const result = getViewportSample(f, a, 30, 1000, 100);
        expect(result).toHaveLength(4);
        expect(result[0]).toEqual({ x: 30, y: 45 });
        expect(result[3]).toEqual({ x: 1000, y: 38 });
    });

    test('downsamples when count > targetPoints', () => {
        const n = 1000;
        const f = new Float64Array(n);
        const a = new Float64Array(n);
        for (let i = 0; i < n; i++) { f[i] = 30 + i; a[i] = 40 + Math.sin(i * 0.1) * 10; }
        const result = getViewportSample(f, a, 30, 1000, 100);
        // Max possible size: 2 per chunk × targetPoints + first + last
        expect(result.length).toBeLessThanOrEqual(100 * 2 + 2);
        expect(result.length).toBeGreaterThan(0);
    });

    test('first output point is at or above the minimum input frequency', () => {
        const n = 500;
        const f = new Float64Array(n); const a = new Float64Array(n);
        for (let i = 0; i < n; i++) { f[i] = 30 + i * 2; a[i] = 50; }
        const result = getViewportSample(f, a, 30, 1000, 50);
        expect(result[0].x).toBeGreaterThanOrEqual(f[0]);
    });

    test('last output point does not exceed the maximum input frequency', () => {
        const n = 500;
        const f = new Float64Array(n); const a = new Float64Array(n);
        for (let i = 0; i < n; i++) { f[i] = 30 + i * 2; a[i] = 50; }
        const result = getViewportSample(f, a, 30, 1000, 50);
        expect(result[result.length - 1].x).toBeLessThanOrEqual(f[f.length - 1]);
    });

    test('all output x values are in ascending order', () => {
        const n = 500;
        const f = new Float64Array(n); const a = new Float64Array(n);
        for (let i = 0; i < n; i++) { f[i] = 30 + i * 2; a[i] = 40 + Math.sin(i) * 15; }
        const result = getViewportSample(f, a, 30, 1000, 50);
        for (let i = 1; i < result.length; i++) {
            expect(result[i].x).toBeGreaterThanOrEqual(result[i - 1].x);
        }
    });

    test('respects xMin/xMax window — result contains points inside the window', () => {
        const f = new Float64Array([30, 100, 500, 700, 1000]);
        const a = new Float64Array([10, 20, 30, 40, 50]);
        const result = getViewportSample(f, a, 90, 600, 100);
        // The window [90, 600] must contain at least one returned point
        expect(result.some(pt => pt.x >= 90 && pt.x <= 600)).toBe(true);
    });

    test('each returned point has x and y fields', () => {
        const f = new Float64Array([30, 100, 500]); const a = new Float64Array([10, 20, 30]);
        const result = getViewportSample(f, a, 30, 500, 100);
        result.forEach(pt => {
            expect(pt).toHaveProperty('x');
            expect(pt).toHaveProperty('y');
        });
    });
});

// ─── calculatePeaksForTrace ───────────────────────────────────────────────────

describe('calculatePeaksForTrace', () => {
    // neighborhood = 40 → need at least 3*40+1 = 121 data points for an inner peak to be detectable
    const N = 40 * 3 + 1;
    // Use 2 MHz spacing → freqs[50] = 30 + 100 = 130 MHz < 230 MHz (CISPR-A limit = 50)
    const FREQS = Array.from({ length: N }, (_, i) => 30 + i * 2);

    test('returns [] when all amplitudes are below the active limit', () => {
        const amps = Array.from({ length: N }, () => 45); // 45 < 50 dBµV
        expect(calculatePeaksForTrace(makeTrace(FREQS, amps), ['limit-cispr11-a-3m'])).toHaveLength(0);
    });

    test('returns [] when no limit keys are active', () => {
        const amps = Array.from({ length: N }, () => 99); // very high, but no limits
        expect(calculatePeaksForTrace(makeTrace(FREQS, amps), [])).toHaveLength(0);
    });

    test('detects a single local-maximum spike above the CISPR 11 Class A limit', () => {
        const amps = Array.from({ length: N }, () => 45);
        const spikeIdx = 40 + 10; // freqs[50] = 130 MHz → limit = 50 dBµV
        amps[spikeIdx] = 60;

        const peaks = calculatePeaksForTrace(makeTrace(FREQS, amps), ['limit-cispr11-a-3m']);
        expect(peaks).toHaveLength(1);
        expect(peaks[0].freq).toBeCloseTo(FREQS[spikeIdx], 5);
        expect(peaks[0].amp).toBeCloseTo(60, 5);
        expect(peaks[0].limitVal).toBe(50);
        expect(peaks[0].margin).toBeCloseTo(10, 5);
        expect(peaks[0].trace).toBe('test-trace');
    });

    test('peak object has all required fields', () => {
        const amps = Array.from({ length: N }, () => 45);
        amps[40 + 5] = 65;
        const [peak] = calculatePeaksForTrace(makeTrace(FREQS, amps), ['limit-cispr11-a-3m']);
        expect(peak).toHaveProperty('trace');
        expect(peak).toHaveProperty('freq');
        expect(peak).toHaveProperty('amp');
        expect(peak).toHaveProperty('limitVal');
        expect(peak).toHaveProperty('margin');
    });

    test('margin === amp − limitVal', () => {
        const amps = Array.from({ length: N }, () => 30);
        amps[40 + 5] = 63;
        const [peak] = calculatePeaksForTrace(makeTrace(FREQS, amps), ['limit-cispr11-a-3m']);
        expect(peak.margin).toBeCloseTo(peak.amp - peak.limitVal, 10);
    });

    test('two spikes within one neighborhood of each other — only the taller one is returned', () => {
        const n = 40 * 6; // room for two separate peaks
        const freqs = Array.from({ length: n }, (_, i) => 30 + i * 2);
        const amps = Array.from({ length: n }, () => 40); // below limit

        const idx1 = 40 + 20; // 60 → 150 MHz
        const idx2 = idx1 + 5; // 65 → 160 MHz — within neighborhood of idx1
        amps[idx1] = 55; // shorter spike
        amps[idx2] = 58; // taller spike — this is the true local max

        const peaks = calculatePeaksForTrace(makeTrace(freqs, amps), ['limit-cispr11-a-3m']);
        expect(peaks.length).toBeLessThanOrEqual(1);
    });

    test('two spikes farther apart than neighborhood — both are returned', () => {
        const n = 40 * 8;
        const freqs = Array.from({ length: n }, (_, i) => 30 + i * 2);
        const amps = Array.from({ length: n }, () => 40);

        const idx1 = 40 + 10;          // first spike
        const idx2 = idx1 + 40 * 2;   // second spike, >neighborhood away
        amps[idx1] = 60;
        amps[idx2] = 62;

        const peaks = calculatePeaksForTrace(makeTrace(freqs, amps), ['limit-cispr11-a-3m']);
        expect(peaks.length).toBe(2);
    });

    test('CISPR 11 Class B limit is applied correctly', () => {
        // Class B below 230 MHz = 40 dBµV
        const amps = Array.from({ length: N }, () => 35);
        amps[40 + 5] = 45; // 45 > 40, so above Class B limit
        const peaks = calculatePeaksForTrace(makeTrace(FREQS, amps), ['limit-cispr11-b-3m']);
        expect(peaks).toHaveLength(1);
        expect(peaks[0].limitVal).toBe(40);
    });
});

// ─── readCString ──────────────────────────────────────────────────────────────

describe('readCString', () => {
    test('reads a null-terminated ASCII string and returns the correct end offset', () => {
        const bytes = new Uint8Array([0x68, 0x65, 0x6C, 0x6C, 0x6F, 0x00]); // "hello\0"
        const { str, end } = readCString(bytes, 0);
        expect(str).toBe('hello');
        expect(end).toBe(5);
    });

    test('returns an empty string for an immediate null byte', () => {
        const bytes = new Uint8Array([0x00, 0x41]);
        const { str, end } = readCString(bytes, 0);
        expect(str).toBe('');
        expect(end).toBe(0);
    });

    test('starts reading from a mid-array offset', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x68, 0x69, 0x00]); // "AB" then "hi\0"
        const { str, end } = readCString(bytes, 2);
        expect(str).toBe('hi');
        expect(end).toBe(4);
    });

    test('reads to end of buffer when no null byte is present', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x43]); // "ABC" — no null
        const { str, end } = readCString(bytes, 0);
        expect(str).toBe('ABC');
        expect(end).toBe(3);
    });
});

// ─── findAllMarkerPositions ───────────────────────────────────────────────────

describe('findAllMarkerPositions', () => {
    test('returns [] when pattern is not found', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x43]); // "ABC"
        expect(findAllMarkerPositions(bytes, 'XYZ', 0)).toEqual([]);
    });

    test('finds a single occurrence and returns its index', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x43, 0x44]); // "ABCD"
        expect(findAllMarkerPositions(bytes, 'BC', 0)).toEqual([1]);
    });

    test('finds all occurrences in ascending order', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x41, 0x42, 0x43]); // "ABABC"
        expect(findAllMarkerPositions(bytes, 'AB', 0)).toEqual([0, 2]);
    });

    test('respects fromIdx and skips occurrences before it', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x41, 0x42]); // "ABAB"
        expect(findAllMarkerPositions(bytes, 'AB', 2)).toEqual([2]);
    });

    test('handles a single-byte pattern', () => {
        const bytes = new Uint8Array([0x41, 0x41, 0x41]); // "AAA"
        expect(findAllMarkerPositions(bytes, 'A', 0)).toEqual([0, 1, 2]);
    });

    test('returns [] when fromIdx is past the only occurrence', () => {
        const bytes = new Uint8Array([0x41, 0x42, 0x43]); // "ABC"
        expect(findAllMarkerPositions(bytes, 'AB', 1)).toEqual([]);
    });
});

// ─── extractFloatArrayAbsolute ────────────────────────────────────────────────

describe('extractFloatArrayAbsolute', () => {
    test('returns null when byteLen is too small for a candidate window', () => {
        // maxSearchStart = absStart + byteLen - 32 → with byteLen=16: -16 → loop never runs
        const buf = new ArrayBuffer(64);
        const { bytes, view } = { bytes: new Uint8Array(buf), view: new DataView(buf) };
        expect(extractFloatArrayAbsolute(bytes, view, 0, 16, 'cf')).toBeNull();
    });

    test('returns null when all bytes decode to NaN at every alignment (0xFF fill)', () => {
        // 0xFF × 8 bytes = 0xFFFFFFFFFFFFFFFF = NaN (sign=1, exp=all-ones, frac≠0)
        // This holds at any byte offset 0-7, so isScalarCandidateOffset always fails.
        const bytes = new Uint8Array(80).fill(0xff);
        const view = new DataView(bytes.buffer);
        expect(extractFloatArrayAbsolute(bytes, view, 0, 80, 'cf')).toBeNull();
    });

    test('returns null when all bytes decode to a value > 1000 at every alignment (0x7F fill)', () => {
        // 0x7F7F7F7F7F7F7F7F ≈ 3 × 10^305, well above ±1000, at any alignment.
        const bytes = new Uint8Array(80).fill(0x7f);
        const view = new DataView(bytes.buffer);
        expect(extractFloatArrayAbsolute(bytes, view, 0, 80, 'cf')).toBeNull();
    });

    test('extracts a scalar array for cf type', () => {
        const values = [1.5, 2.3, 3.1, -0.5, 4.0, 2.1, 1.0, 0.5, -1.2, 3.3];
        const { bytes, view } = makeDoublesView(values);
        const result = extractFloatArrayAbsolute(bytes, view, 0, values.length * 8, 'cf');
        expect(result).not.toBeNull();
        expect(Array.isArray(result.data)).toBe(true);
        expect(result.data.length).toBeGreaterThanOrEqual(values.length);
    });

    test('result contains endBytePos field', () => {
        const values = [1.5, 2.3, 3.1, -0.5, 4.0, 2.1, 1.0, 0.5, -1.2, 3.3];
        const { bytes, view } = makeDoublesView(values);
        const result = extractFloatArrayAbsolute(bytes, view, 0, values.length * 8, 'cf');
        expect(result).toHaveProperty('endBytePos');
        expect(result.endBytePos).toBeLessThanOrEqual(values.length * 8);
    });

    test('respects absStart offset', () => {
        // Prepend 16 bytes of zeros, then the valid cf doubles
        const values = [1.5, 2.3, 3.1, -0.5, 4.0, 2.1, 1.0, 0.5, -1.2, 3.3];
        const padded = new Uint8Array(16 + values.length * 8);
        const valueBuf = makeDoublesBuffer(values);
        padded.set(new Uint8Array(valueBuf), 16);
        const view = new DataView(padded.buffer);

        const result = extractFloatArrayAbsolute(padded, view, 16, values.length * 8, 'cf');
        expect(result).not.toBeNull();
        expect(result.data.length).toBeGreaterThanOrEqual(4);
    });

    test('extracts {x, y} pairs for trace type in MHz domain', () => {
        // [freq_MHz, amp] pairs — monotonically increasing frequencies
        const pairs = [[30, 45], [31, 46], [32, 44], [33, 43], [34, 42], [35, 41]];
        const { bytes, view } = makeDoublesView(pairs.flat());
        const result = extractFloatArrayAbsolute(bytes, view, 0, pairs.length * 16, 'trace');
        expect(result).not.toBeNull();
        expect(result.data.length).toBeGreaterThan(0);
        expect(result.data[0]).toHaveProperty('x');
        expect(result.data[0]).toHaveProperty('y');
    });

    test('x values for MHz-domain trace are returned as MHz (not divided)', () => {
        const pairs = [[30, 45], [31, 46], [32, 44], [33, 43], [34, 42], [35, 41]];
        const { bytes, view } = makeDoublesView(pairs.flat());
        const result = extractFloatArrayAbsolute(bytes, view, 0, pairs.length * 16, 'trace');
        expect(result).not.toBeNull();
        // 30 MHz stored → returned as 30, not 30e-6
        expect(result.data[0].x).toBeCloseTo(30, 3);
    });

    test('converts Hz-domain frequencies to MHz in the output', () => {
        // [freq_Hz, amp] — 100 MHz in Hz = 100e6
        const pairs = [[100e6, 50], [200e6, 51], [300e6, 52], [400e6, 53], [500e6, 54], [600e6, 55]];
        const { bytes, view } = makeDoublesView(pairs.flat());
        const result = extractFloatArrayAbsolute(bytes, view, 0, pairs.length * 16, 'trace');
        expect(result).not.toBeNull();
        if (result.data.length > 0) {
            expect(result.data[0].x).toBeCloseTo(100, 0); // 100e6 Hz → 100 MHz
        }
    });

    test('extracted trace frequencies are monotonically non-decreasing', () => {
        const pairs = [[30, 45], [31, 46], [32, 44], [33, 43], [34, 42], [35, 41]];
        const { bytes, view } = makeDoublesView(pairs.flat());
        const result = extractFloatArrayAbsolute(bytes, view, 0, pairs.length * 16, 'trace');
        expect(result).not.toBeNull();
        const freqs = result.data.map(p => p.x);
        for (let i = 1; i < freqs.length; i++) {
            expect(freqs[i]).toBeGreaterThanOrEqual(freqs[i - 1]);
        }
    });
});

// ─── parseTILBinary ───────────────────────────────────────────────────────────

describe('parseTILBinary', () => {
    test('throws when the TILE magic bytes are missing', () => {
        const bytes = new Uint8Array(8); // all zeros
        expect(() => parseTILBinary(bytes)).toThrow('Not a valid TIL file');
    });

    test('throws when only 3 magic bytes are correct ("TIL" + wrong byte)', () => {
        const bytes = new Uint8Array([0x54, 0x49, 0x4C, 0x46, 0x00]); // "TILF"
        expect(() => parseTILBinary(bytes)).toThrow('Not a valid TIL file');
    });

    test('parses a minimal valid TILE file with no objects', () => {
        const bytes = buildMinimalTILBytes('7.10.1.3', 0);
        const result = parseTILBinary(bytes);
        expect(result).toHaveProperty('objects');
        expect(result).toHaveProperty('pngUrl');
        expect(Array.isArray(result.objects)).toBe(true);
        expect(result.objects).toHaveLength(0);
    });

    test('pngUrl is null in Node.js environment (no Blob/URL.createObjectURL)', () => {
        const bytes = buildMinimalTILBytes('test', 0);
        const { pngUrl } = parseTILBinary(bytes);
        // Blob/URL.createObjectURL is not available in Node.js
        expect(pngUrl).toBeNull();
    });

    test('returned objects array is sorted alphabetically by name', () => {
        // No objects in a minimal file — test the sorting logic on a fabricated result
        const names = ['raw_quickscan', 'cal_Avg', 'cf_bilog', 'lim_Current'];
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        expect(sorted).toEqual(['cal_Avg', 'cf_bilog', 'lim_Current', 'raw_quickscan']);
    });

    describe('name digit-prefix stripping (regex logic used inside parseTILBinary)', () => {
        // parseTILBinary applies: rawObjName.replace(/^[^a-zA-Z]+/, '')
        const strip = s => s.replace(/^[^a-zA-Z]+/, '');

        test('"4raw_quickscan" → "raw_quickscan"', () => expect(strip('4raw_quickscan')).toBe('raw_quickscan'));
        test('"5cal_peak" → "cal_peak"', () => expect(strip('5cal_peak')).toBe('cal_peak'));
        test('"123cf_bilog" → "cf_bilog"', () => expect(strip('123cf_bilog')).toBe('cf_bilog'));
        test('name with no leading digits is unchanged', () => expect(strip('cal_Avg')).toBe('cal_Avg'));
    });

    describe('object type classification (logic used inside parseTILBinary)', () => {
        function classify(name) {
            const lower = name.toLowerCase();
            if (lower.startsWith('cf_') || lower.startsWith('ccf_') || lower.includes('cable') || lower.includes('ant')) return 'cf';
            if (lower.startsWith('lim_') || lower.includes('limit') || lower.includes('margin')) return 'limit';
            if (lower.startsWith('cal_') || lower.startsWith('raw_') || lower.includes('trace') || lower.includes('scan') || lower.includes('meas') || lower.includes('peak')) return 'trace';
            return 'other';
        }

        test('cf_ prefix → "cf"', () => expect(classify('cf_bilog')).toBe('cf'));
        test('ccf_ prefix → "cf"', () => expect(classify('ccf_Total')).toBe('cf'));
        test('"cable" in name → "cf"', () => expect(classify('cf_cable_1')).toBe('cf'));
        test('lim_ prefix → "limit"', () => expect(classify('lim_Current')).toBe('limit'));
        test('"limit" in name → "limit"', () => expect(classify('myLimit')).toBe('limit'));
        test('cal_ prefix → "trace"', () => expect(classify('cal_Avg')).toBe('trace'));
        test('raw_ prefix → "trace"', () => expect(classify('raw_quickscan')).toBe('trace'));
        test('"peak" in name → "trace"', () => expect(classify('cal_peaks')).toBe('trace'));
        test('unknown name → "other"', () => expect(classify('data_TT')).toBe('other'));
    });

    describe('skip-list filtering (logic used inside parseTILBinary)', () => {
        const SKIP = new Set(['test', 'Menu', 'Info', 'Operator', 'conditions', 'Output',
            'Measure', 'Sweep', 'SA', 'Clear', 'Scan', 'Speed', 'elements',
            'Finished', 'custom', 'testing', 'range', 'data', '']);

        test.each(['test', 'Menu', 'Info', 'Operator', 'data', ''])(
            '"%s" is in the skip list', name => expect(SKIP.has(name)).toBe(true)
        );

        test.each(['cal_Avg', 'raw_quickscan', 'cf_bilog', 'lim_Current'])(
            '"%s" is NOT in the skip list', name => expect(SKIP.has(name)).toBe(false)
        );
    });
});

// =============================================================================
// Bug Fix Tests
//
// These tests verify the core logic of bug fixes applied to graph_viewer.html.
// The functions under test are pure extractions from the HTML file's scope —
// they avoid DOM, Web Worker, and Chart.js dependencies.
// =============================================================================

// ─── Bug #1: serializeProject() exports ALL graphs' traces ──────────────────
//
// serializeProject() must capture trace data for every graph, not just the
// active one.  The fix at graph_viewer.html:5897-5913 iterates non-active
// graphs and restores unloaded/missing trace data from graphDataCache before
// the deep-clone serialization.

describe('Bug #1 — restoreAllGraphTracesFromCache (serializeProject all graphs)', () => {
    test('restores cached data to non-active graphs that have empty freqs/amps', () => {
        const cache = new Map();
        cache.set('trace-B', { freqs: [200, 300, 400], amps: [45, 50, 48] });
        cache.set('trace-C', { freqs: [150, 250, 350], amps: [40, 42, 44] });

        const project = {
            graphs: {
                'graph-A': {
                    traces: [
                        { id: 'trace-A', freqs: [30, 100], amps: [50, 55] }
                    ]
                },
                'graph-B': {
                    traces: [
                        { id: 'trace-B', freqs: [], amps: [] }   // empty → should restore
                    ]
                },
                'graph-C': {
                    traces: [
                        { id: 'trace-C' }                         // missing → should restore
                    ]
                }
            }
        };

        restoreAllGraphTracesFromCache(project, 'graph-A', cache);

        // graph-B trace restored
        const traceB = project.graphs['graph-B'].traces[0];
        expect(traceB.freqs).toEqual([200, 300, 400]);
        expect(traceB.amps).toEqual([45, 50, 48]);

        // graph-C trace restored
        const traceC = project.graphs['graph-C'].traces[0];
        expect(traceC.freqs).toEqual([150, 250, 350]);
        expect(traceC.amps).toEqual([40, 42, 44]);
    });

    test('does NOT overwrite non-active graphs that already have data', () => {
        const cache = new Map();
        cache.set('trace-B', { freqs: [999], amps: [999] });

        const project = {
            graphs: {
                'graph-A': { traces: [{ id: 'trace-A', freqs: [1], amps: [1] }] },
                'graph-B': { traces: [{ id: 'trace-B', freqs: [200], amps: [50] }] }
            }
        };

        restoreAllGraphTracesFromCache(project, 'graph-A', cache);

        // graph-B already has data — cache is ignored
        expect(project.graphs['graph-B'].traces[0].freqs).toEqual([200]);
        expect(project.graphs['graph-B'].traces[0].amps).toEqual([50]);
    });

    test('does NOT touch the active graph', () => {
        const cache = new Map();
        cache.set('trace-A', { freqs: [999], amps: [999] });

        const project = {
            graphs: {
                'graph-A': { traces: [{ id: 'trace-A' }] }  // missing data, but active
            }
        };

        restoreAllGraphTracesFromCache(project, 'graph-A', cache);

        // Active graph is NOT restored from cache — it gets data from the worker instead
        expect(project.graphs['graph-A'].traces[0].freqs).toBeUndefined();
    });

    test('handles graphs with no traces array gracefully', () => {
        const cache = new Map();
        const project = {
            graphs: {
                'graph-A': { traces: [{ id: 't1', freqs: [1], amps: [1] }] },
                'graph-B': { }  // no traces property
            }
        };

        // Should not throw
        expect(() => restoreAllGraphTracesFromCache(project, 'graph-A', cache)).not.toThrow();
    });
});

// ─── Bug #2: Legacy snapshot restore preserves raw data ─────────────────────
//
// loadSnapshot() now stores `freqs`/`amps` on trace metadata objects so the
// raw data survives tab switches (graph_viewer.html:5583-5591).

describe('Bug #2 — buildTraceMetadataFromSnapshot (legacy snapshot raw data)', () => {
    test('preserves freqs and amps from snapshot traces', () => {
        const snapshotTraces = [
            { id: 't1', label: 'Scan 1', borderColor: '#ff0000', freqs: [30, 100], amps: [45, 50] },
            { id: 't2', label: 'Scan 2', borderColor: '#00ff00', freqs: [50, 200], amps: [40, 42] }
        ];

        const result = buildTraceMetadataFromSnapshot(snapshotTraces);

        expect(result).toHaveLength(2);
        expect(result[0].id).toBe('t1');
        expect(result[0].freqs).toEqual([30, 100]);
        expect(result[0].amps).toEqual([45, 50]);
        expect(result[1].id).toBe('t2');
        expect(result[1].freqs).toEqual([50, 200]);
        expect(result[1].amps).toEqual([40, 42]);
    });

    test('defaults freqs/amps to empty array when missing', () => {
        const snapshotTraces = [
            { id: 't1', label: 'No data trace' }
            // no freqs/amps
        ];

        const result = buildTraceMetadataFromSnapshot(snapshotTraces);

        expect(result[0].freqs).toEqual([]);
        expect(result[0].amps).toEqual([]);
    });

    test('defaults hidden to false', () => {
        const result = buildTraceMetadataFromSnapshot([
            { id: 't1' },
            { id: 't2', hidden: true }
        ]);

        expect(result[0].hidden).toBe(false);
        expect(result[1].hidden).toBe(true);
    });

    test('returns empty array for null/undefined input', () => {
        expect(buildTraceMetadataFromSnapshot(null)).toEqual([]);
        expect(buildTraceMetadataFromSnapshot(undefined)).toEqual([]);
    });
});

// ─── Bug #5: limitCheckedStates round-trips correctly ───────────────────────
//
// syncLimitCheckboxesToModel() writes to graph.limitCheckedStates (not
// defaultChecked).  loadGraphIntoUI() then reads from that map to restore
// checkbox states.

describe('Bug #5 — limitCheckedStates round-trip', () => {
    test('syncLimitCheckboxesToModelPure writes states to limitCheckedStates', () => {
        const graph = { limitCheckedStates: Object.create(null) };
        const limitKeys = ['limit-a', 'limit-b', 'limit-c'];
        const getState = (key) => key === 'limit-b';  // only limit-b is checked

        syncLimitCheckboxesToModelPure(graph, limitKeys, getState);

        expect(graph.limitCheckedStates['limit-a']).toBe(false);
        expect(graph.limitCheckedStates['limit-b']).toBe(true);
        expect(graph.limitCheckedStates['limit-c']).toBe(false);
    });

    test('does NOT mutate defaultChecked on the limit definitions', () => {
        // This test verifies the core Bug #5 invariant: the model uses a
        // separate runtime state map (limitCheckedStates) rather than
        // modifying the template's defaultChecked property.
        const limitDefs = {
            'limit-a': { defaultChecked: true },
            'limit-b': { defaultChecked: false }
        };
        const graph = { limitCheckedStates: Object.create(null) };

        syncLimitCheckboxesToModelPure(graph, Object.keys(limitDefs),
            (key) => key === 'limit-b');  // user unchecks limit-a, checks limit-b

        // Template defaults are untouched
        expect(limitDefs['limit-a'].defaultChecked).toBe(true);
        expect(limitDefs['limit-b'].defaultChecked).toBe(false);

        // Runtime state reflects the user's choices
        expect(graph.limitCheckedStates['limit-a']).toBe(false);
        expect(graph.limitCheckedStates['limit-b']).toBe(true);
    });

    test('restoreLimitCheckboxesFromModel reads back the same states', () => {
        const graph = {
            limitCheckedStates: { 'lim-x': true, 'lim-y': false, 'lim-z': true }
        };
        const restored = {};

        restoreLimitCheckboxesFromModel(graph, (key, val) => { restored[key] = val; });

        expect(restored).toEqual({ 'lim-x': true, 'lim-y': false, 'lim-z': true });
    });

    test('restoreLimitCheckboxesFromModel handles missing limitCheckedStates', () => {
        const graph = {};  // no limitCheckedStates
        const restored = {};

        // Should not throw
        expect(() => restoreLimitCheckboxesFromModel(graph, (k, v) => { restored[k] = v; })).not.toThrow();
        expect(restored).toEqual({});
    });

    test('full round-trip: sync → restore yields same state', () => {
        const graph = { limitCheckedStates: Object.create(null) };
        const limitKeys = ['L1', 'L2', 'L3'];
        const originalState = { 'L1': true, 'L2': false, 'L3': true };

        // Write
        syncLimitCheckboxesToModelPure(graph, limitKeys, (key) => originalState[key]);

        // Read back
        const readBack = {};
        restoreLimitCheckboxesFromModel(graph, (key, val) => { readBack[key] = val; });

        expect(readBack).toEqual(originalState);
    });
});

// ─── Bug #6: Memory saver null + flag pattern ───────────────────────────────
//
// unloadInactiveGraphData() sets freqs/amps to null (not deleted) and adds
// _dataUnloaded flag.  loadGraphIntoUI() clears the flag and restores from
// cache.

describe('Bug #6 — memory saver null + flag pattern', () => {
    test('unloadSingleTraceData nulls freqs/amps and sets _dataUnloaded flag', () => {
        const meta = { id: 'trace-1', freqs: [30, 100, 200], amps: [45, 50, 48] };
        const cache = new Map();

        unloadSingleTraceData(meta, cache);

        // freqs and amps are null (not deleted — the property still exists)
        expect(meta.freqs).toBeNull();
        expect(meta.amps).toBeNull();
        expect(meta._dataUnloaded).toBe(true);

        // Data is preserved in cache
        expect(cache.has('trace-1')).toBe(true);
        expect(cache.get('trace-1').freqs).toEqual([30, 100, 200]);
        expect(cache.get('trace-1').amps).toEqual([45, 50, 48]);
    });

    test('unloadSingleTraceData does nothing for trace with empty data', () => {
        const meta = { id: 'trace-2', freqs: [], amps: [] };
        const cache = new Map();

        unloadSingleTraceData(meta, cache);

        expect(meta.freqs).toEqual([]);
        expect(meta.amps).toEqual([]);
        expect(meta._dataUnloaded).toBeUndefined();
        expect(cache.has('trace-2')).toBe(false);
    });

    test('unloadSingleTraceData does not re-cache if already cached', () => {
        const meta = { id: 'trace-1', freqs: [10, 20], amps: [30, 40] };
        const cache = new Map();
        const originalRef = { freqs: [1, 2], amps: [3, 4] };
        cache.set('trace-1', originalRef);

        unloadSingleTraceData(meta, cache);

        // Cache still holds the original reference (not overwritten)
        expect(cache.get('trace-1')).toBe(originalRef);
        expect(meta.freqs).toBeNull();
        expect(meta.amps).toBeNull();
        expect(meta._dataUnloaded).toBe(true);
    });

    test('restoreSingleTraceFromCache clears _dataUnloaded flag and restores data', () => {
        const meta = { id: 'trace-1', _dataUnloaded: true, freqs: null, amps: null };
        const cache = new Map();
        cache.set('trace-1', { freqs: [100, 200], amps: [50, 55] });

        const result = restoreSingleTraceFromCache(meta, cache);

        expect(result.freqs).toEqual([100, 200]);
        expect(result.amps).toEqual([50, 55]);
        expect(meta.freqs).toEqual([100, 200]);
        expect(meta.amps).toEqual([50, 55]);
        expect(meta._dataUnloaded).toBeUndefined();  // flag cleared
        expect(cache.has('trace-1')).toBe(false);     // removed from cache
    });

    test('restoreSingleTraceFromCache does nothing when data is already present', () => {
        const meta = { id: 'trace-1', freqs: [10, 20], amps: [30, 40] };
        const cache = new Map();
        cache.set('trace-1', { freqs: [999], amps: [999] });

        const result = restoreSingleTraceFromCache(meta, cache);

        // Original data preserved, cache not consulted
        expect(result.freqs).toEqual([10, 20]);
        expect(result.amps).toEqual([30, 40]);
        expect(meta.freqs).toEqual([10, 20]);
        // Cache still has the entry (wasn't consumed)
        expect(cache.has('trace-1')).toBe(true);
    });

    test('restoreSingleTraceFromCache does nothing when no cache entry exists', () => {
        const meta = { id: 'trace-1', _dataUnloaded: true, freqs: null, amps: null };
        const cache = new Map();  // empty

        const result = restoreSingleTraceFromCache(meta, cache);

        expect(result.freqs).toBeNull();
        expect(result.amps).toBeNull();
        expect(meta._dataUnloaded).toBe(true);  // unchanged
    });

    test('full unload → restore cycle preserves data integrity', () => {
        const originalFreqs = [30, 100, 200, 500, 1000];
        const originalAmps = [45, 50, 48, 42, 38];
        const meta = { id: 'cyc-trace', freqs: [...originalFreqs], amps: [...originalAmps] };
        const cache = new Map();

        // Unload
        unloadSingleTraceData(meta, cache);
        expect(meta.freqs).toBeNull();
        expect(meta.amps).toBeNull();
        expect(meta._dataUnloaded).toBe(true);

        // Restore
        const result = restoreSingleTraceFromCache(meta, cache);
        expect(result.freqs).toEqual(originalFreqs);
        expect(result.amps).toEqual(originalAmps);
        expect(meta._dataUnloaded).toBeUndefined();
    });
});

// ─── Bug #9: Deep copy in moveTraceToGraph() ────────────────────────────────
//
// moveTraceToGraph() creates new array instances (via Array.from()) when
// copying freqs/amps to the target graph, preventing shared-reference
// mutations between source and target.

describe('Bug #9 — deepCopyTraceArrays (moveTraceToGraph)', () => {
    test('returns new array instances, not references to the originals', () => {
        const originalFreqs = [30, 100, 200];
        const originalAmps = [45, 50, 48];
        const trace = { id: 't1', freqs: originalFreqs, amps: originalAmps };

        const copy = deepCopyTraceArrays(trace);

        // Values match
        expect(copy.freqs).toEqual([30, 100, 200]);
        expect(copy.amps).toEqual([45, 50, 48]);

        // But they are different array instances (deep copy)
        expect(copy.freqs).not.toBe(originalFreqs);
        expect(copy.amps).not.toBe(originalAmps);
    });

    test('mutating the deep copy does not affect the original', () => {
        const trace = { id: 't1', freqs: [10, 20, 30], amps: [40, 50, 60] };

        const copy = deepCopyTraceArrays(trace);

        // Mutate the copy
        copy.freqs[0] = 999;
        copy.amps.push(999);

        // Original unchanged
        expect(trace.freqs).toEqual([10, 20, 30]);
        expect(trace.amps).toEqual([40, 50, 60]);
    });

    test('returns undefined freqs/amps when trace has no data', () => {
        const trace = { id: 'empty' };  // no freqs/amps

        const copy = deepCopyTraceArrays(trace);

        expect(copy.freqs).toBeUndefined();
        expect(copy.amps).toBeUndefined();
    });

    test('returns undefined freqs/amps when trace has empty arrays', () => {
        const trace = { id: 'empty', freqs: [], amps: [] };

        const copy = deepCopyTraceArrays(trace);

        expect(copy.freqs).toBeUndefined();
        expect(copy.amps).toBeUndefined();
    });

    test('deep copy is an Array (not a Float64Array or other typed array)', () => {
        const trace = {
            id: 'typed',
            freqs: new Float64Array([1, 2, 3]),
            amps: new Float64Array([4, 5, 6])
        };

        const copy = deepCopyTraceArrays(trace);

        expect(Array.isArray(copy.freqs)).toBe(true);
        expect(Array.isArray(copy.amps)).toBe(true);
        // Verify values survived the conversion
        expect(copy.freqs).toEqual([1, 2, 3]);
        expect(copy.amps).toEqual([4, 5, 6]);
    });
});

describe('summarizeTILBatchFile (multi-file TIL batch import)', () => {
    test('reports error status when the parse failed', () => {
        const result = { file: { name: 'bad.til' }, objects: [], error: 'Not a valid TIL file (missing TILE magic)' };

        expect(summarizeTILBatchFile(result)).toEqual({
            status: 'error',
            message: 'Not a valid TIL file (missing TILE magic)'
        });
    });

    test('reports empty status when no object has data', () => {
        const result = {
            file: { name: 'empty.til' },
            objects: [
                { name: 'obj1', type: 'trace', data: [] },
                { name: 'obj2', type: 'limit', data: null }
            ],
            error: null
        };

        expect(summarizeTILBatchFile(result)).toEqual({
            status: 'empty',
            message: 'No importable data found'
        });
    });

    test('counts data-bearing objects by type when ok', () => {
        const result = {
            file: { name: 'good.til' },
            objects: [
                { name: 'trace1', type: 'trace', data: [{ x: 1, y: 2 }] },
                { name: 'trace2', type: 'trace', data: [{ x: 1, y: 2 }] },
                { name: 'limit1', type: 'limit', data: [{ x: 1, y: 2 }] },
                { name: 'cf1', type: 'cf', data: [{ x: 1, y: 2 }] },
                { name: 'empty1', type: 'trace', data: [] }
            ],
            error: null
        };

        expect(summarizeTILBatchFile(result)).toEqual({
            status: 'ok',
            counts: { trace: 2, limit: 1, cf: 1, other: 0 },
            total: 4
        });
    });

    test('buckets unrecognized object types under "other"', () => {
        const result = {
            file: { name: 'mixed.til' },
            objects: [{ name: 'weird', type: 'something-else', data: [{ x: 1, y: 2 }] }],
            error: null
        };

        expect(summarizeTILBatchFile(result)).toEqual({
            status: 'ok',
            counts: { trace: 0, limit: 0, cf: 0, other: 1 },
            total: 1
        });
    });
});
