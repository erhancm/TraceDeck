// TIL (Tile) binary-file parser. Pure w.r.t. app state; the only browser dependency
// is the optional embedded-PNG Blob/URL, which is feature-detected so the parser
// runs unchanged under Node (tests) and the browser.
//
// Object-detection + float-extraction logic is ported verbatim from the tested
// baseline (tests/js/graph_viewer.pure.js). The report-metadata helpers mirror the
// runtime path in graph_viewer.html.
//
// NOTE (drift to reconcile when wiring into the running app): the live monolith's
// parser additionally strips a leading "Class<Name><digit>" prefix from object
// names and applies extra skip heuristics. Those refinements should be folded in
// here — with a test capturing each — during the strangler step that replaces the
// inline parser. Kept out for now so this module matches the green baseline.

import { resolveConductedLimit } from './conducted-limits';
import { detectTILEmissionCategory } from './emission-category';
import type {
  TILObject,
  TILObjectType,
  TILObjectOrigin,
  TILParseResult,
  TILMetaCandidate,
  TILBoxPercent,
  TILDisplayItem,
  TILHandleName,
} from '../types/til';

/** Read a null-terminated ASCII string starting at `start`. */
export function readCString(bytes: Uint8Array, start: number): { str: string; end: number } {
  let end = start;
  while (end < bytes.length && bytes[end] !== 0) end++;
  const decoder = new TextDecoder();
  return { str: decoder.decode(bytes.slice(start, end)), end };
}

/** All positions of ASCII `str` in `bytes` at or after `fromIdx`, ascending. */
export function findAllMarkerPositions(bytes: Uint8Array, str: string, fromIdx: number): number[] {
  const result: number[] = [];
  const len = str.length;
  if (len === 0) return result;
  // The first byte is searched for with the typed array's own indexOf (memchr in the engine),
  // so a 20 MB file costs a handful of native scans instead of one JS compare per byte. The rest
  // of the pattern is only checked at the positions where that first byte occurs.
  const first = str.charCodeAt(0);
  const codes: number[] = [];
  for (let j = 1; j < len; j++) codes.push(str.charCodeAt(j));
  let pos = Math.max(0, fromIdx);
  const last = bytes.length - len;
  while (pos <= last) {
    const found = bytes.indexOf(first, pos);
    if (found === -1 || found > last) break;
    let match = true;
    for (let j = 1; j < len; j++) {
      if (bytes[found + j] !== codes[j - 1]) {
        match = false;
        break;
      }
    }
    if (match) {
      result.push(found);
      pos = found + len;
    } else {
      pos = found + 1;
    }
  }
  return result;
}

/**
 * Every `/{GUID}` marker start in the file, in file order.
 *
 * A Tile document identifies its objects and windows with a 39-byte `/`+`{GUID}` suffix. The
 * parser needs those positions in four places (objects, graph windows, window titles and the
 * window caption scan), and each of them used to walk all 20 MB byte by byte checking the same
 * three bytes. This finds them once with the engine's own byte scan; validation is unchanged.
 */
export function findGuidMarkerPositions(bytes: Uint8Array): number[] {
  const out: number[] = [];
  const last = bytes.length - 39;
  let i = 0;
  while (i <= last) {
    i = bytes.indexOf(0x2f, i); // '/'
    if (i === -1 || i > last) break;
    if (bytes[i + 1] === 0x7b && bytes[i + 38] === 0x7d) {
      let isGuid = true;
      for (let j = i + 2; j < i + 38; j++) {
        const c = bytes[j];
        if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45)) {
          isGuid = false;
          break;
        }
      }
      if (isGuid) out.push(i);
    }
    i++;
  }
  return out;
}

interface ExtractResult {
  data: Array<{ x: number; y: number }> | number[];
  endBytePos: number;
}

// A scalar field (cable/antenna correction factor, cal gain, etc.) is a real dB-ish
// or unitless number — never a denormalized double this small. Bytes that are really
// ASCII text, zero padding, or an int32 flag reinterpreted as a double land here, so
// this floor rejects that misaligned-read garbage without touching legitimate values
// (including an explicit 0.0, which is common and stays allowed).
const MIN_SCALAR_MAGNITUDE = 1e-6;

// Object byte spans come from "next detected marker minus this one," and some
// internal Tile objects get filtered out of detection (see skipNames below),
// which can make that gap balloon to hundreds of KB when several markers in a row
// get skipped — spilling into a neighboring object's real data. Every verified cf/
// other object in the example fixtures fits in under 17KB, so cap the scalar-table
// search span well above that (not the raw, sometimes-bogus, declared byteLen) to
// keep the longest-run search from wandering into a different object's bytes.
const CF_SCALAR_MAX_SPAN_BYTES = 20000;

function isPlausibleScalarValue(v: number): boolean {
  return isFinite(v) && v > -1000 && v < 1000 && (v === 0 || Math.abs(v) >= MIN_SCALAR_MAGNITUDE);
}

/**
 * Count consecutive plausible-scalar doubles starting at `offset`, spaced `stride`
 * bytes apart, capped at `cap`. Stride 8 is a tightly packed array; stride 16 is a
 * "[value, companion field]" record — Tile stores some scalar tables (cable/antenna
 * correction factors) one double per 16-byte record, with an unrelated field (a
 * flag, a count) filling the other 8 bytes, rather than tightly packed.
 */
function measureScalarRunLength(view: DataView, limit: number, offset: number, cap: number, stride: number): number {
  let runLen = 0;
  let pos = offset;
  while (runLen < cap && pos + 8 <= limit) {
    let v: number;
    try {
      v = view.getFloat64(pos, true);
    } catch {
      break;
    }
    if (!isPlausibleScalarValue(v)) break;
    runLen++;
    pos += stride;
  }
  return runLen;
}

/**
 * Scan for and read the longest run of IEEE-754 LE doubles at/after `absStart`.
 * trace/limit objects yield interleaved [freq, amp] -> {x, y} points (Hz normalized
 * to MHz); cf/other yield a flat scalar array. Returns null when nothing plausible.
 *
 * `allowStaircase` accepts an array whose breakpoints *repeat* — a limit line stored as its
 * staircase step by step: the DO160D Cat H limits carry `25 MHz, 25 MHz, 108 MHz, 108 MHz, …`,
 * a flat run closed by a vertical step. The strict scan wants three strictly increasing
 * frequencies before it will anchor, so such a table anchors nowhere and the object comes back
 * with no data at all — which is how the owner's `lim_DO160_CatH_QTP` (24 points in the file)
 * arrived empty. It is a fallback on purpose: a sampled sweep never repeats a frequency, so the
 * strict path stays the one that decides whenever it finds anything.
 */
export function extractFloatArrayAbsolute(
  bytes: Uint8Array,
  view: DataView,
  absStart: number,
  byteLen: number,
  objType: TILObjectType,
  allowStaircase = false,
): ExtractResult | null {
  const maxSearchStart = Math.min(absStart + 1000, absStart + byteLen - 32);

  function pairValues(offset: number): { f0: number; f1: number; f2: number } | null {
    if (offset + 40 > bytes.length) return null;
    try {
      const f0 = view.getFloat64(offset, true);
      const f1 = view.getFloat64(offset + 16, true);
      const f2 = view.getFloat64(offset + 32, true);
      const isHz = f0 >= 9000 && f0 <= 110e9;
      const isMHz = f0 >= 0.01 && f0 <= 110000;
      if (!isHz && !isMHz) return null;
      const a0 = view.getFloat64(offset + 8, true);
      const a1 = view.getFloat64(offset + 24, true);
      if (!isFinite(a0) || a0 <= -300 || a0 >= 400) return null;
      if (!isFinite(a1) || a1 <= -300 || a1 >= 400) return null;
      return { f0, f1, f2 };
    } catch {
      return null;
    }
  }

  function isCandidateOffset(offset: number): boolean {
    const f = pairValues(offset);
    return !!f && f.f1 > f.f0 && f.f2 > f.f1;
  }

  /** A staircase: three non-decreasing breakpoints, at least one of them a real step. */
  function isStaircaseOffset(offset: number): boolean {
    const f = pairValues(offset);
    return !!f && f.f1 >= f.f0 && f.f2 >= f.f1 && (f.f1 > f.f0 || f.f2 > f.f1);
  }

  function isScalarCandidateOffset(offset: number, stride: number): boolean {
    const span = stride * 4 + 8;
    if (offset + span > bytes.length) return false;
    try {
      for (let k = 0; k < 5; k++) {
        if (!isPlausibleScalarValue(view.getFloat64(offset + k * stride, true))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  // Among all offsets that look like the start of a scalar run at this stride, keep
  // the one with the longest run — not just the first. A short false-positive match
  // (denormal garbage happens to satisfy the 5-value check) otherwise permanently
  // anchors the rest of the scan to the wrong byte alignment, hiding a real, longer
  // run later in the same object.
  function bestScalarAnchor(stride: number, capPoints: number): { anchor: number; runLen: number } {
    let anchor = -1;
    let anchorRunLen = 0;
    for (let offset = absStart; offset < maxSearchStart; offset++) {
      if (!isScalarCandidateOffset(offset, stride)) continue;
      const runLen = measureScalarRunLength(view, bytes.length, offset, capPoints, stride);
      if (runLen > anchorRunLen) {
        anchorRunLen = runLen;
        anchor = offset;
      }
    }
    return { anchor, runLen: anchorRunLen };
  }

  let bestOffset = -1;
  let strideBytes = 8;
  if (objType === 'cf' || objType === 'other') {
    // Try both layouts Tile actually uses for scalar tables: tightly packed (stride
    // 8) and one-value-per-16-byte-record (stride 16, e.g. cable/antenna correction
    // factors) — keep whichever finds the longer run.
    const packed = bestScalarAnchor(8, Math.floor(CF_SCALAR_MAX_SPAN_BYTES / 8));
    const recordSpaced = bestScalarAnchor(16, Math.floor(CF_SCALAR_MAX_SPAN_BYTES / 16));
    if (recordSpaced.runLen > packed.runLen) {
      bestOffset = recordSpaced.anchor;
      strideBytes = 16;
    } else {
      bestOffset = packed.anchor;
      strideBytes = 8;
    }
  } else {
    // A staircase is asked for first when the caller allows it: its array is the one this call
    // exists for, and a strict anchor found later in the same record would only be noise.
    if (allowStaircase) {
      for (let offset = absStart; offset < maxSearchStart; offset++) {
        if (isStaircaseOffset(offset)) {
          bestOffset = offset;
          break;
        }
      }
    }
    if (bestOffset === -1) {
      for (let offset = absStart; offset < maxSearchStart; offset++) {
        if (isCandidateOffset(offset)) {
          bestOffset = offset;
          break;
        }
      }
    }
  }

  if (bestOffset === -1 && (objType === 'trace' || objType === 'limit')) {
    bestOffset = bestScalarAnchor(8, 5000).anchor;
  }

  if (bestOffset === -1) return null;

  const effectiveByteLen = objType === 'cf' || objType === 'other' ? Math.min(byteLen, CF_SCALAR_MAX_SPAN_BYTES) : byteLen;
  const lenLeft = effectiveByteLen - (bestOffset - absStart);
  const maxDoubles = Math.floor(lenLeft / strideBytes);
  if (maxDoubles < 4) return null;

  // A conducted quickscan is a long sweep: 150 kHz–30 MHz at ~600 Hz steps is ~50 000
  // points (800 kB of interleaved doubles). The old 40 000-double ceiling stopped such a
  // file at ~12 MHz, so trace/limit reads get enough room for the whole band. cf/other
  // tables are short by nature and keep their smaller ceiling.
  const readCount = Math.min(maxDoubles, objType === 'cf' || objType === 'other' ? 5000 : 120000);
  const allDoubles = new Array<number>(readCount);
  for (let i = 0; i < readCount; i++) {
    allDoubles[i] = view.getFloat64(bestOffset + i * strideBytes, true);
  }

  let bestStart = 0,
    bestLen = 0,
    bestIsHz = false;
  const step = objType === 'cf' || objType === 'other' ? 1 : 2;

  // Whether this run is stored in Hz has to be decided from the run, not from its first
  // value alone. A conducted sweep starts at 150 000 Hz — below the old `> 1e6` threshold,
  // so the strict scan used to reject the low band and anchor at 1 MHz instead, losing
  // 150 kHz–1 MHz. Anything above 110 000 cannot be a frequency in MHz, so a run whose own
  // span crosses that bound is Hz; a 30–1000 MHz table (all values <= 110 000) stays MHz.
  // The lookahead finds the bound a little further in, which also covers a sweep that starts
  // below it (e.g. a 10 kHz military scan).
  const runIsHz = (from: number): boolean => {
    let max = 0;
    for (let j = from, n = 0; j + 1 < readCount && n < 256; j += 2, n++) {
      const f = allDoubles[j];
      const a = allDoubles[j + 1];
      if (!(f >= 0.01 && f <= 110e9) || !isFinite(a) || a <= -300 || a >= 400) break;
      if (f > max) max = f;
    }
    return max > 110000;
  };

  for (let start = 0; start < readCount - 2; start += step) {
    const v = allDoubles[start];

    if (objType === 'cf' || objType === 'other') {
      if (!isPlausibleScalarValue(v)) continue;
      let runLen = 0;
      for (let k = start; k < readCount; k++) {
        if (isPlausibleScalarValue(allDoubles[k])) runLen++;
        else break;
      }
      if (runLen > bestLen && runLen >= 4) {
        bestStart = start;
        bestLen = runLen;
      }
      continue;
    }

    const isHz = v >= 9000 && v <= 110e9;
    const isMHz = v >= 0.01 && v <= 110000;
    if (!isHz && !isMHz) continue;
    if (start + 1 >= readCount) continue;

    const a0 = allDoubles[start + 1];
    if (!isFinite(a0) || a0 <= -300 || a0 >= 400) continue;

    let runLen = 0;
    let prevFreq = -Infinity;
    const assumeHz = isHz && (v > 110000 || runIsHz(start));

    for (let j = start; j + 1 < readCount; j += 2) {
      const f = allDoubles[j];
      const a = allDoubles[j + 1];
      const fOk = assumeHz ? f >= 9000 && f <= 110e9 : f >= 0.01 && f <= 110000;
      const aOk = isFinite(a) && a > -300 && a < 400;
      if (!fOk || !aOk) break;
      if (j > start && f <= prevFreq * 0.95) break;
      prevFreq = f;
      runLen += 2;
    }

    if (runLen > bestLen) {
      bestStart = start;
      bestLen = runLen;
      bestIsHz = assumeHz;
    }
    if (bestLen >= 4000) break;
  }

  if (bestLen < 2 && (objType === 'trace' || objType === 'limit')) {
    for (let start = 0; start < readCount; start++) {
      if (!isPlausibleScalarValue(allDoubles[start])) continue;
      let runLen = 0;
      for (let k = start; k < readCount; k++) {
        if (isPlausibleScalarValue(allDoubles[k])) runLen++;
        else break;
      }
      if (runLen > bestLen && runLen >= 4) {
        bestStart = start;
        bestLen = runLen;
      }
    }
  }

  if (bestLen < 2) return null;

  const dataEndBytePos = bestOffset + (bestStart + bestLen) * strideBytes;

  if ((objType === 'trace' || objType === 'limit') && bestLen >= 2) {
    const result: Array<{ x: number; y: number }> = [];
    const n = bestStart + bestLen;
    for (let j = bestStart; j < n && j + 1 < allDoubles.length; j += 2) {
      result.push({ x: bestIsHz ? allDoubles[j] / 1e6 : allDoubles[j], y: allDoubles[j + 1] });
    }
    return { data: result, endBytePos: dataEndBytePos };
  } else {
    const result: number[] = [];
    const n = bestStart + bestLen;
    for (let j = bestStart; j < n && j < allDoubles.length; j++) {
      result.push(allDoubles[j]);
    }
    return { data: result, endBytePos: dataEndBytePos };
  }
}

// --- BandItem preset-limit extraction ------------------------------------------
// Tile's built-in standard-limit templates (DO-160, CISPR, MIL-STD, etc., picked
// from a library rather than computed/measured) store each breakpoint as a pair of
// 1-byte length-prefixed ASCII strings — a frequency label ("100.00M", "1.22G")
// immediately followed by an amplitude label ("44.60") — rather than as the tight
// interleaved-double array extractFloatArrayAbsolute expects. This is a fallback
// for `limit`-type objects where that scan comes up empty.

function readShortAsciiString(
  bytes: Uint8Array,
  pos: number,
  maxLen: number,
  end: number,
): { text: string; end: number } | null {
  const len = bytes[pos];
  if (len < 1 || len > maxLen) return null;
  if (pos + 1 + len > end) return null;
  let text = '';
  for (let i = 0; i < len; i++) {
    const c = bytes[pos + 1 + i];
    if (c < 0x20 || c > 0x7e) return null;
    text += String.fromCharCode(c);
  }
  return { text, end: pos + 1 + len };
}

/** Parse a BandItem frequency label ("100.00M", "1.22G", "9.5k") to MHz. */
function parseBandItemFreqLabel(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([GMk])$/i.exec(s.trim());
  if (!m) return null;
  let v = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'G') v *= 1000;
  else if (unit === 'K') v /= 1000;
  return v;
}

function parseBandItemAmpLabel(s: string): number | null {
  if (!/^-?\d+(?:\.\d+)?$/.test(s.trim())) return null;
  return parseFloat(s.trim());
}

/**
 * Scan [start, end) for BandItem (freq-label, amp-label) string pairs and return
 * them as {x: MHz, y: dBµV} points, in file order (already frequency-ascending,
 * including the repeated-frequency pairs that encode a vertical mask jump).
 */
export function extractBandItemLimitPoints(
  bytes: Uint8Array,
  start: number,
  end: number,
): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  let pos = start;
  while (pos < end - 2) {
    const freqTok = readShortAsciiString(bytes, pos, 12, end);
    if (freqTok) {
      const freq = parseBandItemFreqLabel(freqTok.text);
      if (freq !== null) {
        let matched: { amp: number; end: number } | null = null;
        for (let p2 = freqTok.end; p2 < Math.min(freqTok.end + 40, end); p2++) {
          const ampTok = readShortAsciiString(bytes, p2, 8, end);
          if (ampTok) {
            const amp = parseBandItemAmpLabel(ampTok.text);
            if (amp !== null) {
              matched = { amp, end: ampTok.end };
              break;
            }
          }
        }
        if (matched) {
          points.push({ x: freq, y: matched.amp });
          pos = matched.end;
          continue;
        }
      }
    }
    pos++;
  }
  return points;
}

// --- Report-metadata extraction (EUT conditions / Client info) -----------------
// Tile serializes each built-in property object as a class-name string followed by
// a flat run of 1-byte length-prefixed ("Pascal") strings: a FIXED number of value
// slots, then the file's own field labels. value[i] pairs with label[i].

function readPascalStringRun(bytes: Uint8Array, start: number, maxItems: number): string[] {
  const items: string[] = [];
  let pos = start;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for (let n = 0; n < maxItems; n++) {
    if (pos >= bytes.length) break;
    const len = bytes[pos];
    if (len > 200) break; // not a plausible short-string length — left the run
    if (pos + 1 + len > bytes.length) break;
    if (len > 0) {
      let ok = true;
      for (let k = 0; k < len; k++) {
        const c = bytes[pos + 1 + k];
        // Reject control bytes (other than tab/newline) — real text won't contain
        // them, and the flags block after the run is full of 0x00.
        if (c < 0x09 || (c > 0x0d && c < 0x20)) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
    }
    items.push(len > 0 ? decoder.decode(bytes.slice(pos + 1, pos + 1 + len)) : '');
    pos += 1 + len;
  }
  return items;
}

const TIL_META_LABEL_MAP: Array<{ re: RegExp; key: string }> = [
  { re: /^eut$/i, key: 'eut' },
  { re: /equipment\s*id/i, key: 'equipmentId' },
  { re: /serial/i, key: 'serialNumber' },
  { re: /operating\s*mode/i, key: 'operatingMode' },
  { re: /polarity/i, key: 'polarity' },
  { re: /^client$/i, key: 'client' },
  { re: /setup.*descri/i, key: 'notes' },
];

/** Map a TIL field label onto a built-in doc-field key, or null for a custom field. */
export function mapTILMetaLabel(label: string): string | null {
  const trimmed = (label || '').trim();
  for (const m of TIL_META_LABEL_MAP) {
    if (m.re.test(trimmed)) return m.key;
  }
  return null;
}

/**
 * Labels whose value is free text a person typed, rather than a slot that sits at a
 * fixed index. Anchoring these to their own slot loses them.
 *
 * The EUT object stores 10 value slots against 8 captions, and "Setup description" —
 * the field TILE prints as the last line of the graph's conditions box — is written to
 * slot 8, one past its caption's index in sample file 10 ("Setup description -
 * Y-Capacitor cut" is in the embedded preview image, while slot 7 is empty). Reading
 * only slot 7 therefore reported no comment for every file. A free-text label takes the
 * first non-empty slot from its own index onward instead, which is also right for the
 * files that do write slot 7.
 */
const TIL_FREE_TEXT_LABEL = /setup.*descri|comment|remark|^notes?$/i;

function extractTILObjectFieldPairs(
  bytes: Uint8Array,
  className: string,
  valueSlotCount: number,
): Array<{ label: string; value: string }> {
  const markers = findAllMarkerPositions(bytes, className, 0);
  if (markers.length === 0) return [];
  const items = readPascalStringRun(bytes, markers[0] + className.length, valueSlotCount + 20);
  const values = items.slice(0, valueSlotCount);
  const labels = items.slice(valueSlotCount);
  const pairs: Array<{ label: string; value: string }> = [];
  for (let i = 0; i < Math.min(values.length, labels.length); i++) {
    let value = (values[i] || '').trim();
    const label = (labels[i] || '').trim();
    if (value.length === 0 && TIL_FREE_TEXT_LABEL.test(label)) {
      for (let j = i + 1; j < values.length; j++) {
        const later = (values[j] || '').trim();
        if (later.length >= 2) { value = later; break; }
      }
    }
    // Single-character values are almost always placeholder junk, not real data.
    if (value.length >= 2 && label !== '') pairs.push({ label, value });
  }
  return pairs;
}

// --- Per-object text fields -----------------------------------------------------
// Every data object in a Tile document is more than its name: its record also holds the
// object's own text fields, in the same 1-byte length-prefixed form as the report
// metadata. What is there depends on how the object was made:
//
//   computed trace   "raw_QP+ccf_Total", "speaks(cal_quickscan,10,240e3)"  — right after
//                    the repeated name
//   loaded limit     "CISPR11_CLASSB_GROUP1_30M1G.dat" + the folder it came from +
//                    "Limit loaded from text file"                        — some 190
//                    bytes in, past the record's numbers
//   plain sweep      nothing
//
// The Data Editor shows these as its Source and Type columns, and they are what makes an
// object identifiable: "raw_peak_B1A_V" or "Max_" say very little on their own.
const TIL_SPEC_BOILERPLATE = new Set([
  'MySQL', 'LOAD_FILE', 'File', 'Measurement', 'Equation', 'Not Valid', 'Valid',
  'Linear', 'Log', 'Auto', 'None', 'No', 'Yes', 'Set to 0',
]);
const TIL_SPEC_FILE_RE = /\.(dat|csv|txt|lim)$/i;

interface TILObjectText {
  /** The equation, function call or source file that produced the object. */
  spec: string | null;
  /** A folder the spec came from, when the document stores one. */
  path: string | null;
  /** Prose the object carries, e.g. "Limit loaded from text file". */
  note: string | null;
}

const isWindowsPath = (s: string) => /^[A-Za-z]:\\/.test(s);
/** Prose rather than an expression: a sentence has several space-separated words. */
const isProse = (s: string) => !isWindowsPath(s) && !TIL_SPEC_FILE_RE.test(s) && (s.match(/ /g) || []).length >= 2;
/** A bare unit is a column heading, not a source. */
const TIL_UNIT_RE = /^(dB([uµ]?V|m|A)?(\/m)?|V\/m|A\/m|[kMG]?Hz)$/i;

/**
 * End of the length-prefixed repeat of an object's own name, or -1 when the record does
 * not hold one. A flags block of undocumented size sits between the "/{GUID}" suffix and
 * the repeat, so it is searched for rather than indexed past.
 */
function findObjectTextStart(bytes: Uint8Array, from: number, names: string[]): number {
  const end = Math.min(bytes.length, from + 96);
  for (let pos = from; pos < end; pos++) {
    const read = readShortAsciiString(bytes, pos, 199, bytes.length);
    if (!read) continue;
    const text = read.text.trim();
    if (names.some((n) => n.length > 0 && (text === n || text.endsWith('/' + n)))) return read.end;
  }
  return -1;
}

/**
 * Read one object's text fields out of its own record.
 *
 * Two reads, because the fields are not all in one place. The expression that produced a
 * computed trace sits immediately after the name repeat, so it is read in sequence from
 * there; the source file, folder and description of a limit line sit ~190 bytes in, past
 * the record's numbers, so they are found by scanning. The scan stops at `end`, which the
 * caller sets to the next object's definition — otherwise a neighbour's name or spec could
 * be read as this object's.
 */
function readObjectTextFields(
  bytes: Uint8Array,
  from: number,
  end: number,
  names: string[],
): TILObjectText {
  const out: TILObjectText = { spec: null, path: null, note: null };
  const isOwnName = (s: string) => names.some((n) => n.length > 0 && (s === n || s.endsWith('/' + n)));
  const usable = (s: string) =>
    s.length >= 4 && !isOwnName(s) && !TIL_SPEC_BOILERPLATE.has(s) && !TIL_UNIT_RE.test(s);

  // 1. The anchored expression: the record repeats the object's name a few bytes after the
  // "/{GUID}" suffix, and the object's own fields follow it. Find the repeat first — a
  // flags block of undocumented size sits in front of it — then read in sequence.
  let anchored: string | null = null;
  const nameRepeatEnd = findObjectTextStart(bytes, from, names);
  if (nameRepeatEnd >= 0) {
    let pos = nameRepeatEnd;
    for (let n = 0; n < 4 && pos < bytes.length; n++) {
      const read = readShortAsciiString(bytes, pos, 199, bytes.length);
      if (!read) break;
      pos = read.end;
      const text = read.text.trim();
      if (!usable(text)) continue;
      if (isWindowsPath(text) || isProse(text)) break; // the fields already ran out
      anchored = text;
      break;
    }
  }

  // 2. The fields that live deeper in the record.
  const limit = Math.min(end, from + 400, bytes.length);
  for (let p = from; p < limit; p++) {
    const read = readShortAsciiString(bytes, p, 199, bytes.length);
    if (!read) continue;
    p = read.end - 1;
    const text = read.text.trim();
    if (!usable(text)) continue;
    if (isWindowsPath(text)) {
      if (!out.path) out.path = text;
      continue;
    }
    if (TIL_SPEC_FILE_RE.test(text)) {
      if (!out.spec) out.spec = text;
      continue;
    }
    if (isProse(text) && !out.note) out.note = text;
  }
  if (!out.spec) out.spec = anchored;
  return out;
}

/**
 * What kind of thing produced an object, from its own text fields: a measurement with no
 * expression of its own, a computed trace/limit, or one loaded from a standards file.
 */
function objectOrigin(type: TILObjectType, text: TILObjectText): TILObjectOrigin {
  if (type === 'cf' || type === 'other') return 'correction';
  if (text.spec && /\.(dat|csv|txt|lim)$/i.test(text.spec)) return 'file';
  if (text.spec) return 'equation';
  return 'measurement';
}

// --- Document identity: title + graph/table captions ---------------------------
// A .TIL says which test it is in two places the importer used to throw away, and the
// file name is not a dependable stand-in for either: in the sample set, "02 - Sample A,
// Vertical, 30-1000 MHz.TIL" titles itself "02 - Sample A, Horizontal, ...".

/** The document title from the plain-text <properties> XML header. */
export function extractTILDocumentTitle(bytes: Uint8Array): string | null {
  // <group name="Tile Document" id="tile_document">
  //   <prop name="Title" id="title" type="string" >01 - Sample A, ...</prop>
  const markers = findAllMarkerPositions(bytes, 'id="tile_document"', 0);
  if (markers.length === 0) return null;
  // The header block sits at the front in the small documents and past 18 MB in the
  // large ones, so only the 600 bytes behind the marker are decoded.
  const at = markers[0];
  const text = new TextDecoder('latin1').decode(bytes.subarray(at, Math.min(bytes.length, at + 600)));
  const group = /<prop name="Title"[^>]*>([^<]*)</.exec(text);
  const title = group ? group[1].trim() : '';
  return title.length > 0 ? title : null;
}

// Window captions serialize as <class name><1-byte length><caption>/{GUID}. Only the
// display/graph/table classes are taken: the same shape also spells out flowchart block
// labels ("Main Menu", "Find Peaks"), which say nothing about the test.
const TIL_WINDOW_CLASS = /^(?:C?NDisplayObject|C?DisplayObject|C?GraphObject|C?TableObject|C?TableWindowObject)/;
const TIL_WINDOW_LIMIT = 24;

export type { TILDisplayItem, TILHandleName } from '../types/til';

/**
 * The graph and table windows a document opens, in file order.
 *
 * A Tile document's windows are objects of their own: the file names each one, stores the
 * series it draws (`Limit`, `Emission`, …), any text box placed in it, and — the part the
 * importer needs — the *Display Data* selection: the data objects that window draws, one
 * fixed-size entry each, in dialog order (`TILDisplayItem`). Entries name their object by a
 * document-wide handle, which the document's own handle table resolves to a name
 * (`findTileHandleNames`), so a window's membership is read out of the file rather than
 * assumed. The encoding was pinned against the sample documents' own records.
 */
/** The captions a window writes for its series; used to recognise unnamed windows. */
const TIL_WINDOW_ITEMS = ['Limit', 'Emission', 'Suspects', 'Result QP', 'Result PK'];
// A window's series captions arrive as 80-byte records ("Limit", "Emission", …), one per
// series drawn; the widest window seen carries six of them, so the walk stays well inside
// the record and cannot reach the next object's captions (windows sit ~1.2 kB apart in the
// twelve-graph test).
const TIL_WINDOW_SERIES_SCAN = 900;
// The identity test runs on a narrower bound: it only has to notice that *this* marker is a
// window, and a short reach keeps a data object that happens to precede one from matching.
const TIL_WINDOW_ITEM_ID_SCAN = 400;
// The Graph Setup strings (title line, axis titles) sit deeper in the record than the series
// captions — past the text boxes a graph draws — so they get their own, wider reach. It still
// stops at the next object, because `readWindowSetup` is handed the record's end.
const TIL_WINDOW_SETUP_SCAN = 2600;

// A Display Data entry serializes as a 6-byte record tag, the object's 2-byte handle, the
// entry's fields, an optional 1-byte-length-prefixed description and the column settings.
// The tag's first byte is a per-document class index (0x81 in one save, 0x67 in the next),
// so only the five fixed bytes behind it are matched: `<any> 80 08 00 00 00 <handle>`.
const TIL_DISPLAY_ENTRY_BYTES = [0x80, 0x08, 0x00, 0x00, 0x00];
// Entries of one list sit one entry apart — 74 bytes plus the description's 1-byte length and
// its text. The bounds below accept every entry seen (75…110 bytes) and still separate one
// window's list from the next window's.
const TIL_DISPLAY_ENTRY_MIN_GAP = 60;
const TIL_DISPLAY_ENTRY_MAX_GAP = 400;
// What one entry is made of: the tag, the handle and the fixed fields come to 74 bytes, then the
// description's 1-byte length and its text. A list's last entry has no next entry to end it, so
// its label is searched in exactly this much and no further — past it lies another record.
const TIL_DISPLAY_ENTRY_BASE_BYTES = 74;
const TIL_DISPLAY_LABEL_MAX = 64;
// Only the first list of a document spells out its entry class; the rest are written as
// back-references, so this marker is found at most once per file.
const TIL_DISPLAY_ITEM_CLASS = 'CNDisplayItem';
// The document's handle table: a run of `name/{GUID}` strings at least this long, followed by
// one u16 handle per entry. A handful of strings in a row is a window record, not a table.
const TIL_HANDLE_TABLE_MIN = 8;
/** A handle array's values: 1-based, and small — a document's objects number in the dozens. */
const TIL_HANDLE_MAX = 4095;

/**
 * Whether a caption names a series the graph vocabulary knows (`Limit -2dB` included).
 *
 * Matched exactly, with no trimming: a table window's columns are written right-aligned
 * ("   Limit"), and reading those as a series list is how a table gets mistaken for a graph.
 */
function isWindowSeriesCaption(text: string): boolean {
  return TIL_WINDOW_ITEMS.includes(text.replace(/\s*-\s*\d+\s*dB$/i, ''));
}

/**
 * The series captions a window stores, in the order its legend lists them.
 *
 * This is the legend the user sees in TILE ("Limit", "Emission", "Suspects", …) read out of
 * the window record itself — the file's own answer to "what does this graph draw", and the
 * one part of that question it does answer. The walk stops at the next object in the file:
 * records sit close together and a table window followed by a graph would otherwise collect
 * the graph's captions as its own.
 */
function readWindowSeries(bytes: Uint8Array, from: number, limit: number): string[] {
  const end = Math.min(bytes.length, from + limit, nextMarkerStart(bytes, from, limit));
  const series: string[] = [];
  for (let pos = from; pos < end; pos++) {
    const len = bytes[pos];
    if (len < 5 || len > 24) continue;
    let text = '';
    let ok = true;
    for (let k = 0; k < len; k++) {
      const c = bytes[pos + 1 + k];
      if (c < 32 || c > 126) { ok = false; break; }
      text += String.fromCharCode(c);
    }
    if (!ok || !isWindowSeriesCaption(text)) continue;
    const caption = text.trim();
    if (!series.includes(caption)) series.push(caption);
    pos += len;
  }
  return series;
}

/** Where the next `<name>/{GUID}` object starts, or `from + limit` when there is none. */
function nextMarkerStart(bytes: Uint8Array, from: number, limit: number): number {
  const end = Math.min(bytes.length - 39, from + limit);
  for (let i = from; i < end; i++) {
    if (bytes[i] !== 0x2f || bytes[i + 1] !== 0x7b || bytes[i + 38] !== 0x7d) continue;
    let isGuid = true;
    for (let j = i + 2; j < i + 38; j++) {
      const c = bytes[j];
      if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45)) {
        isGuid = false;
        break;
      }
    }
    if (isGuid) return i;
  }
  return from + limit;
}

/**
 * The window's own graph setup, as far as it has been pinned down in the record.
 *
 * The Titles tab gives the title and the single line TILE writes under it. That line is what
 * separates a `[V]` graph from an `[H]` one when the caption does not — in every sample it
 * reads "<Horizontal|Vertical> polarization".
 *
 * The Axes/Legend/Plotting tabs are in the record too, as one byte-packed block; its layout is
 * pinned in {@link readTileSetupBlock} and the field values were confirmed against TILE's own
 * 1600×1200 export of the DO160D `[H]` graph.
 */
export interface TILWindowSetup {
  /** Titles tab: the graph's title, as the record repeats it. */
  title?: string;
  /** Titles tab line 1 — the line TILE writes under the title, e.g. the polarisation. */
  line1?: string;
  /** Axes tab: the left end of the X axis, in Hz (already unit-normalised). */
  xMinHz?: number;
  /** Axes tab: the right end of the X axis, in Hz. */
  xMaxHz?: number;
  /** Axes tab: the top of the Y axis. */
  yMax?: number;
  /** Legend tab: the legend box, in percent of the graph area. */
  legendBox?: TILBoxPercent;
  /** Legend tab → Background, as the enum the record stores (19 Off White, 9 Lt Blue known). */
  legendBackgroundEnum?: number;
  /** Legend tab: the plotting area, in percent of the graph area. */
  plotBox?: TILBoxPercent;
  /** Axes tab: the X axis title, e.g. "Frequency MHz". */
  xTitle?: string;
  /** Axes tab: the Y axis title, e.g. "Amplitude (dBuV)". */
  yTitle?: string;
}

/** A length-prefixed printable string, with the byte range it occupies. */
interface WindowString {
  text: string;
  start: number;
  end: number;
}

/** Every length-prefixed printable string in `[from, end)`, in file order. */
function readWindowStrings(bytes: Uint8Array, from: number, end: number): WindowString[] {
  const out: WindowString[] = [];
  for (let pos = from; pos < end; pos++) {
    const len = bytes[pos];
    if (len < 3 || len > 60) continue;
    let text = '';
    let ok = true;
    for (let k = 0; k < len; k++) {
      const c = bytes[pos + 1 + k];
      if (c < 32 || c > 126) { ok = false; break; }
      text += String.fromCharCode(c);
    }
    if (!ok) continue;
    out.push({ text, start: pos, end: pos + 1 + len });
    pos += len;
  }
  return out;
}

/**
 * The title and the line under it, as the window's own record writes them.
 *
 * These are the Titles tab of TILE's Graph Setup, per window: the picture a .TIL stores is one
 * per file, but this block is not — which is how a `[V]` graph is told from an `[H]` one even
 * when their captions differ only in a bracket.
 *
 * The line is the string that *abuts* the title, byte for byte. That adjacency is what
 * separates a title line from the axis titles further down the record: the sample CISPR 14
 * graphs have no line under the title, and reading "the next string" there reported
 * "Frequency MHz" — an axis title — as if it were the graph's subtitle.
 */
function readWindowSetup(bytes: Uint8Array, from: number, end: number, caption: string): TILWindowSetup {
  const strings = readWindowStrings(bytes, from, Math.min(end, from + 4000));
  const setup: TILWindowSetup = {};
  const titleAt = strings.findIndex((s) => s.text === caption);
  if (titleAt === -1) return setup;
  setup.title = caption;
  const next = strings[titleAt + 1];
  if (
    next
    && next.start === strings[titleAt].end
    && !next.text.includes('/{')
    && !isWindowSeriesCaption(next.text)
    && !/^[A-Za-z]:\\/.test(next.text)
  ) {
    setup.line1 = next.text;
  }
  return setup;
}

/**
 * The byte-packed Graph Setup block: one record layout, read relative to an anchor.
 *
 * The anchor is the constant double `100` that follows the X range. Offsets below were read off
 * the DO160D and DO160G records and hold across all thirteen windows of both files, including
 * the twelve-graph one — every field is a single byte except the three doubles, which is why
 * earlier int32/float scans of the record came up empty.
 */
const TILE_SETUP_ANCHOR = 100;
// The unit each stored X end is written in, as the int32 the record keeps beside it: 2 MHz, 3 GHz.
// The two ends carry their own unit, which is why one window can hold `5000 … 5.12` (MHz … GHz).
const TILE_SETUP_X_UNIT_MIN = 8;
const TILE_SETUP_X_UNIT_MAX = 12;
const TILE_SETUP_PLOT_BOX = 244; // 4 bytes: height, left, top, width, % of the graph area
const TILE_SETUP_AXIS_TITLES = TILE_SETUP_PLOT_BOX + 16; // two length-prefixed strings
const TILE_SETUP_LEGEND_BOX = TILE_SETUP_PLOT_BOX + 83; // same four slots, legend box
const TILE_SETUP_LEGEND_COLOUR = TILE_SETUP_PLOT_BOX + 71; // Background enum (19 Off White, 9 Lt Blue)
const TILE_SETUP_Y_MAX = 188; // double
const TILE_SETUP_STEP = 80; // double, the sweep step the axis was drawn for (200000000 in every sample)
// The two axis titles are the only variable-length part of the block, and the legend fields are
// written past them: 24 bytes after the end of the Y title sits the Background enum, 36 bytes
// after it the legend box. The offsets above are the DO160D/DO160G positions, where the titles are
// `Frequency MHz` and `Amplitude (dBuV)` — the CISPR 14 fixture writes `Amplitude (dBuV/m)`, two
// characters longer, which moves both fields by two bytes and made the pinned read land on
// integers that are not percentages. That block was then thrown away as unrecognised, and the
// preview drew that graph on axes taken from the data (10 MHz–1 GHz, Y 0–50) where the record
// itself says 30 MHz–1 GHz with Y to 70 — see the CISPR 14 golden test.
const TILE_SETUP_TAIL_COLOUR = 24;
const TILE_SETUP_TAIL_LEGEND_BOX = 36;

/**
 * Four percent slots as little-endian int32s; null unless each is a plausible percentage.
 *
 * They are int32s, not bytes and not doubles — the layout that made every earlier byte, int16
 * and float scan of this block come up empty.
 */
function readBoxPercent(bytes: Uint8Array, at: number): TILBoxPercent | null {
  if (at < 0 || at + 16 > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const [height, left, top, width] = [0, 4, 8, 12].map((o) => view.getInt32(at + o, true));
  for (const v of [height, left, top, width]) if (v < 1 || v > 100) return null;
  return { height, left, top, width };
}

/** A length-prefixed printable string at `at`, or null. */
function readShortString(bytes: Uint8Array, at: number): string | null {
  if (at < 0 || at + 1 > bytes.length) return null;
  const len = bytes[at];
  if (len < 2 || len > 40 || at + 1 + len > bytes.length) return null;
  let text = '';
  for (let k = 0; k < len; k++) {
    const c = bytes[at + 1 + k];
    if (c < 32 || c > 126) return null;
    text += String.fromCharCode(c);
  }
  return text;
}

/**
 * The scale of one stored X end, from the unit enum the record keeps beside it, or null for a
 * code this reader does not know.
 *
 * The enum is TILE's own display unit for that end: `2` MHz and `3` GHz across every sample —
 * the base `[H]` window (`30 … 6`, TILE prints `30.00M … 6.00G`), the notch windows (`90 … 160`
 * and `90 … 0.16`, both `90.00M … 160.00M`) and the DO160D `[V]` window (`2 … 6`, TILE prints
 * `2.00M … 6.00G`). Reading it is the only way to tell that last one from a genuinely 2–6 MHz
 * axis: neither number is smaller than the other, so no arithmetic on the pair can.
 */
function axisUnitScale(unit: number): number | null {
  if (unit === 3) return 1e9;
  if (unit === 2) return 1e6;
  return null;
}

/**
 * One axis end as TILE writes it, in Hz.
 *
 * The record stores each end as the number TILE *prints* at that end of the axis, so the unit is
 * not in the number: `30 … 6` is 30 MHz – 6 GHz, `5000 … 5.12` is 5 – 5.12 GHz, `990 … 1.12` is
 * 990 MHz – 1.12 GHz, while `310 … 350` and `1500 … 1700` are already MHz. Both ends carry their
 * own unit enum, and it decides whenever it is one this reader knows.
 *
 * Older records (and any end whose enum is a code not seen yet) fall back to the reading the
 * numbers alone allow: both ends in MHz, unless the maximum reads *smaller* than the minimum,
 * which is the same span with the maximum printed in GHz. That fallback cannot see a `2 … 6`
 * that means 2 MHz – 6 GHz — the numeric test passes it as MHz — so a record whose enums are
 * present is never read that way.
 */
function readAxisRangeHz(
  minMantissa: number,
  minUnit: number,
  maxMantissa: number,
  maxUnit: number,
): { xMinHz: number; xMaxHz: number } | null {
  if (!(minMantissa > 0) || !(maxMantissa > 0)) return null;
  if (minMantissa > 1e6 || maxMantissa > 1e6) return null;
  const xMinHz = minMantissa * (axisUnitScale(minUnit) ?? 1e6);
  const xMaxHz = maxMantissa * (axisUnitScale(maxUnit) ?? (maxMantissa < minMantissa ? 1e9 : 1e6));
  if (!(xMaxHz > xMinHz)) return null;
  return { xMinHz, xMaxHz };
}

/**
 * The Graph Setup block of the record whose anchor sits at `at`, or null when this is not one.
 *
 * Every field is validated before it is returned — a box that is not four plausible percentages,
 * an axis that does not read left to right, a Y maximum of zero — because a setup read at the
 * wrong offset would silently draw a graph TILE never drew. Null is the honest answer for a
 * record this code does not recognise.
 */
export function readTileSetupBlock(bytes: Uint8Array, at: number): TILWindowSetup | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (at < 8 || at + TILE_SETUP_LEGEND_BOX + 8 > bytes.length) return null;
  if (view.getFloat64(at + 16, true) !== TILE_SETUP_ANCHOR) return null;
  const range = readAxisRangeHz(
    view.getFloat64(at - 8, true),
    view.getInt32(at + TILE_SETUP_X_UNIT_MIN, true),
    view.getFloat64(at, true),
    view.getInt32(at + TILE_SETUP_X_UNIT_MAX, true),
  );
  if (!range) return null;
  const plotBox = readBoxPercent(bytes, at + TILE_SETUP_PLOT_BOX);
  const yMax = view.getFloat64(at + TILE_SETUP_Y_MAX, true);
  const step = view.getFloat64(at + TILE_SETUP_STEP, true);
  if (!plotBox) return null;
  if (!(yMax > 0) || yMax > 500 || !(step > 0) || step > 1e12) return null;
  // The legend fields follow the axis titles, so they are read from wherever those two strings
  // end; a record whose titles cannot be read falls back to the DO160D/DO160G positions.
  const xTitle = readShortString(bytes, at + TILE_SETUP_AXIS_TITLES);
  let titlesEnd = -1;
  if (xTitle) {
    const yAt = at + TILE_SETUP_AXIS_TITLES + 1 + xTitle.length;
    const yTitle = readShortString(bytes, yAt);
    if (yTitle) titlesEnd = yAt + 1 + yTitle.length;
  }
  const legendBox = titlesEnd > 0
    ? readBoxPercent(bytes, titlesEnd + TILE_SETUP_TAIL_LEGEND_BOX)
    : null;
  const box = legendBox || readBoxPercent(bytes, at + TILE_SETUP_LEGEND_BOX);
  if (!box) return null;
  const colourAt = titlesEnd > 0 ? titlesEnd + TILE_SETUP_TAIL_COLOUR : at + TILE_SETUP_LEGEND_COLOUR;
  const setup: TILWindowSetup = {
    xMinHz: range.xMinHz,
    xMaxHz: range.xMaxHz,
    yMax,
    plotBox,
    legendBox: box,
    legendBackgroundEnum: new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
      .getInt32(colourAt, true),
  };
  if (xTitle) {
    setup.xTitle = xTitle;
    const yTitle = readShortString(bytes, at + TILE_SETUP_AXIS_TITLES + 1 + xTitle.length);
    if (yTitle) setup.yTitle = yTitle;
  }
  return setup;
}

/**
 * Every Graph Setup block in the file, in file order, with the offset each was found at.
 *
 * The anchor double is scanned for; the block itself is then validated by
 * {@link readTileSetupBlock}, so a stray `100.0` in curve data does not become a graph.
 */
export function findTileSetupBlocks(bytes: Uint8Array): Array<{ at: number; setup: TILWindowSetup }> {
  const found: Array<{ at: number; setup: TILWindowSetup }> = [];
  // The anchor double (100.0, little-endian) is looked for through its sixth byte, which the
  // engine's own byte scan finds quickly; the whole eight-byte value is then checked, so this
  // reads the same positions the per-byte loop did, without a getFloat64 call per byte.
  const anchor = new Uint8Array(8);
  new DataView(anchor.buffer).setFloat64(0, TILE_SETUP_ANCHOR, true);
  const pivot = anchor[6];
  const last = bytes.length - TILE_SETUP_LEGEND_BOX - 8;
  let q = 0;
  while (q <= bytes.length - 8) {
    q = bytes.indexOf(pivot, q);
    if (q === -1) break;
    const at = q - 6 - 16;
    if (at < 8 || at > last) { q++; continue; }
    let hit = true;
    for (let k = 0; k < 8; k++) {
      if (bytes[at + 16 + k] !== anchor[k]) { hit = false; break; }
    }
    if (!hit) { q++; continue; }
    const setup = readTileSetupBlock(bytes, at);
    if (setup) found.push({ at, setup });
    q++;
  }
  return found;
}

export interface TILWindow {
  name: string;
  kind: 'graph' | 'table';
  /**
   * The series this window draws, in legend order, as the window record stores them
   * (`['Limit', 'Emission', 'Suspects', 'Result QP', 'Result PK']`). Empty for a window whose
   * record carries none, and for the table windows.
   */
  series: string[];
  /** The Graph Setup fields the record keeps per window (title, its lines, axis titles). */
  setup: TILWindowSetup;
  /**
   * The objects this window draws, in the order its *Display Data* dialog lists them. Empty
   * for a window whose record carries no such list.
   */
  display: TILDisplayItem[];
  /**
   * The names of the document's objects this window draws — its own membership, resolved
   * through the document's handle table. Empty when the file carries no Display Data list or
   * names none of the handles; callers must then fall back to scoping by the window's
   * caption alone.
   */
  members: string[];
  /**
   * True when a limit line in `members` was named by matching its caption to the document's
   * own object names rather than by the window's handle (`resolveWindowMembers`). The line is
   * the file's, but the *window's* record does not name it, and callers say so.
   */
  limitNamesByCaption?: boolean;
}

export function extractTILGraphs(bytes: Uint8Array): TILWindow[] {
  const decoder = new TextDecoder('latin1');
  const windows: TILWindow[] = [];
  /** The marker offset each window was found at, parallel to `windows`. */
  const markers: number[] = [];
  const guidMarkers = findGuidMarkerPositions(bytes);
  for (const i of guidMarkers) {
    if (windows.length >= TIL_WINDOW_LIMIT) break;
    let start = i - 1;
    while (start >= 0 && bytes[start] >= 0x20 && bytes[start] < 0x7f) start--;
    const raw = decoder.decode(bytes.subarray(start + 1, i));
    const cls = TIL_WINDOW_CLASS.exec(raw);
    if (!cls) continue;
    const name = raw.slice(cls[0].length + 1).trim();
    if (name.length < 3 || name.length > 70) continue;
    if (!/^[A-Za-z0-9]/.test(name) || !/[A-Za-z]/.test(name)) continue;
    if (/[<>\\]/.test(name)) continue;
    if (windows.some((w) => w.name === name)) continue;
    const kind = /Table/i.test(cls[0]) ? 'table' : 'graph';
    // A table has columns, not series; only a graph's record carries a legend list.
    const setupEnd = Math.min(bytes.length, i + 39 + TIL_WINDOW_SETUP_SCAN);
    windows.push({
      name,
      kind,
      series: kind === 'graph' ? readWindowSeries(bytes, i + 39, TIL_WINDOW_SERIES_SCAN) : [],
      setup: readWindowSetup(bytes, i + 39, setupEnd, name),
      display: [],
      members: [],
    });
    markers.push(i);
  }
  // Only the first window of a class carries its class name; the rest are written as
  // back-references, so "KDO160D Radiated emissions [V] Notch4/{GUID}" has no class name
  // in front of it. Those are recognised by what follows: a window is immediately
  // followed by its item captions ("Limit", "Emission", "Suspects", …).
  for (const i of guidMarkers) {
    if (windows.length >= TIL_WINDOW_LIMIT) break;
    let start = i - 1;
    while (start >= 0 && bytes[start] >= 0x20 && bytes[start] < 0x7f) start--;
    const raw = decoder.decode(bytes.subarray(start + 1, i));
    if (TIL_WINDOW_CLASS.test(raw)) continue; // already taken by the pass above
    // Drop the record-length byte that precedes a caption ("K" in the example above).
    const name = raw.slice(1).trim();
    if (name.length < 3 || name.length > 70) continue;
    if (!/^[A-Za-z0-9]/.test(name) || !/[A-Za-z]/.test(name)) continue;
    if (/[<>\\/{]/.test(name)) continue;
    // A window caption is a phrase ("DO160D Radiated emissions [V] Notch1"); data objects
    // in these documents are underscore names ("lim_DO160D_catH", "Max_Limit").
    if (!name.includes(' ')) continue;
    if (windows.some((w) => w.name === name)) continue;
    if (readWindowSeries(bytes, i + 39, TIL_WINDOW_ITEM_ID_SCAN).length === 0) continue;
    const kind = /^QuickScan|Peaks$|Table/i.test(name) ? 'table' : 'graph';
    const setupEnd = Math.min(bytes.length, i + 39 + TIL_WINDOW_SETUP_SCAN);
    windows.push({
      name,
      kind,
      series: kind === 'graph' ? readWindowSeries(bytes, i + 39, TIL_WINDOW_SERIES_SCAN) : [],
      setup: readWindowSetup(bytes, i + 39, setupEnd, name),
      display: [],
      members: [],
    });
    markers.push(i);
  }
  attachTileSetupBlocks(bytes, windows, markers);
  attachTileDisplayItems(bytes, windows, markers);
  return windows;
}

/**
 * Hands each window its own Graph Setup block.
 *
 * The block lives inside the window's record, at no fixed offset from the caption — the item
 * records above it vary in size — so it is assigned by position: the first block after a
 * window's marker belongs to that window, up to the next window's marker. The two passes above
 * collect windows out of file order (class-carrying records first, then the back-references),
 * which is why the assignment sorts rather than walks.
 */
function attachTileSetupBlocks(bytes: Uint8Array, windows: TILWindow[], markers: number[]): void {
  if (windows.length === 0) return;
  const blocks = findTileSetupBlocks(bytes);
  if (blocks.length === 0) return;
  const order = markers.map((at, idx) => ({ at, idx })).sort((a, b) => a.at - b.at);
  let cursor = 0;
  for (let k = 0; k < order.length; k++) {
    const from = order[k].at;
    const to = k + 1 < order.length ? order[k + 1].at : bytes.length;
    while (cursor < blocks.length && blocks[cursor].at < from) cursor++;
    let scan = cursor;
    let taken: TILWindowSetup | null = null;
    while (scan < blocks.length && blocks[scan].at < to) {
      if (!taken) taken = blocks[scan].setup;
      scan++;
    }
    cursor = scan;
    if (taken) windows[order[k].idx].setup = { ...windows[order[k].idx].setup, ...taken };
  }
}

/**
 * The document's handle table: object handle → object name.
 *
 * TILE numbers every object it creates and writes that numbering into the document once — a
 * run of object names with one u16 handle per entry right behind it. A window's Display Data
 * list refers to its objects by those handles, so this table is what turns a window's
 * selection into names. Two spellings of the same table occur: the newer saves write each
 * entry as `name/{GUID}`, the older ones as the bare name behind a count. Returns an empty
 * map for a document that carries neither.
 */
export function findTileHandleNames(bytes: Uint8Array): Map<number, TILHandleName> {
  const runs = nameRuns(bytes).filter((run) => run.names.length >= TIL_HANDLE_TABLE_MIN);
  // Longest first: the table is the only place dozens of object names stand back to back.
  runs.sort((a, b) => b.names.length - a.names.length);
  for (const run of runs) {
    const handles = readHandleArray(bytes, run.end, run.names.length);
    if (!handles) continue;
    const names = new Map<number, TILHandleName>();
    run.names.forEach((entry, k) => names.set(handles[k], entry));
    return names;
  }
  return new Map();
}

interface NameRun {
  /** Offset of the run's first length byte. */
  start: number;
  /** Offset just past the run's last string. */
  end: number;
  /** The objects the run names, in file order. */
  names: TILHandleName[];
}

/**
 * Every run of back-to-back length-prefixed strings in the file.
 *
 * These strings are everywhere (every object definition, every window caption, every
 * flowchart label is one), but only the handle table writes them with nothing in between.
 * Runs are counted by position, not by content, and a candidate is only believed once a
 * handle array follows it, so the flowchart's labels cannot be mistaken for the table.
 */
function nameRuns(bytes: Uint8Array): NameRun[] {
  const runs: NameRun[] = [];
  const decoder = new TextDecoder('latin1');
  let cur: NameRun | null = null;
  for (let i = 0; i + 8 < bytes.length; i++) {
    const len = bytes[i];
    if (len < 3 || len > 90 || i + 1 + len > bytes.length) continue;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const c = bytes[i + 1 + k];
      if (c < 32 || c > 126) { ok = false; break; }
    }
    if (!ok) continue;
    const name = objectNameOf(decoder.decode(bytes.subarray(i + 1, i + 1 + len)));
    if (name === null) continue;    if (cur && i - cur.end < 6) {
      cur.names.push(name);
      cur.end = i + 1 + len;
    } else {
      cur = { start: i, end: i + 1 + len, names: [name] };
      runs.push(cur);
    }
    i += len;
  }
  return runs;
}

/**
 * The object a table entry stands for.
 *
 * Newer saves suffix every entry with its object's GUID (`raw_peak_B1A_H/{A3CCED01-…}`); that
 * suffix identifies the object across the document and is read out here. A name has to look
 * like one of the document's data objects — an identifier, not a sentence — which is what keeps
 * window captions out.
 */
function objectNameOf(text: string): TILHandleName | null {
  const guid = /\{([0-9A-Fa-f-]{36})\}$/.exec(text);
  const name = (guid ? text.slice(0, guid.index) : text).replace(/\/$/, '').trim();
  if (name.length < 2 || name.length > 60) return null;
  if (!/^[A-Za-z0-9]/.test(name) || !/[A-Za-z]/.test(name)) return null;
  if (!/^[A-Za-z0-9_.\-/ ]+$/.test(name)) return null;
  return { name, guid: guid ? guid[1] : null };
}

/**
 * The handle that follows each name of a table.
 *
 * The array starts a few bytes past the last name (a count word, or the record's tail), so its
 * start is found by what a handle array has to look like: one distinct, plausible handle per
 * name. A misaligned read — the same bytes shifted by one — reads thousands, or repeats.
 */
function readHandleArray(bytes: Uint8Array, from: number, count: number): number[] | null {
  for (let at = from; at <= from + 8 && at + 2 * count <= bytes.length; at++) {
    const handles: number[] = [];
    const seen = new Set<number>();
    let ok = true;
    for (let k = 0; k < count; k++) {
      const value = bytes[at + 2 * k] | (bytes[at + 2 * k + 1] << 8);
      if (value < 1 || value > TIL_HANDLE_MAX || seen.has(value)) { ok = false; break; }
      seen.add(value);
      handles.push(value);
    }
    if (ok) return handles;
  }
  return null;
}

/**
 * The Display Data entries inside one window's record.
 *
 * A window's selection is written between its caption and the next window: the entries in
 * dialog order, the first one carrying the entry class name (later lists are back-references
 * and start straight at a tagged entry). Only a run of entries is taken — a stray tag inside
 * the same record is not a selection — and the run must reach two entries, or be backed by the
 * class-carrying first entry of a document's first list.
 */
export function readWindowDisplayItems(
  bytes: Uint8Array,
  from: number,
  to: number,
  handles: Map<number, TILHandleName>,
): TILDisplayItem[] {
  const head = indexOfAscii(bytes, TIL_DISPLAY_ITEM_CLASS, from, to);
  const tagged: number[] = [];
  for (let i = from; i + 8 < to; i++) {
    if (bytes[i + 1] !== TIL_DISPLAY_ENTRY_BYTES[0]) continue;
    let tag = true;
    for (let k = 1; k < TIL_DISPLAY_ENTRY_BYTES.length; k++) {
      if (bytes[i + 1 + k] !== TIL_DISPLAY_ENTRY_BYTES[k]) { tag = false; break; }
    }
    if (tag) tagged.push(i);
  }
  const run = longestEntryRun(tagged, head >= 0);
  const items: TILDisplayItem[] = [];
  if (head >= 0 && (run.length === 0 || head < run[0])) {
    // The first entry of a document's first list carries the class name, so its fields sit
    // behind it; it stores no handle, but its description still names what it draws.
    items.push({
      handle: null,
      label: readDisplayLabel(bytes, head + TIL_DISPLAY_ITEM_CLASS.length, run.length > 0 ? run[0] : to),
      name: null,
    });
  }
  for (let k = 0; k < run.length; k++) {
    const at = run[k];
    const end = k + 1 < run.length
      ? run[k + 1]
      : Math.min(to, at + TIL_DISPLAY_ENTRY_BASE_BYTES + 1 + TIL_DISPLAY_LABEL_MAX);
    const handle = bytes[at + 6] | (bytes[at + 7] << 8);
    const object = handles.get(handle) ?? null;
    items.push({
      handle,
      label: readDisplayLabel(bytes, at + 8, end),
      name: object ? object.name : null,
      ...(object && object.guid ? { guid: object.guid } : {}),
    });
  }
  return items;
}

/** The longest run of entries one display entry apart. */
function longestEntryRun(tagged: number[], hasHead: boolean): number[] {
  let best: number[] = [];
  let cur: number[] = [];
  for (const at of tagged) {
    if (cur.length > 0 && at - cur[cur.length - 1] <= TIL_DISPLAY_ENTRY_MAX_GAP
        && at - cur[cur.length - 1] >= TIL_DISPLAY_ENTRY_MIN_GAP) {
      cur.push(at);
    } else {
      cur = [at];
    }
    if (cur.length > best.length) best = cur.slice();
  }
  if (best.length >= 2) return best;
  return best.length === 1 && hasHead ? best : [];
}

/**
 * An entry's description — the "1st Desc" TILE's Display Data dialog shows for it.
 *
 * It is a 1-byte-length-prefixed string sitting behind the entry's fields and in front of the
 * column width, so a candidate is taken only when a plausible width follows it. Most entries
 * have none: their description is blank, and an empty answer is the right one.
 */
function readDisplayLabel(bytes: Uint8Array, from: number, to: number): string | null {
  const decoder = new TextDecoder('latin1');
  for (let pos = Math.max(1, from); pos + 6 < to; pos++) {
    const len = bytes[pos];
    if (len < 1 || len > TIL_DISPLAY_LABEL_MAX || pos + 1 + len + 4 > to) continue;
    if (bytes[pos - 1] !== 0) continue;
    let ok = true;
    for (let k = 0; k < len; k++) {
      const c = bytes[pos + 1 + k];
      if (c < 32 || c > 126) { ok = false; break; }
    }
    if (!ok) continue;
    const text = decoder.decode(bytes.subarray(pos + 1, pos + 1 + len));
    if (text.includes('{') || text.trim().length === 0) continue;
    const width = bytes[pos + 1 + len] | (bytes[pos + 2 + len] << 8)
      | (bytes[pos + 3 + len] << 16) | (bytes[pos + 4 + len] << 24);
    if (width > 1000) continue;
    return text;
  }
  return null;
}

/** Index of an ASCII string in `[from, to)`, or -1. */
function indexOfAscii(bytes: Uint8Array, text: string, from: number, to: number): number {
  const last = Math.min(to, bytes.length) - text.length;
  for (let i = Math.max(0, from); i <= last; i++) {
    let match = true;
    for (let k = 0; k < text.length; k++) {
      if (bytes[i + k] !== text.charCodeAt(k)) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}

/**
 * Hands each window its own Display Data list.
 *
 * A window's list sits between its own record and the next object the file writes — the
 * records of the windows a document opens hold further objects (its Save Output window, its
 * text boxes, its flow chart), each with a caption and GUID of its own, so the search stops at
 * the next marker rather than at the next *window*. The two passes that collect windows do not
 * walk the file in order, which is why the assignment sorts by marker.
 */
function attachTileDisplayItems(bytes: Uint8Array, windows: TILWindow[], markers: number[]): void {
  if (windows.length === 0) return;
  const handles = findTileHandleNames(bytes);
  const order = markers.map((at, idx) => ({ at, idx })).sort((a, b) => a.at - b.at);
  for (const { at, idx } of order) {
    const from = at + 39;
    const to = nextMarkerStart(bytes, from, bytes.length - from);
    const display = readWindowDisplayItems(bytes, from, to, handles);
    const window = windows[idx];
    window.display = display;
    const members: string[] = [];
    for (const item of display) {
      if (item.name && !members.includes(item.name)) members.push(item.name);
    }
    window.members = members;
  }
}

/**
 * Points each window's Display Data list at the objects this parse actually produced.
 *
 * The document's handle table labels an object with the name the user sees in TILE, and that
 * label can drift from the name the object's own record carries (`lim_DO160_catH` against
 * `lim_DO160D_catH` in the owner's DO160D file — same GUID, renamed table entry). The GUID is
 * the identity both spellings share, so where it matches, the entry takes the object's own
 * name and a window's `members` can be matched against `objects` by name alone.
 */
function resolveWindowMembers(objects: TILObject[], windows: TILWindow[]): void {
  if (windows.length === 0 || objects.length === 0) return;
  const byGuid = new Map<string, string>();
  for (const object of objects) {
    if (object.guid) byGuid.set(object.guid, object.name);
  }
  for (const window of windows) {
    for (const item of window.display) {
      if (!item.guid) continue;
      const name = byGuid.get(item.guid);
      if (name) item.name = name;
    }
    // A window whose limit entry names no object this file resolves still draws a limit line,
    // and the file's own objects carry the caption's dB marker: the DO160D windows list `Limit`
    // and `Limit -2dB` while the document holds `lim_DO160_CatH_QTP` and
    // `lim_DO160_CatH_QTP-2dB` (the pair TILE's Display Data dialog shows selected for them).
    // Naming them is a match on the file's own vocabulary, so it is only made when it is
    // unambiguous: one object carrying the marker, and the plain caption's partner among them.
    const limits = objects.filter((o) => o.type === 'limit');
    const markerOf = (label: string): string | null => {
      const m = /^limit\s*-\s*(\d+(?:\.\d+)?)\s*db$/i.exec(String(label || '').trim());
      return m ? '-' + m[1] + 'dB' : null;
    };
    for (const item of window.display) {
      const marker = item.name ? null : markerOf(item.label || '');
      if (!marker) continue;
      const hits = limits.filter((o) => o.name.toLowerCase().endsWith(marker.toLowerCase()));
      if (hits.length === 1) {
        item.name = hits[0].name;
        window.limitNamesByCaption = true;
      }
    }
    // A detector series can carry a transient handle the document's table leaves out — the
    // CE fixture writes "Peak det" on handle 5 while the actual sweep is cal_quickscan_pk.
    // When the entry's label names a detector and the file holds the calibrated sweep for
    // it, that is what the graph draws; naming it here keeps the window's membership (and
    // the preview's "curves this graph names" sentence) honest.
    const detectorPattern = (label: string): RegExp | null => {
      const text = String(label || '').trim().toLowerCase();
      if (/^(peak|pk)(\s*det(ector)?)?$/.test(text)) return /^cal_(quickscan_?pk|detailscan_peak)$/i;
      if (/^(avg|average)(\s*det(ector)?)?$/.test(text)) return /^cal_(quickscan_?av(g)?|detailscan_avg)$/i;
      if (/^(qp|quasi-?peak)(\s*det(ector)?)?$/.test(text)) return /^cal_detailscan_qp$/i;
      return null;
    };
    for (const item of window.display) {
      if (item.name) continue;
      const pattern = detectorPattern(item.label || '');
      if (!pattern) continue;
      const hit = objects.find((o) => o.type === 'trace' && o.pointCount > 0 && pattern.test(o.name));
      if (hit) item.name = hit.name;
    }
    for (const item of window.display) {
      if (item.name || !/^limit$/i.test(String(item.label || '').trim())) continue;
      const partner = window.display.find(
        (o) => o !== item && o.name && /-\s*\d+(?:\.\d+)?\s*db$/i.test(String(o.name)),
      );
      if (!partner || !partner.name) continue;
      const base = String(partner.name).replace(/-\s*\d+(?:\.\d+)?\s*db$/i, '');
      const hit = limits.find((o) => o.name === base);
      if (hit) {
        item.name = hit.name;
        window.limitNamesByCaption = true;
      }
    }
    const members: string[] = [];
    for (const item of window.display) {
      if (item.name && !members.includes(item.name)) members.push(item.name);
    }
    window.members = members;
  }
}

/** Captions of the graph and table windows the document opens, in file order. */
export function extractTILWindowTitles(bytes: Uint8Array): string[] {
  const decoder = new TextDecoder('latin1');
  const titles: string[] = [];
  for (const i of findGuidMarkerPositions(bytes)) {
    if (titles.length >= TIL_WINDOW_LIMIT) break;
    // The class name is the outermost printable run ending at the marker; the length
    // byte in front of the caption is printable too, so it can only be skipped, not
    // detected.
    let start = i - 1;
    while (start >= 0 && bytes[start] >= 0x20 && bytes[start] < 0x7f) start--;
    const raw = decoder.decode(bytes.subarray(start + 1, i));
    const cls = TIL_WINDOW_CLASS.exec(raw);
    if (!cls) continue;
    const caption = raw.slice(cls[0].length + 1).trim();
    if (caption.length < 3 || caption.length > 70) continue;
    if (!/^[A-Za-z0-9]/.test(caption) || !/[A-Za-z]/.test(caption)) continue;
    if (/[<>\\]/.test(caption)) continue;
    if (!titles.includes(caption)) titles.push(caption);
  }
  return titles;
}

// --- The date and time the test was performed -------------------------------------
// Every data object TILE writes carries a timestamp: the four bytes `0a 00 00 80`
// (the tag 0x8000000a) followed by a 64-bit little-endian Unix time whose high half is
// zero. The first stamp in the document is the profile's own session date, which is the
// date TILE prints in the document — the owner's DO160D file stamps 2026-06-04 08:32:50
// UTC there and TILE shows "10:32:50 AM, Thursday, June 04, 2026" (local), matching the
// screenshot the file stores of itself. Correction-factor and limit objects were stamped
// when they were loaded, so their stamps predate the sweeps; the session stamp is the one
// the run should be filed under, and the import date is not.
//
// The tag only appears for dates: no other 0x8000000a record exists in the sampled files.
// The value is checked against a sane Unix range so byte noise cannot pass for a date.
const TIL_DATE_TAG = [0x0a, 0x00, 0x00, 0x80] as const;
const TIL_DATE_MIN = 946684800; // 2000-01-01T00:00:00Z
const TIL_DATE_MAX = 4102444800; // 2100-01-01T00:00:00Z

/** ISO date-time of the first object stamp — when the profile's test session ran. */
export function extractTILProfileDate(bytes: Uint8Array): string | null {
  for (let i = 0; i + 12 <= bytes.length; i++) {
    if (bytes[i] !== TIL_DATE_TAG[0] || bytes[i + 1] !== TIL_DATE_TAG[1]
      || bytes[i + 2] !== TIL_DATE_TAG[2] || bytes[i + 3] !== TIL_DATE_TAG[3]) continue;
    // The seconds are a 64-bit value whose upper half every sampled record leaves zero.
    if (bytes[i + 8] !== 0 || bytes[i + 9] !== 0 || bytes[i + 10] !== 0 || bytes[i + 11] !== 0) continue;
    const seconds = (bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24)) >>> 0;
    if (seconds < TIL_DATE_MIN || seconds > TIL_DATE_MAX) continue;
    return new Date(seconds * 1000).toISOString();
  }
  return null;
}

/**
 * Every distinct date stamp the document carries, oldest first.
 *
 * The first stamp is the profile's own, but a profile that is reused for a later session
 * keeps that older stamp: the 2026-11-13 sweeps of the owner's "07" folder are written into
 * a profile whose first stamp is 2026-10-26 (the previous campaign), while the stamps on the
 * sweep objects carry 13 Nov. The importer keeps the first stamp as the profile date; the
 * Import Workspace offers the latest day's stamps as a correction, since only the operator
 * knows which session the files are.
 */
export function extractTILDateStamps(bytes: Uint8Array): string[] {
  const seen = new Set<number>();
  let i = 0;
  for (;;) {
    // The tag's first byte is found with the engine's byte scan; the other three are checked here.
    i = bytes.indexOf(TIL_DATE_TAG[0], i);
    if (i === -1 || i + 12 > bytes.length) break;
    if (bytes[i + 1] !== TIL_DATE_TAG[1] || bytes[i + 2] !== TIL_DATE_TAG[2]
      || bytes[i + 3] !== TIL_DATE_TAG[3]
      || bytes[i + 8] !== 0 || bytes[i + 9] !== 0 || bytes[i + 10] !== 0 || bytes[i + 11] !== 0) {
      i++;
      continue;
    }
    const seconds = (bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24)) >>> 0;
    if (seconds < TIL_DATE_MIN || seconds > TIL_DATE_MAX) {
      i++;
      continue;
    }
    seen.add(seconds);
    i++;
  }
  return Array.from(seen).sort((a, b) => a - b).map((seconds) => new Date(seconds * 1000).toISOString());
}

/** Extract report-metadata suggestions from a TIL buffer. */
export function extractTILMetaCandidates(bytes: Uint8Array): TILMetaCandidate[] {
  const candidates: TILMetaCandidate[] = [];
  const addFrom = (pairs: Array<{ label: string; value: string }>, sourceTag: string) => {
    for (const p of pairs) {
      const targetKey = mapTILMetaLabel(p.label);
      // EUT and Client objects can both define a field with the same caption, so
      // tag unmapped (custom) fields with their source object to keep them distinct.
      const label = targetKey ? p.label : `${p.label} (${sourceTag})`;
      candidates.push({ label, value: p.value, targetKey });
    }
  };
  addFrom(extractTILObjectFieldPairs(bytes, 'CEUTObject', 10), 'EUT');
  addFrom(extractTILObjectFieldPairs(bytes, 'CClientObject', 11), 'Client');
  return candidates;
}

/** Parse a .TIL byte buffer into detected data objects + optional PNG + metadata. */
export function parseTILBinary(bytes: Uint8Array): TILParseResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let pos = 0;

  if (bytes[0] !== 0x54 || bytes[1] !== 0x49 || bytes[2] !== 0x4c || bytes[3] !== 0x45) {
    throw new Error('Not a valid TIL file (missing TILE magic)');
  }
  pos += 4;
  pos += 1; // null after magic
  const verLen = bytes[pos];
  pos += 1;
  pos += verLen; // skip version bytes
  pos += 1; // null after version
  pos += 4; // pngWidth  (LE uint32, unused)
  pos += 4; // pngHeight (LE uint32, unused)
  const pngSize = view.getUint32(pos, true);
  pos += 4;

  // URL.createObjectURL is browser-only; feature-detect for the Node test env.
  let pngUrl: string | null = null;
  if (pngSize > 0 && pos + pngSize <= bytes.length) {
    if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const pngBlob = new Blob([bytes.slice(pos, pos + pngSize)], { type: 'image/png' });
      pngUrl = URL.createObjectURL(pngBlob);
    }
  }
  pos += pngSize;

  const fileLen = bytes.length;
  const detectedObjects = new Map<
    string,
    { name: string; cleanName: string; markerIdx: number; type: TILObjectType; guid: string }
  >();

  for (let i = 0; i < fileLen - 39; i++) {
    if (bytes[i] === 0x2f && bytes[i + 1] === 0x7b) {
      // '/{'
      if (bytes[i + 38] === 0x7d) {
        // '}'
        let isGuid = true;
        for (let j = i + 2; j < i + 38; j++) {
          const c = bytes[j];
          const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45;
          if (!ok) {
            isGuid = false;
            break;
          }
        }
        if (isGuid) {
          let nameStart = i - 1;
          while (nameStart >= 0) {
            const c = bytes[nameStart];
            const ok =
              (c >= 48 && c <= 57) ||
              (c >= 65 && c <= 90) ||
              (c >= 97 && c <= 122) ||
              c === 95 ||
              c === 45 ||
              c === 46 ||
              c === 47;
            if (!ok) {
              nameStart++;
              break;
            }
            nameStart--;
          }
          if (nameStart < 0) nameStart = 0;
          // Skip if the byte before the name is printable ASCII — the name is a suffix
          // of a longer space-separated label (e.g. "POL check B1_H"). One printable byte is
          // not a label though: the record's own Pascal length prefix can be printable too
          // ('=' = 0x3D for a 61-byte "name/{GUID}"), and rejecting it is how
          // `lim_DO160_CatH_QTP-2dB` — a limit line the owner's window draws — stayed out of
          // the file's object list entirely.
          if (
            nameStart > 0 &&
            bytes[nameStart - 1] >= 0x20 &&
            bytes[nameStart - 1] < 0x7f &&
            bytes[nameStart - 1] !== i + 39 - nameStart
          ) continue;
          if (nameStart < i) {
            const decoder = new TextDecoder();
            const rawObjName = decoder.decode(bytes.slice(nameStart, i));
            // Strip internal Tile prefix chars ("4raw_quickscan" -> "raw_quickscan")
            // then a leading "Class<Name><digit>" wrapper ("CNDataObject1cf_cable_1"
            // -> "cf_cable_1").
            const objName = rawObjName.replace(/^[^a-zA-Z]+/, '').replace(/^[A-Z][a-zA-Z]+\d+/, '');

            let type: TILObjectType = 'other';
            const lower = objName.toLowerCase();
            if (lower.startsWith('cf_') || lower.startsWith('ccf_') || lower.includes('cable') || lower.includes('ant')) {
              type = 'cf';
            } else if (lower.startsWith('lim_') || lower.includes('limit') || lower.includes('margin')) {
              type = 'limit';
            } else if (
              lower.startsWith('cal_') ||
              lower.startsWith('raw_') ||
              lower.startsWith('max_') ||
              lower.includes('trace') ||
              lower.includes('scan') ||
              lower.includes('meas') ||
              lower.includes('peak')
            ) {
              type = 'trace';
            }

            const skipNames = new Set([
              'test', 'Menu', 'Info', 'Operator', 'conditions', 'Output', 'Measure',
              'Sweep', 'SA', 'Clear', 'Scan', 'Speed', 'elements', 'Finished',
              'custom', 'testing', 'range', 'data', '',
            ]);

            const lowerClean = objName.toLowerCase();
            if (
              objName &&
              objName.includes('_') &&
              !skipNames.has(objName) &&
              !lowerClean.startsWith('clear') &&
              !lowerClean.startsWith('done') &&
              !lowerClean.startsWith('meas_') &&
              !rawObjName.includes('{') &&
              !rawObjName.startsWith('.') &&
              !detectedObjects.has(rawObjName)
            ) {
              // The GUID that follows the name is the object's identity for the document; a
              // window's Display Data list names its objects by handle, and the handle table
              // names them by GUID, so this is what ties a window's selection to the object.
              const guid = decoder.decode(bytes.slice(i + 2, i + 38));
              detectedObjects.set(rawObjName, { name: rawObjName, cleanName: objName, markerIdx: nameStart, type, guid });
            }
          }
        }
      }
    }
  }

  const definitionMarkers = Array.from(detectedObjects.values()).map((o) => o.markerIdx);
  definitionMarkers.sort((a, b) => a - b);

  const objects: TILObject[] = [];
  for (const obj of detectedObjects.values()) {
    const { markerIdx, name: searchName, cleanName, type: objType, guid } = obj;

    let idx = markerIdx + searchName.length;
    while (idx < fileLen && bytes[idx] >= 32 && bytes[idx] < 127) idx++;

    let nextMarkerIdx = fileLen;
    for (const dm of definitionMarkers) {
      if (dm > markerIdx) {
        nextMarkerIdx = dm;
        break;
      }
    }

    let dataStart = idx;
    while (dataStart < fileLen && bytes[dataStart] === 0) dataStart++;

    // A conducted quickscan object is ~800 kB (50 000 interleaved doubles); the old 500 kB
    // ceiling cut it off around 18 MHz even after the read cap was raised. Bound the search
    // by the next object, with a ceiling large enough for a full 150 kHz–30 MHz sweep.
    const searchEnd = Math.min(dataStart + 2_000_000, nextMarkerIdx);
    const byteLen = searchEnd - dataStart;

    let result: ExtractResult | null = null;
    if (byteLen > 0) result = extractFloatArrayAbsolute(bytes, view, dataStart, byteLen, objType);
    // A limit line stored as its staircase anchors nowhere under the strict scan (its breakpoints
    // repeat), and a record can also hand the strict scan a short false positive a few bytes past
    // the real table. Both readings are taken and the longer one wins; a tie keeps the strict
    // reading, which is what every sampled object and every already-working limit keeps using.
    if (objType === 'limit' && byteLen > 0) {
      const staircase = extractFloatArrayAbsolute(bytes, view, dataStart, byteLen, objType, true);
      const staircasePoints = staircase && staircase.data ? staircase.data.length : 0;
      const strictPoints = result && result.data ? result.data.length : 0;
      if (staircasePoints > strictPoints) result = staircase;
    }

    // Matches the runtime: an object is listed even with no usable data (data:[]),
    // and real data must be at least 4 points to count.
    let data: ExtractResult['data'] = result && result.data && result.data.length >= 4 ? result.data : [];

    // Preset standard-limit templates (DO-160/CISPR/etc. picked from Tile's built-in
    // library) don't store a packed double array at all — fall back to the
    // text-label BandItem layout when the normal scan found nothing usable.
    if (objType === 'limit' && data.length < 4) {
      const bandItemPoints = extractBandItemLimitPoints(bytes, dataStart, searchEnd);
      if (bandItemPoints.length >= 4) data = bandItemPoints;
    }

    objects.push({
      name: cleanName,
      type: objType,
      guid,
      byteOffset: markerIdx,
      dataStart,
      data,
      pointCount: data.length,
      // The object's own text fields live inside its record — from just past the
      // 39-byte "/{GUID}" suffix up to where the next object's definition begins.
      ...(() => {
        const afterGuid = markerIdx + searchName.length + 39;
        const text = readObjectTextFields(bytes, afterGuid, nextMarkerIdx, [cleanName, searchName]);
        return {
          spec: text.spec,
          sourcePath: text.path,
          note: text.note,
          origin: objectOrigin(objType, text),
        };
      })(),
    });
  }

  objects.sort((a, b) => a.name.localeCompare(b.name));

  // A conducted file usually references its limit table instead of storing it: TILE keeps
  // the pack's .dat path ("CISPR11 CE - QP limit - AC pwr - Class B Group 1.dat") and the
  // object arrives with no points. Fill those from the app's own copy of the mains-port
  // limits, and say in the object's note that the points are the standard's, not the
  // file's — the preview, peak table and report then have a line to judge against.
  for (const object of objects) {
    if (object.type !== 'limit') continue;
    const resolved = resolveConductedLimit(
      [object.name, object.spec, object.note].filter(Boolean).join(' '),
    );
    if (!resolved) continue;
    // The label is useful even when the file does embed the table (this CE fixture does,
    // in Hz): "limit_qp" is an internal name, the standard's is what the report should show.
    object.label = resolved.label;
    if (object.pointCount >= 4) {
      object.dataSource = 'file';
      continue;
    }
    object.data = resolved.points.map((p) => ({ x: p.f, y: p.v }));
    object.pointCount = object.data.length;
    object.dataSource = 'standard';
    object.note = [object.note, 'Standard table: ' + resolved.label + ' — points are not stored in the file.']
      .filter(Boolean)
      .join(' ');
  }

  // A detector sweep's internal name is not what the legend or the report should say.
  // Only the calibrated quickscan/detailscan objects get a label; raw_* stays its own name
  // so an uncorrected sweep is never mistaken for the corrected one.
  for (const object of objects) {
    if (object.type !== 'trace' || object.label) continue;
    const name = object.name;
    if (!/^cal_/i.test(name)) continue;
    if (/quickscan_?pk$/i.test(name) || /detailscan_peak$/i.test(name)) object.label = 'Peak detector';
    else if (/quickscan_?av(g)?$/i.test(name) || /detailscan_avg$/i.test(name)) object.label = 'Average detector';
    else if (/detailscan_qp$/i.test(name)) object.label = 'QP detector';
  }

  let metaCandidates: TILMetaCandidate[] = [];
  try {
    metaCandidates = extractTILMetaCandidates(bytes);
  } catch {
    // Non-fatal: metadata extraction is best-effort.
  }

  let documentTitle: string | null = null;
  let windows: string[] = [];
  let graphs: TILWindow[] = [];
  let profileDate: string | null = null;
  let dateStamps: string[] = [];
  try {
    documentTitle = extractTILDocumentTitle(bytes);
    windows = extractTILWindowTitles(bytes);
    graphs = extractTILGraphs(bytes);
    resolveWindowMembers(objects, graphs);
    profileDate = extractTILProfileDate(bytes);
    dateStamps = extractTILDateStamps(bytes);
  } catch {
    // Non-fatal: identity extraction is best-effort, like the metadata above.
  }

  const category = detectTILEmissionCategory({ documentTitle, windows, graphs, objects });

  return { objects, category, pngUrl, metaCandidates, documentTitle, windows, graphs, profileDate, dateStamps };
}

/** Classify one parsed TIL result for the multi-file batch-import summary dialog. */
export function summarizeTILBatchFile(result: {
  error?: string | null;
  objects?: TILObject[];
}):
  | { status: 'error'; message: string }
  | { status: 'empty'; message: string }
  | { status: 'ok'; counts: Record<TILObjectType, number>; total: number } {
  if (result.error) return { status: 'error', message: result.error };
  const dataObjects = (result.objects || []).filter((o) => o.data && o.data.length > 0);
  if (dataObjects.length === 0) return { status: 'empty', message: 'No importable data found' };
  const counts: Record<TILObjectType, number> = { trace: 0, limit: 0, cf: 0, other: 0 };
  dataObjects.forEach((o) => {
    counts[o.type in counts ? o.type : 'other']++;
  });
  return { status: 'ok', counts, total: dataObjects.length };
}
