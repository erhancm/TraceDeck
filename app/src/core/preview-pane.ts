// Where the graph sits inside the screenshot a .TIL stores of itself.
//
// A .TIL keeps one picture of the TILE window as it was when the file was saved — project
// tree, flowchart, data and table panes, and the graph in its own docked pane. The graph is
// what an import preview is about, so the pane is measured out of that picture instead of
// showing a 2560×1357 window at thumbnail size. Nothing about *which* traces the graph draws
// is recoverable from the file, but the picture
// is the graph as TILE drew it, curves and all.
//
// Two facts about TILE's layout make this measurable rather than guesswork, and both were
// read off the sample files (2560×1357: ten single-graph tests and one twelve-graph test):
//
//   * panes are separated by light-grey bands — splitter and scrollbar, the same grey as the
//     toolbars — and the graph is the rightmost pane of the top row, so the last grey column
//     band marks its left edge and the first grey row band below that row marks its floor;
//   * a graph pane carries a legend column: a tall, warm-white (cream) box right of the plot,
//     which is what tells a graph pane from the flowchart, data or table pane beside it. A
//     pane with no such column is not cropped at all.
//
// Everything here is a pure function of the pixels — no DOM — so it is testable in Node.

/** A rectangle in image pixels, top-left origin. */
export interface PreviewPaneBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Pixels to measure: the raw RGBA of the stored screenshot. */
export interface PreviewPaneInput {
  width: number;
  height: number;
  rgba: Uint8ClampedArray | Uint8Array;
}

/** The cream of a legend/conditions box: bright, warm, and clearly not white. */
function isCream(r: number, g: number, b: number): boolean {
  return r > 235 && g > 225 && b > 195 && r - b > 10;
}

/** The grey of a splitter, scrollbar or toolbar band. */
function isGrey(lum: number): boolean {
  return lum >= 195 && lum <= 246;
}

/** Maximal runs of truthy values in `mask[offset .. offset+length)`, as [start, end] pairs. */
function runs(mask: Uint8Array, offset: number, length: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = 0;
  while (i < length) {
    if (!mask[offset + i]) { i++; continue; }
    const start = i;
    while (i < length && mask[offset + i]) i++;
    out.push([start, i - 1]);
  }
  return out;
}

/**
 * The graph pane inside a stored screenshot, or null when the picture does not look like one.
 *
 * Null is a real answer: a file saved with the flowchart maximised, or a picture this code has
 * never seen, must fall back to showing the whole screenshot rather than a wrong crop.
 */
export function detectPreviewPane(input: PreviewPaneInput): PreviewPaneBox | null {
  const { width, height, rgba } = input;
  if (!(width > 40) || !(height > 40) || rgba.length < width * height * 4) return null;

  const lum = new Uint8Array(width * height);
  const cream = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    lum[i] = (r * 299 + g * 587 + b * 114) / 1000;
    cream[i] = isCream(r, g, b) ? 1 : 0;
  }

  // --- The pane's edges. A splitter between the top-row panes is grey down that whole row; the
  // bottom panes have their own splitters at other x positions, so the column test covers the
  // top row only (in the twelve-graph test the splitter stops where the data pane begins).
  const topFrom = Math.round(height * 0.04);
  const topTo = Math.round(height * 0.45);
  const greyColumn = new Uint8Array(width);
  for (let x = 0; x < width; x++) {
    let grey = 0;
    for (let y = topFrom; y < topTo; y++) if (isGrey(lum[y * width + x])) grey++;
    greyColumn[x] = grey >= (topTo - topFrom) * 0.85 ? 1 : 0;
  }
  const allColumnBands = runs(greyColumn, 0, width);
  // The window's own right border is the band at the very edge; the graph pane is the last
  // pane before it. With no splitter to its left the whole width is the pane — a maximised
  // graph window.
  const borderBand = allColumnBands.find(([, b]) => b >= width - 6);
  const paneRight = borderBand ? borderBand[0] : width;
  const innerBands = allColumnBands.filter(([a, b]) => a > width * 0.25 && (!borderBand || b < borderBand[0] - 8));
  const paneLeft = innerBands.length > 0 ? innerBands[innerBands.length - 1][1] + 1 : 0;
  if (paneRight - paneLeft < 120) return null;

  // --- The pane's top and floor: the first grey row band, and the first below the top row of
  // panes (the flowchart and the graph share a floor; the data and table panes sit under it).
  const greyRow = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let grey = 0;
    let n = 0;
    for (let x = paneLeft; x < paneRight; x++) { n++; if (isGrey(lum[y * width + x])) grey++; }
    greyRow[y] = n > 0 && grey >= n * 0.5 ? 1 : 0;
  }
  const rowBands = runs(greyRow, 0, height)
    .filter(([a, b]) => b - a + 1 >= 3)
    .map(([a]) => a);
  const midway = Math.round(height * 0.45);
  const above = rowBands.filter((band) => band < midway);
  const below = rowBands.filter((band) => band >= midway);
  if (above.length === 0 || below.length === 0) return null;
  const top = Math.max(0, above[0] - 10);
  const bottom = below[0] - 2;
  if (bottom - top < 80) return null;

  // --- Is this a graph pane? A graph keeps a legend column: cream running down a good part of
  // the pane's height — counted, not run end to end, because the legend's own caption lines
  // and swatches cut through it. The flowchart, data and table panes have no such column, and a
  // wrong crop is worse than no crop.
  let creamiestColumn = 0;
  for (let x = paneLeft; x < paneRight; x++) {
    let creamInColumn = 0;
    for (let y = top; y < bottom; y++) creamInColumn += cream[y * width + x];
    if (creamInColumn > creamiestColumn) creamiestColumn = creamInColumn;
  }
  if (creamiestColumn < (bottom - top) * 0.25) return null;

  return { x: paneLeft, y: top, width: paneRight - paneLeft, height: bottom - top };
}
