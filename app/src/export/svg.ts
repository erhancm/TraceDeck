// Printer-friendly SVG spectrum-chart export. Pure string builder — takes plain
// coordinate bounds and dataset data, no Chart.js instance, no DOM.

import type { AxisRange, Point } from '../types/chart';

export interface SvgDataset {
  hidden?: boolean;
  type?: string;
  showLine?: boolean;
  data: Point[];
  borderColor?: string;
  backgroundColor?: string;
  borderDash?: number[];
}

const W = 1200;
const H = 600;
const PAD = { top: 20, right: 30, bottom: 50, left: 70 };
const BG_COLOR = '#ffffff';
const GRID_COLOR = '#e5e7eb';
const AXIS_LABEL_COLOR = '#0f172a';
const TICK_COLOR = '#64748b';

/**
 * Render a spectrum chart as a self-contained inline SVG string using fixed
 * printer-friendly light-theme colors (independent of the app's current
 * on-screen theme). Log-X / linear-Y axes matching the live Chart.js view.
 */
export function buildSpectrumSvg(range: AxisRange, datasets: SvgDataset[], unit = 'dBµV'): string {
  const { xMin, xMax, yMin, yMax } = range;
  const pw = W - PAD.left - PAD.right;
  const ph = H - PAD.top - PAD.bottom;

  const logX = (v: number) =>
    PAD.left + ((Math.log10(v) - Math.log10(xMin)) / (Math.log10(xMax) - Math.log10(xMin))) * pw;
  const linY = (v: number) => PAD.top + (1 - (v - yMin) / (yMax - yMin)) * ph;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`;
  svg += `<rect width="${W}" height="${H}" fill="${BG_COLOR}"/>`;

  const xTicks: number[] = [];
  for (let p = Math.floor(Math.log10(xMin)); p <= Math.ceil(Math.log10(xMax)); p++) {
    const v = Math.pow(10, p);
    if (v >= xMin && v <= xMax) xTicks.push(v);
  }
  xTicks.forEach((v) => {
    const x = logX(v);
    svg += `<line x1="${x}" y1="${PAD.top}" x2="${x}" y2="${H - PAD.bottom}" stroke="${GRID_COLOR}" stroke-width="0.5"/>`;
  });
  for (let v = Math.floor(yMin / 10) * 10; v <= yMax; v += 10) {
    const y = linY(v);
    svg += `<line x1="${PAD.left}" y1="${y}" x2="${W - PAD.right}" y2="${y}" stroke="${GRID_COLOR}" stroke-width="0.5"/>`;
  }

  datasets.forEach((ds) => {
    if (ds.hidden) return;
    if (!ds.data || ds.data.length < 2) return;
    if (ds.type === 'scatter' && !ds.showLine) {
      const color = ds.borderColor || ds.backgroundColor || '#ef4444';
      ds.data.forEach((pt) => {
        if (pt.x >= xMin && pt.x <= xMax && pt.y >= yMin && pt.y <= yMax) {
          const cx = logX(pt.x);
          const cy = linY(pt.y);
          svg += `<circle cx="${cx}" cy="${cy}" r="5" fill="none" stroke="${color}" stroke-width="2"/>`;
        }
      });
    } else {
      const color = ds.borderColor || '#000';
      const dash = ds.borderDash && ds.borderDash.length > 0 ? ` stroke-dasharray="${ds.borderDash.join(',')}"` : '';
      let path = '';
      let firstInView = true;
      for (let i = 0; i < ds.data.length; i++) {
        const pt = ds.data[i];
        if (pt.x >= xMin && pt.x <= xMax && pt.y >= yMin && pt.y <= yMax) {
          const sx = logX(pt.x);
          const sy = linY(pt.y);
          if (firstInView) {
            path += `M${sx},${sy}`;
            firstInView = false;
          } else {
            path += ` L${sx},${sy}`;
          }
        } else {
          firstInView = true;
        }
      }
      if (path) {
        svg += `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.3"${dash}/>`;
      }
    }
  });

  svg += `<text x="${W / 2}" y="${H - 5}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="${AXIS_LABEL_COLOR}" font-weight="bold">Frequency (MHz)</text>`;
  svg += `<text x="15" y="${H / 2}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="${AXIS_LABEL_COLOR}" font-weight="bold" transform="rotate(-90, 15, ${H / 2})">Amplitude (${unit})</text>`;

  xTicks.forEach((v) => {
    const x = logX(v);
    svg += `<text x="${x}" y="${H - PAD.bottom + 16}" text-anchor="middle" font-family="sans-serif" font-size="10" fill="${TICK_COLOR}">${Number.isInteger(v) ? v.toLocaleString() : v}</text>`;
  });
  for (let v = Math.floor(yMin / 10) * 10; v <= yMax; v += 10) {
    const y = linY(v);
    svg += `<text x="${PAD.left - 6}" y="${y + 3}" text-anchor="end" font-family="sans-serif" font-size="10" fill="${TICK_COLOR}">${v}</text>`;
  }

  svg += `</svg>`;
  return svg;
}
