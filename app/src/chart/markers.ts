// User-placed chart markers: click-to-toggle logic. Pure — no DOM, no Chart.js instance.

export interface RecordedMarker {
  trace: string;
  freq: number;
  amp: number;
}

/**
 * Click-to-toggle a marker at (freq, amp). If a marker already exists at that exact
 * point (whether the click landed on the marker overlay dataset itself or on the
 * underlying trace point), it's removed. Otherwise a new marker is added — unless the
 * click was on the marker overlay dataset, in which case there's nothing to add (an
 * overlay-dataset click with no existing marker match shouldn't happen in practice, but
 * mirrors the original browser-inline behavior exactly).
 */
export function toggleChartMarker(
  recordedMarkers: RecordedMarker[],
  isMarkerOverlay: boolean,
  traceLabel: string,
  freq: number,
  amp: number,
): RecordedMarker[] {
  const existingIdx = recordedMarkers.findIndex((m) => m.freq === freq && m.amp === amp);
  if (existingIdx !== -1) {
    return recordedMarkers.filter((_, i) => i !== existingIdx);
  }
  if (isMarkerOverlay) {
    return recordedMarkers;
  }
  return [...recordedMarkers, { trace: traceLabel, freq, amp }];
}

/**
 * Chart.js scatter dataset for user-flagged markers. Ported from buildMarkerDataset.
 * `visible: false` empties the dataset rather than dropping it, so the chart keeps a
 * stable dataset count/order (the in-place patching path in graph_viewer depends on it)
 * and the markers themselves stay recorded.
 */
export function buildMarkerDataset(
  recordedMarkers: RecordedMarker[],
  color: string,
  pointStyle: string,
  visible = true,
): Record<string, unknown> {
  return {
    label: 'User Selected Flags',
    data: visible ? recordedMarkers.map((m) => ({ x: m.freq, y: m.amp })) : [],
    type: 'scatter',
    showLine: false,
    pointStyle,
    pointRadius: 8,
    pointHoverRadius: 10,
    backgroundColor: 'rgba(0,0,0,0)',
    pointBackgroundColor: 'rgba(0,0,0,0)',
    pointBorderColor: color,
    pointBorderWidth: 2,
    borderColor: color,
    order: -10,
  };
}

/** Chart.js scatter dataset for auto-detected peak flags. Ported from buildAutoPeakMarkerDataset. */
export function buildAutoPeakMarkerDataset(
  peaks: { freq: number; amp: number }[],
  enabled: boolean,
): Record<string, unknown> {
  const pts = enabled ? peaks.map((p) => ({ x: p.freq, y: p.amp })) : [];
  return {
    label: 'Auto Peak Flags',
    data: pts,
    type: 'scatter',
    showLine: false,
    pointStyle: 'triangle',
    pointRadius: 9,
    pointHoverRadius: 11,
    backgroundColor: 'rgba(239,68,68,0.25)',
    pointBackgroundColor: 'rgba(239,68,68,0.25)',
    pointBorderColor: '#ef4444',
    pointBorderWidth: 2,
    borderColor: '#ef4444',
    order: -11,
  };
}
