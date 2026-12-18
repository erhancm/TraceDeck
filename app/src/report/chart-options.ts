// Chart.js option builders for the printed report. Pure: the same options go to the report
// window's Chart instance, so a printed figure is drawn by the same engine and scales as the
// on-screen graph and comparison.

import type { AxisRange } from '../types/chart';

/** Chart.js's logarithmic scale clusters labels near the low end of a non-decade range. */
export interface LogAxisLike {
  min: number;
  max: number;
  width: number;
  ticks: Array<{ value: number }>;
}

export function thinLogTicksByPixelGap(axis: LogAxisLike, minPxGap: number): void {
  const logMin = Math.log10(axis.min);
  const logMax = Math.log10(axis.max);
  const span = (logMax - logMin) || 1;
  const width = axis.width || 100;
  let lastPx = -Infinity;
  axis.ticks = axis.ticks.filter((tick) => {
    const px = ((Math.log10(tick.value) - logMin) / span) * width;
    if (px - lastPx < minPxGap) return false;
    lastPx = px;
    return true;
  });
}

function xTicks(compact: boolean): Record<string, unknown> {
  return {
    font: { size: 8 },
    callback: (val: number) => {
      if (val < 1) return '.' + Math.round(val * 10);
      if (Number.isInteger(val)) return val.toLocaleString();
      return '';
    },
    afterBuildTicks: (axis: LogAxisLike) => thinLogTicksByPixelGap(axis, compact ? 22 : 28),
  };
}

/** The ordinary per-view report figure: log frequency, linear amplitude, legend on top. */
export function graphChartOptions(
  range: AxisRange,
  compact: boolean,
  unit = 'dBµV',
  axisLabel?: string,
): Record<string, unknown> {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    scales: {
      x: {
        type: 'logarithmic',
        position: 'bottom',
        min: range.xMin,
        max: range.xMax,
        title: { display: true, text: 'Frequency (MHz)', font: { size: 9 } },
        ticks: xTicks(compact),
      },
      y: {
        type: 'linear',
        min: range.yMin,
        max: range.yMax,
        title: { display: true, text: axisLabel || ('Amplitude (' + unit + ')'), font: { size: 9 } },
        ticks: { font: { size: 8 } },
      },
    },
    plugins: {
      legend: {
        display: !compact,
        position: 'top',
        align: 'end',
        labels: {
          boxWidth: 10,
          font: { size: 9 },
          padding: 10,
          filter: (item: unknown, data: { datasets: Array<Record<string, unknown>> }) => {
            const ds = data.datasets[_itemIndex(item)];
            return !(ds && ds.legendHidden);
          },
        },
      },
    },
  };
}

/**
 * The comparison figure: the screen's own chart options (legend at the bottom, log x,
 * linear y) with a light print palette and the optional annotation boxes.
 */
export function comparisonChartOptions(
  range: AxisRange,
  annotations: Record<string, Record<string, unknown>> | null,
  unit = 'dBµV',
  axisLabel?: string,
): Record<string, unknown> {
  const textColor = '#64748b';
  const titleColor = '#0f172a';
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    parsing: false,
    normalized: true,
    scales: {
      x: {
        type: 'logarithmic',
        min: range.xMin,
        max: range.xMax,
        grid: { color: 'rgba(0, 0, 0, 0.06)' },
        ticks: {
          color: textColor,
          autoSkip: true,
          maxTicksLimit: 12,
          callback: (value: number) => {
            if (value < 1) return '.' + Math.round(value * 10);
            return Number.isInteger(value) ? value.toLocaleString() : '';
          },
        },
        title: { display: true, text: 'Frequency (MHz)', color: titleColor, font: { weight: 'bold' } },
      },
      y: {
        type: 'linear',
        min: range.yMin,
        max: range.yMax,
        grid: { color: 'rgba(0, 0, 0, 0.06)' },
        ticks: {
          color: textColor,
          callback: (value: number) => (Number.isInteger(value) ? value : ''),
        },
        title: { display: true, text: axisLabel || ('Amplitude (' + unit + ')'), color: titleColor, font: { weight: 'bold' } },
      },
    },
    interaction: { mode: 'nearest', intersect: false, axis: 'xy' },
    plugins: {
      legend: {
        position: 'bottom',
        labels: {
          color: textColor,
          boxWidth: 10,
          font: { size: 10 },
          padding: 6,
          filter: (_item: unknown, data: { datasets: Array<Record<string, unknown>> }) => {
            const ds = data.datasets[_itemIndex(_item)];
            if (!ds || ds.reportOverlay || ds.legendHidden) return false;
            return !!(ds.data && (ds.data as unknown[]).length);
          },
        },
      },
      tooltip: {
        callbacks: {
          title: (items: Array<{ dataset: { label?: string } }>) => (
            items.length ? items[0].dataset.label || '' : ''
          ),
          label: (ctx: { parsed?: { x?: number; y?: number } }) => {
            const x = ctx.parsed ? ctx.parsed.x : null;
            const y = ctx.parsed ? ctx.parsed.y : null;
            return (Number.isFinite(x) ? (x as number).toFixed(2) + ' MHz' : '')
              + (Number.isFinite(y) ? ' · ' + (y as number).toFixed(1) + ' ' + unit : '');
          },
        },
      },
      annotation: { annotations: annotations || {} },
    },
  };
}

// Chart.js passes a legend item as item.datasetIndex; keep the helper defensive for tests
// that call the filter directly.
function _itemIndex(item: unknown): number {
  if (typeof item === 'number') return item;
  if (item && typeof item === 'object' && 'datasetIndex' in item) {
    return Number((item as { datasetIndex: number }).datasetIndex) || 0;
  }
  return 0;
}
