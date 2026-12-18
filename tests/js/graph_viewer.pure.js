'use strict';

// Pure functions extracted verbatim from graph_viewer.html for unit testing.
// DOM-bound code, Web Worker messaging, Chart.js, and browser-only APIs are
// deliberately excluded — those require an integration/e2e test harness.

// ─── Worker-scope functions ────────────────────────────────────────────────────
// These live inside the embedded Worker string in graph_viewer.html and are
// reproduced here character-for-character so tests exercise the same logic.

function locateXIndex(freqs, targetX) {
    let low = 0, high = freqs.length - 1;
    while (low <= high) {
        let mid = (low + high) >> 1;
        if (freqs[mid] === targetX) return mid;
        else if (freqs[mid] < targetX) low = mid + 1;
        else high = mid - 1;
    }
    return low;
}

function getViewportSample(freqs, amps, xMin, xMax, targetPoints) {
    if (!freqs || freqs.length === 0) return [];
    let idxStart = Math.max(0, locateXIndex(freqs, xMin) - 1);
    let idxEnd = Math.min(freqs.length - 1, locateXIndex(freqs, xMax) + 1);
    let count = idxEnd - idxStart + 1;

    if (count <= targetPoints) {
        const result = [];
        for (let i = idxStart; i <= idxEnd; i++) {
            result.push({ x: freqs[i], y: amps[i] });
        }
        return result;
    }

    // Bucket edges uniform in log10(f) = uniform in SCREEN width on the log x-axis
    // (index-space chunking sized buckets by point count, starving the low end).
    const fLo = freqs[idxStart];
    const fHi = freqs[idxEnd];
    const logLo = Math.log10(fLo);
    const logHi = Math.log10(fHi);
    const useLog = fLo > 0 && isFinite(logLo) && isFinite(logHi) && (logHi - logLo) > 1e-9;
    const chunkSize = useLog ? (logHi - logLo) / targetPoints : count / targetPoints;
    const maxBucket = targetPoints - 1;
    // Hard cap on returned points; bounds pathological (non-monotonic / NaN) input.
    const maxPoints = targetPoints * 2 + 6;
    const maxBucketPoints = maxPoints - 1; // leaves room for the trailing endpoint

    const downsampled = [];
    downsampled.push({ x: fLo, y: amps[idxStart] });

    let bucket = -1;
    let minIdx = -1;
    let maxIdx = -1;
    const flushBucket = () => {
        if (minIdx < 0) return;
        if (downsampled.length + 2 > maxBucketPoints) {
            minIdx = -1;
            maxIdx = -1;
            return;
        }
        if (freqs[minIdx] < freqs[maxIdx]) {
            downsampled.push({ x: freqs[minIdx], y: amps[minIdx] }, { x: freqs[maxIdx], y: amps[maxIdx] });
        } else {
            downsampled.push({ x: freqs[maxIdx], y: amps[maxIdx] }, { x: freqs[minIdx], y: amps[minIdx] });
        }
        minIdx = -1;
        maxIdx = -1;
    };

    for (let i = idxStart; i <= idxEnd; i++) {
        let b = useLog
            ? Math.floor((Math.log10(freqs[i]) - logLo) / chunkSize)
            : Math.floor((i - idxStart) / chunkSize);
        if (!(b >= 0)) b = 0;
        else if (b > maxBucket) b = maxBucket;

        if (b !== bucket) {
            flushBucket();
            bucket = b;
            if (downsampled.length >= maxBucketPoints) break;
            minIdx = i;
            maxIdx = i;
        } else {
            if (amps[i] < amps[minIdx]) minIdx = i;
            if (amps[i] > amps[maxIdx]) maxIdx = i;
        }
    }
    if (downsampled.length < maxBucketPoints) flushBucket();

    downsampled.push({ x: fHi, y: amps[idxEnd] });
    return downsampled;
}

// Shared between Worker and main scope.
function logInterpolate(f, f1, v1, f2, v2) {
    if (Math.abs(f2 - f1) < 1e-6) return Math.max(v1, v2);
    return v1 + (v2 - v1) * (Math.log10(f) - Math.log10(f1)) / (Math.log10(f2) - Math.log10(f1));
}

// Inline DO-160 table as used inside the Worker's calculatePeaksForTrace.
const WORKER_DO160_PTS = [
    {f:0.15,v:45.1},{f:2.0,v:40.0},{f:2.000001,v:30.0},{f:25.0,v:25.0},{f:25.000001,v:25.0},
    {f:30.0,v:26.3},{f:30.000001,v:36.3},{f:108.0,v:45.1},{f:108.000001,v:25.0},{f:152.0,v:27.0},
    {f:152.000001,v:47.515},{f:320.0,v:52.677},{f:320.000001,v:37.7},{f:340.0,v:38.1},
    {f:340.000001,v:53.097},{f:960.0,v:60.294},{f:960.000001,v:45.3},{f:1215.0,v:47.0},
    {f:1215.000001,v:61.927},{f:1525.0,v:63.503},{f:1525.000001,v:48.5},{f:1680.0,v:49.2},
    {f:1680.000001,v:64.174},{f:5020.0,v:71.764},{f:5020.000001,v:56.8},{f:5100.0,v:56.9},
    {f:5100.000001,v:71.873},{f:6000.0,v:73.0}
];

function calculatePeaksForTrace(trace, activeLimitKeys) {
    const freqs = trace.freqs;
    const amps = trace.amps;
    const peaks = [];
    const neighborhood = 40;

    // Sliding-window maximum (see app/src/core/peaks.ts): a monotonic index deque
    // replaces the per-candidate scan of the 81 surrounding samples.
    const dqMask = 127; // ring of 128 slots (≥ 2 * neighborhood + 1)
    let deque = null, dqVal = null;
    let dqHead = 0, dqCount = 0, dqRight = -1;

    for (let i = neighborhood; i < freqs.length - neighborhood; i++) {
        let ampVal = amps[i];
        let freqVal = freqs[i];

        let safestLimit = Infinity;
        activeLimitKeys.forEach(k => {
            let limitVal = Infinity;
            if (k.includes('cispr11-a-3m')) limitVal = (freqVal <= 230) ? 50 : 57;
            else if (k.includes('cispr11-b-3m')) limitVal = (freqVal <= 230) ? 40 : 47;
            else if (k.includes('do160')) {
                const pts = WORKER_DO160_PTS;
                if (freqVal >= pts[0].f && freqVal <= pts[pts.length - 1].f) {
                    for (let j = 0; j < pts.length - 1; j++) {
                        if (freqVal >= pts[j].f && freqVal <= pts[j+1].f) {
                            limitVal = logInterpolate(freqVal, pts[j].f, pts[j].v, pts[j+1].f, pts[j+1].v);
                            break;
                        }
                    }
                }
            }
            if (limitVal < safestLimit) safestLimit = limitVal;
        });

        if (ampVal > safestLimit) {
            if (amps[i - 1] > ampVal || amps[i + 1] > ampVal) continue;
            if (deque === null) {
                deque = new Int32Array(dqMask + 1);
                dqVal = new Float64Array(dqMask + 1);
            }
            const winHi = i + neighborhood;
            while (dqRight < winHi) {
                dqRight++;
                const raw = amps[dqRight];
                const v = raw === raw ? raw : -Infinity;
                while (dqCount > 0 && dqVal[(dqHead + dqCount - 1) & dqMask] <= v) dqCount--;
                deque[(dqHead + dqCount) & dqMask] = dqRight;
                dqVal[(dqHead + dqCount) & dqMask] = v;
                dqCount++;
                const winLo = dqRight - 2 * neighborhood;
                while (dqCount > 0 && deque[dqHead] < winLo) {
                    dqHead = (dqHead + 1) & dqMask;
                    dqCount--;
                }
            }
            if (dqVal[dqHead] <= ampVal) {
                peaks.push({ trace: trace.id, freq: freqVal, amp: ampVal, limitVal: safestLimit, margin: ampVal - safestLimit });
                i += neighborhood;
            }
        }
    }
    return peaks;
}

// ─── Main-scope functions ──────────────────────────────────────────────────────

const CUSTOM_DO160_LIMITS = [
    { f: 0.15, v: 45.1 }, { f: 2.0, v: 40.0 }, { f: 2.000001, v: 30.0 }, { f: 25.0, v: 25.0 }, { f: 25.000001, v: 25.0 },
    { f: 30.0, v: 26.3 }, { f: 30.000001, v: 36.3 }, { f: 108.0, v: 45.1 }, { f: 108.000001, v: 25.0 }, { f: 152.0, v: 27.0 },
    { f: 152.000001, v: 47.515 }, { f: 320.0, v: 52.677 }, { f: 320.000001, v: 37.7 }, { f: 340.0, v: 38.1 },
    { f: 340.000001, v: 53.097 }, { f: 960.0, v: 60.294 }, { f: 960.000001, v: 45.3 }, { f: 1215.0, v: 47.0 },
    { f: 1215.000001, v: 61.927 }, { f: 1525.0, v: 63.503 }, { f: 1525.000001, v: 48.5 }, { f: 1680.0, v: 49.2 },
    { f: 1680.000001, v: 64.174 }, { f: 5020.0, v: 71.764 }, { f: 5020.0, v: 56.8 }, { f: 5100.0, v: 56.9 },
    { f: 5100.000001, v: 71.873 }, { f: 6000.0, v: 73.0 }
];

function getLimitAtFreq(key, freq) {
    if (key.includes('cispr11-a-3m')) return (freq <= 230) ? 50 : 57;
    if (key.includes('cispr11-b-3m')) return (freq <= 230) ? 40 : 47;
    if (key.includes('do160')) {
        const pts = CUSTOM_DO160_LIMITS;
        if (freq < pts[0].f || freq > pts[pts.length - 1].f) return Infinity;
        for (let i = 0; i < pts.length - 1; i++) {
            if (freq >= pts[i].f && freq <= pts[i+1].f) return logInterpolate(freq, pts[i].f, pts[i].v, pts[i+1].f, pts[i+1].v);
        }
    }
    return Infinity;
}

function readCString(bytes, start) {
    let end = start;
    while (end < bytes.length && bytes[end] !== 0) end++;
    const decoder = new TextDecoder();
    return { str: decoder.decode(bytes.slice(start, end)), end: end };
}

function findAllMarkerPositions(bytes, str, fromIdx) {
    const result = [];
    let pos = fromIdx;
    const len = str.length;
    while (pos <= bytes.length - len) {
        let found = -1;
        for (let i = pos; i <= bytes.length - len; i++) {
            let match = true;
            for (let j = 0; j < len; j++) {
                if (bytes[i + j] !== str.charCodeAt(j)) { match = false; break; }
            }
            if (match) { found = i; break; }
        }
        if (found === -1) break;
        result.push(found);
        pos = found + len;
    }
    return result;
}

function extractFloatArrayAbsolute(bytes, view, absStart, byteLen, objType) {
    const maxSearchStart = Math.min(absStart + 1000, absStart + byteLen - 32);

    function isCandidateOffset(offset) {
        if (offset + 40 > bytes.length) return false;
        try {
            const f0 = view.getFloat64(offset, true);
            const f1 = view.getFloat64(offset + 16, true);
            const f2 = view.getFloat64(offset + 32, true);
            const isHz = f0 >= 9000 && f0 <= 110e9;
            const isMHz = f0 >= 0.01 && f0 <= 110000;
            if (!isHz && !isMHz) return false;
            if (f1 <= f0 || f2 <= f1) return false;
            const a0 = view.getFloat64(offset + 8, true);
            const a1 = view.getFloat64(offset + 24, true);
            if (!isFinite(a0) || a0 <= -300 || a0 >= 400) return false;
            if (!isFinite(a1) || a1 <= -300 || a1 >= 400) return false;
            return true;
        } catch(e) {
            return false;
        }
    }

    function isScalarCandidateOffset(offset) {
        if (offset + 40 > bytes.length) return false;
        try {
            const v0 = view.getFloat64(offset, true);
            const v1 = view.getFloat64(offset + 8, true);
            const v2 = view.getFloat64(offset + 16, true);
            const v3 = view.getFloat64(offset + 24, true);
            const v4 = view.getFloat64(offset + 32, true);
            if (!isFinite(v0) || v0 <= -1000 || v0 >= 1000) return false;
            if (!isFinite(v1) || v1 <= -1000 || v1 >= 1000) return false;
            if (!isFinite(v2) || v2 <= -1000 || v2 >= 1000) return false;
            if (!isFinite(v3) || v3 <= -1000 || v3 >= 1000) return false;
            if (!isFinite(v4) || v4 <= -1000 || v4 >= 1000) return false;
            return true;
        } catch(e) {
            return false;
        }
    }

    let bestOffset = -1;
    for (let offset = absStart; offset < maxSearchStart; offset++) {
        if (objType === 'cf' || objType === 'other') {
            if (isScalarCandidateOffset(offset)) { bestOffset = offset; break; }
        } else {
            if (isCandidateOffset(offset)) { bestOffset = offset; break; }
        }
    }

    if (bestOffset === -1 && (objType === 'trace' || objType === 'limit')) {
        for (let offset = absStart; offset < maxSearchStart; offset++) {
            if (isScalarCandidateOffset(offset)) { bestOffset = offset; break; }
        }
    }

    if (bestOffset === -1) return null;

    const lenLeft = byteLen - (bestOffset - absStart);
    const maxDoubles = Math.floor(lenLeft / 8);
    if (maxDoubles < 4) return null;

    const readCount = Math.min(maxDoubles, (objType === 'cf' || objType === 'other') ? 5000 : 40000);
    const allDoubles = new Array(readCount);
    for (let i = 0; i < readCount; i++) {
        allDoubles[i] = view.getFloat64(bestOffset + i * 8, true);
    }

    let bestStart = 0, bestLen = 0, bestIsHz = false;
    const step = (objType === 'cf' || objType === 'other') ? 1 : 2;

    for (let start = 0; start < readCount - 2; start += step) {
        const v = allDoubles[start];

        if (objType === 'cf' || objType === 'other') {
            if (!isFinite(v) || v <= -1000 || v >= 1000) continue;
            let runLen = 0;
            for (let k = start; k < readCount; k++) {
                const vk = allDoubles[k];
                if (isFinite(vk) && vk > -1000 && vk < 1000) runLen++;
                else break;
            }
            if (runLen > bestLen && runLen >= 4) { bestStart = start; bestLen = runLen; }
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
        const assumeHz = isHz && v > 1e6;

        for (let j = start; j + 1 < readCount; j += 2) {
            const f = allDoubles[j];
            const a = allDoubles[j + 1];
            const fOk = assumeHz ? (f >= 9000 && f <= 110e9) : (f >= 0.01 && f <= 110000);
            const aOk = isFinite(a) && a > -300 && a < 400;
            if (!fOk || !aOk) break;
            if (j > start && f <= prevFreq * 0.95) break;
            prevFreq = f;
            runLen += 2;
        }

        if (runLen > bestLen) { bestStart = start; bestLen = runLen; bestIsHz = assumeHz; }
        if (bestLen >= 4000) break;
    }

    if (bestLen < 2 && (objType === 'trace' || objType === 'limit')) {
        for (let start = 0; start < readCount; start++) {
            const v = allDoubles[start];
            if (!isFinite(v) || v <= -1000 || v >= 1000) continue;
            let runLen = 0;
            for (let k = start; k < readCount; k++) {
                const vk = allDoubles[k];
                if (isFinite(vk) && vk > -1000 && vk < 1000) runLen++;
                else break;
            }
            if (runLen > bestLen && runLen >= 4) { bestStart = start; bestLen = runLen; }
        }
    }

    if (bestLen < 2) return null;

    const dataEndBytePos = bestOffset + (bestStart + bestLen) * 8;

    if ((objType === 'trace' || objType === 'limit') && bestIsHz !== undefined && bestLen >= 2) {
        const result = [];
        const n = bestStart + bestLen;
        for (let j = bestStart; j < n && j + 1 < allDoubles.length; j += 2) {
            result.push({ x: bestIsHz ? allDoubles[j] / 1e6 : allDoubles[j], y: allDoubles[j + 1] });
        }
        return { data: result, endBytePos: dataEndBytePos };
    } else {
        const result = [];
        const n = bestStart + bestLen;
        for (let j = bestStart; j < n && j < allDoubles.length; j++) {
            result.push(allDoubles[j]);
        }
        return { data: result, endBytePos: dataEndBytePos };
    }
}

function parseTILBinary(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let pos = 0;

    if (bytes[0] !== 0x54 || bytes[1] !== 0x49 || bytes[2] !== 0x4C || bytes[3] !== 0x45) {
        throw new Error('Not a valid TIL file (missing TILE magic)');
    }
    pos += 4;
    pos += 1; // null after magic
    const verLen = bytes[pos]; pos += 1;
    pos += verLen; // skip version bytes
    pos += 1; // null after version
    const pngWidth = view.getUint32(pos, true); pos += 4;   // eslint-disable-line no-unused-vars
    const pngHeight = view.getUint32(pos, true); pos += 4;  // eslint-disable-line no-unused-vars
    const pngSize = view.getUint32(pos, true); pos += 4;

    // URL.createObjectURL is a browser-only API; guard for Node.js test environment.
    let pngUrl = null;
    if (pngSize > 0 && pos + pngSize <= bytes.length) {
        if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const pngBlob = new Blob([bytes.slice(pos, pos + pngSize)], { type: 'image/png' });
            pngUrl = URL.createObjectURL(pngBlob);
        }
    }
    pos += pngSize;

    const fileLen = bytes.length;
    const detectedObjects = new Map();

    for (let i = 0; i < fileLen - 39; i++) {
        if (bytes[i] === 0x2F && bytes[i + 1] === 0x7B) { // '/{'
            if (bytes[i + 38] === 0x7D) { // '}'
                let isGuid = true;
                for (let j = i + 2; j < i + 38; j++) {
                    const c = bytes[j];
                    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45;
                    if (!ok) { isGuid = false; break; }
                }
                if (isGuid) {
                    let nameStart = i - 1;
                    while (nameStart >= 0) {
                        const c = bytes[nameStart];
                        const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;
                        if (!ok) { nameStart++; break; }
                        nameStart--;
                    }
                    if (nameStart < 0) nameStart = 0;
                    if (nameStart < i) {
                        const decoder = new TextDecoder();
                        const rawObjName = decoder.decode(bytes.slice(nameStart, i));
                        const objName = rawObjName.replace(/^[^a-zA-Z]+/, '');

                        let type = 'other';
                        const lower = objName.toLowerCase();
                        if (lower.startsWith('cf_') || lower.startsWith('ccf_') || lower.includes('cable') || lower.includes('ant')) {
                            type = 'cf';
                        } else if (lower.startsWith('lim_') || lower.includes('limit') || lower.includes('margin')) {
                            type = 'limit';
                        } else if (lower.startsWith('cal_') || lower.startsWith('raw_') || lower.includes('trace') || lower.includes('scan') || lower.includes('meas') || lower.includes('peak')) {
                            type = 'trace';
                        }

                        const skipNames = new Set([
                            'test', 'Menu', 'Info', 'Operator', 'conditions', 'Output', 'Measure',
                            'Sweep', 'SA', 'Clear', 'Scan', 'Speed', 'elements', 'Finished', 'custom', 'testing', 'range', 'data', ''
                        ]);

                        if (objName && !skipNames.has(objName) && !rawObjName.includes('{')) {
                            detectedObjects.set(rawObjName, {
                                name: rawObjName, cleanName: objName, markerIdx: nameStart, type
                            });
                        }
                    }
                }
            }
        }
    }

    const definitionMarkers = Array.from(detectedObjects.values()).map(o => o.markerIdx);
    definitionMarkers.sort((a, b) => a - b);

    const objects = [];
    for (const obj of detectedObjects.values()) {
        const { markerIdx, name: searchName, cleanName, type: objType } = obj;

        let idx = markerIdx + searchName.length;
        while (idx < fileLen && bytes[idx] >= 32 && bytes[idx] < 127) idx++;

        let nextMarkerIdx = fileLen;
        for (const dm of definitionMarkers) {
            if (dm > markerIdx) { nextMarkerIdx = dm; break; }
        }

        let dataStart = idx;
        while (dataStart < fileLen && bytes[dataStart] === 0) dataStart++;

        const searchEnd = Math.min(dataStart + 500000, nextMarkerIdx);
        const byteLen = searchEnd - dataStart;

        let result = null;
        if (byteLen > 0) result = extractFloatArrayAbsolute(bytes, view, dataStart, byteLen, objType);

        if (result && result.data && result.data.length > 0) {
            objects.push({ name: cleanName, type: objType, byteOffset: markerIdx, dataStart, data: result.data, pointCount: result.data.length });
        }
    }

    objects.sort((a, b) => a.name.localeCompare(b.name));
    return { objects, pngUrl };
}

// ─── Bug-fix helper functions (extracted from graph_viewer.html logic) ──────────
//
// These are pure versions of the core logic behind several bug fixes applied to
// graph_viewer.html.  Each function avoids DOM / Web Worker / Chart.js dependencies
// so it can be tested in Node.js with the same test harness.

/**
 * Bug #1 / Bug #6: Restore trace data from cache for all non-active graphs.
 *
 * Corresponds to the loop inside serializeProject() at lines 5897–5913 that
 * iterates every graph and, for non-active graphs, copies cached freqs/amps
 * back into trace metadata when the in-model arrays are empty/missing.
 *
 * @param {object} project        – project.graphs map (mutated in place)
 * @param {string} currentGraphId – the active graph to skip
 * @param {Map}    cache          – graphDataCache (traceId → {freqs, amps})
 */
function restoreAllGraphTracesFromCache(project, currentGraphId, cache) {
    for (const gid of Object.keys(project.graphs)) {
        if (gid === currentGraphId) continue;
        const g = project.graphs[gid];
        if (g && g.traces) {
            g.traces.forEach(meta => {
                if ((!meta.freqs || meta.freqs.length === 0) && cache.has(meta.id)) {
                    const cached = cache.get(meta.id);
                    meta.freqs = cached.freqs;
                    meta.amps = cached.amps;
                }
            });
        }
    }
}

/**
 * Bug #2: Build trace metadata entries that preserve raw freqs/amps arrays.
 *
 * Corresponds to the legacy snapshot path in loadSnapshot() at lines 5583–5591
 * where trace metadata objects now carry `freqs` and `amps` so the data
 * survives tab switches.
 *
 * @param {object[]} snapshotTraces – the `traces` array from a snapshot
 * @returns {object[]} trace metadata with freqs/amps preserved
 */
function buildTraceMetadataFromSnapshot(snapshotTraces) {
    return (snapshotTraces || []).map(t => ({
        id: t.id,
        label: t.label,
        borderColor: t.borderColor,
        hidden: !!t.hidden,
        freqs: t.freqs || [],
        amps: t.amps || []
    }));
}

/**
 * Bug #5: Write limit checkbox states into the graph's limitCheckedStates map.
 *
 * Corresponds to syncLimitCheckboxesToModel() at lines 2839–2845.  Pure version
 * accepts a `getState` callback instead of reading DOM elements.
 *
 * @param {object}   graph       – graph object with a `limitCheckedStates` map
 * @param {string[]} limitKeys   – array of limit definition keys
 * @param {function} getState    – (key) => boolean, returns checkbox state
 */
function syncLimitCheckboxesToModelPure(graph, limitKeys, getState) {
    if (!graph.limitCheckedStates) graph.limitCheckedStates = Object.create(null);
    limitKeys.forEach(key => {
        graph.limitCheckedStates[key] = getState(key);
    });
}

/**
 * Bug #5: Restore limit checkbox states from the graph's limitCheckedStates map.
 *
 * Corresponds to the loop inside loadGraphIntoUI() at lines 2175–2180.
 * Pure version accepts a `setState` callback instead of touching DOM elements.
 *
 * @param {object}   graph    – graph object with a `limitCheckedStates` map
 * @param {function} setState – (key, value) => void, restores checkbox state
 */
function restoreLimitCheckboxesFromModel(graph, setState) {
    if (graph.limitCheckedStates) {
        Object.keys(graph.limitCheckedStates).forEach(key => {
            setState(key, graph.limitCheckedStates[key]);
        });
    }
}

/**
 * Bug #6: Unload a trace's raw data and set the _dataUnloaded flag.
 *
 * Corresponds to the loop body inside unloadInactiveGraphData() at lines
 * 2561–2574.  Sets freqs/amps to null (not delete) and stores data in cache
 * so it can be restored before serialization.
 *
 * @param {object} meta  – single trace metadata object (mutated in place)
 * @param {Map}    cache – graphDataCache (traceId → {freqs, amps})
 */
function unloadSingleTraceData(meta, cache) {
    if (meta.freqs && meta.freqs.length > 0) {
        if (!cache.has(meta.id)) {
            cache.set(meta.id, { freqs: meta.freqs, amps: meta.amps });
        }
        meta._dataUnloaded = true;
        meta.freqs = null;
        meta.amps = null;
    }
}

/**
 * Bug #6: Restore a single trace's data from cache, clearing the unloaded flag.
 *
 * Corresponds to the cache-restore block inside loadGraphIntoUI() at lines
 * 2209–2218.  Returns the resolved {freqs, amps} and mutates meta in place.
 *
 * @param {object} meta  – single trace metadata object (mutated in place)
 * @param {Map}    cache – graphDataCache
 * @returns {{freqs: *|null, amps: *|null}}
 */
function restoreSingleTraceFromCache(meta, cache) {
    let traceFreqs = meta.freqs;
    let traceAmps = meta.amps;
    if ((!traceFreqs || traceFreqs.length === 0) && cache.has(meta.id)) {
        const cached = cache.get(meta.id);
        traceFreqs = cached.freqs;
        traceAmps = cached.amps;
        meta.freqs = traceFreqs;
        meta.amps = traceAmps;
        delete meta._dataUnloaded;
        cache.delete(meta.id);
    }
    return { freqs: traceFreqs, amps: traceAmps };
}

/**
 * Bug #9: Deep-copy a trace's freqs/amps arrays (avoid shared references).
 *
 * Corresponds to the Array.from() calls inside moveTraceToGraph() at lines
 * 3624–3629 that create new array instances so mutations in the target graph
 * don't affect the source graph.
 *
 * @param {object} trace – source trace with optional .freqs / .amps arrays
 * @returns {{freqs: *|undefined, amps: *|undefined}} new array instances
 */
function deepCopyTraceArrays(trace) {
    if (trace.freqs && trace.amps && trace.freqs.length > 0) {
        return {
            freqs: Array.from(trace.freqs),
            amps: Array.from(trace.amps)
        };
    }
    return { freqs: undefined, amps: undefined };
}

// Classifies one parseTILFileToResult() result for the multi-file batch-import summary
// dialog. Pure — no DOM access — see showTILBatchImportPanel() in graph_viewer.html.
function summarizeTILBatchFile(result) {
    if (result.error) return { status: 'error', message: result.error };
    const dataObjects = (result.objects || []).filter(o => o.data && o.data.length > 0);
    if (dataObjects.length === 0) return { status: 'empty', message: 'No importable data found' };
    const counts = { trace: 0, limit: 0, cf: 0, other: 0 };
    dataObjects.forEach(o => { counts[o.type in counts ? o.type : 'other']++; });
    return { status: 'ok', counts: counts, total: dataObjects.length };
}

module.exports = {
    locateXIndex,
    getViewportSample,
    logInterpolate,
    calculatePeaksForTrace,
    getLimitAtFreq,
    readCString,
    findAllMarkerPositions,
    extractFloatArrayAbsolute,
    parseTILBinary,
    CUSTOM_DO160_LIMITS,
    // Bug-fix helpers
    restoreAllGraphTracesFromCache,
    buildTraceMetadataFromSnapshot,
    syncLimitCheckboxesToModelPure,
    restoreLimitCheckboxesFromModel,
    unloadSingleTraceData,
    restoreSingleTraceFromCache,
    deepCopyTraceArrays,
    summarizeTILBatchFile,
};
