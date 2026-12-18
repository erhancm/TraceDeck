import { describe, test, expect } from 'vitest';
import { detectPreviewPane } from '../src/core/preview-pane';

// The detector reads the pane a TILE window keeps its graph in out of the screenshot a .TIL
// stores of itself. These fixtures are drawn rather than photographed: the layout TILE uses
// (grey splitter bands, a white plot, a cream legend column) painted at a size small enough to
// read in the test itself. The real 2560×1357 screenshots are covered by the browser test
// tests/e2e/import-graph-preview.e2e.mjs, which crops the shipped PNGs.

const GREY = [232, 232, 232];
const WHITE = [255, 255, 255];
const CREAM = [255, 251, 240];

interface Rect { x: number; y: number; width: number; height: number }

/** A screenshot-shaped canvas: white, with the given rectangles painted in. */
function paint(width: number, height: number, rects: Array<Rect & { color: number[] }>): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = WHITE[0];
    rgba[i * 4 + 1] = WHITE[1];
    rgba[i * 4 + 2] = WHITE[2];
    rgba[i * 4 + 3] = 255;
  }
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.height; y++) {
      for (let x = r.x; x < r.x + r.width; x++) {
        const p = (y * width + x) * 4;
        rgba[p] = r.color[0];
        rgba[p + 1] = r.color[1];
        rgba[p + 2] = r.color[2];
      }
    }
  }
  return rgba;
}

/** The TILE window shape: flowchart pane left, graph pane right, data pane below. */
function tileWindow(): { width: number; height: number; rgba: Uint8ClampedArray } {
  const width = 400;
  const height = 300;
  return {
    width,
    height,
    rgba: paint(width, height, [
      { x: 200, y: 0, width: 5, height: 260, color: GREY },   // splitter: flowchart | graph
      { x: 0, y: 10, width: 400, height: 5, color: GREY },    // pane title/toolbar band
      { x: 0, y: 280, width: 400, height: 5, color: GREY },   // splitter: top panes | data pane
      { x: 340, y: 100, width: 30, height: 150, color: CREAM }, // legend column
      { x: 250, y: 120, width: 60, height: 20, color: CREAM },  // conditions box (wide, short)
    ]),
  };
}

describe('detectPreviewPane', () => {
  test('finds the graph pane: right of the splitter, under the title bar, above the data pane', () => {
    const box = detectPreviewPane(tileWindow());
    expect(box).toEqual({ x: 205, y: 0, width: 195, height: 278 });
  });

  test('a picture with no legend column is not cropped at all', () => {
    const { width, height } = tileWindow();
    const rgba = paint(width, height, [
      { x: 200, y: 0, width: 5, height: 260, color: GREY },
      { x: 0, y: 10, width: 400, height: 5, color: GREY },
      { x: 0, y: 280, width: 400, height: 5, color: GREY },
    ]);
    expect(detectPreviewPane({ width, height, rgba })).toBeNull();
  });

  test('a wide, short cream box (the conditions box alone) is not a legend', () => {
    const { width, height } = tileWindow();
    const rgba = paint(width, height, [
      { x: 200, y: 0, width: 5, height: 260, color: GREY },
      { x: 0, y: 10, width: 400, height: 5, color: GREY },
      { x: 0, y: 280, width: 400, height: 5, color: GREY },
      { x: 230, y: 60, width: 120, height: 20, color: CREAM },
    ]);
    expect(detectPreviewPane({ width, height, rgba })).toBeNull();
  });

  test('a pane too small to be a graph is refused', () => {
    const width = 120;
    const height = 120;
    const rgba = paint(width, height, [
      { x: 100, y: 0, width: 4, height: 110, color: GREY },
      { x: 0, y: 5, width: 120, height: 4, color: GREY },
      { x: 0, y: 112, width: 120, height: 4, color: GREY },
      { x: 108, y: 20, width: 8, height: 80, color: CREAM },
    ]);
    expect(detectPreviewPane({ width, height, rgba })).toBeNull();
  });

  test('input that is not an image at all is refused rather than guessed at', () => {
    expect(detectPreviewPane({ width: 0, height: 0, rgba: new Uint8ClampedArray(0) })).toBeNull();
    expect(detectPreviewPane({ width: 400, height: 300, rgba: new Uint8ClampedArray(16) })).toBeNull();
  });
});
