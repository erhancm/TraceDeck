// Pure trace-color palette. No DOM, no state.
//
// The stateful nextTraceColor() in graph_viewer.html derives the count from the
// destination graph and lives in the state layer; the palette + the count->color
// mapping are pure and belong here so both can share one source of truth.

/** Ordered trace color palette. Colors are handed out by trace count, modulo length. */
export const traceColors: readonly string[] = [
  '#2563eb', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4',
  '#ec4899', '#f43f5e', '#84cc16', '#0ea5e9', '#a855f7',
];

/**
 * Palette color for a graph that already holds `existingTraceCount` traces.
 * Deriving from the live count (rather than a separate counter) avoids the drift
 * that reassigned already-used colors after a tab switch reset the counter.
 */
export function pickTraceColor(existingTraceCount: number): string {
  return traceColors[existingTraceCount % traceColors.length];
}
