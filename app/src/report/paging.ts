// Shared paging limits, row chunking and canvas-id generation for the printed report
// builders. Kept in one place so the standalone view report and the comparison package
// paginate identically and cannot drift apart.

/** Table rows per printed page before continuing onto another page. */
export const ROWS_PER_PAGE = 22;

/** Hard cap on peak/marker rows printed for one view, to keep a report practical. */
export const MAX_TABLE_ROWS = 250;

/** Split a list into fixed-size pages, preserving order. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Monotonic canvas ids like `canvas_<namespace>_<prefix>_<n>` for one report builder. */
export function createCanvasIdFactory(namespace: string): (prefix: string) => string {
  let seq = 0;
  return (prefix: string) => {
    seq += 1;
    return 'canvas_' + namespace + '_' + prefix + '_' + seq;
  };
}
