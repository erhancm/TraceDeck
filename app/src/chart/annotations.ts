// Chart.js `annotation` plugin config built from saved zoom windows. Pure — no
// Chart.js instance, no DOM.

import type { ZoomWindow } from '../types/project';

export interface AnnotationBox {
  type: 'box';
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  backgroundColor: string;
  borderColor: string;
  borderWidth: number;
  borderDash: number[];
  label: {
    display: true;
    content: string;
    position: 'start';
    color: string;
    font: { size: number; weight: string };
  };
}

/** One `box_<index>` annotation per visible zoom window. */
export function generateAnnotationBoxes(zoomWindows: ZoomWindow[]): Record<string, AnnotationBox> {
  const annotations: Record<string, AnnotationBox> = {};
  zoomWindows.forEach((win, index) => {
    if (!win.visible) return;
    annotations[`box_${index}`] = {
      type: 'box',
      xMin: win.xMin,
      xMax: win.xMax,
      yMin: win.yMin,
      yMax: win.yMax,
      backgroundColor: 'rgba(79, 70, 229, 0.06)',
      borderColor: '#4f46e5',
      borderWidth: 1.5,
      borderDash: [4, 4],
      label: {
        display: true,
        content: win.name || `Win ${index + 1}`,
        position: 'start',
        color: '#4f46e5',
        font: { size: 10, weight: 'bold' },
      },
    };
  });
  return annotations;
}
