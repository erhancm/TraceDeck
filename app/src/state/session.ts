// Runtime-only session state that is NOT part of the saved project: view-only mode,
// memory-saver toggle, and the live Chart.js instance reference. Kept out of the
// store so persistence/serialization never see it.
//
// Held behind a single object with accessors rather than loose module-level `let`s
// so consumers share one instance and mutations are traceable. The chart ref is
// typed `unknown` here — the chart layer owns the concrete Chart type and casts.

export interface SessionState {
  /** True in the read-only shared viewer: editing UI is suppressed. */
  viewOnly: boolean;
  /** When true, inactive graphs' raw trace data is offloaded to the cache. */
  memorySaver: boolean;
  /** The live Chart.js instance, or null before init / after destroy. */
  chart: unknown;
}

export const session: SessionState = {
  viewOnly: false,
  memorySaver: false,
  chart: null,
};

export function isViewOnly(): boolean {
  return session.viewOnly;
}

export function setViewOnly(v: boolean): void {
  session.viewOnly = v;
}

export function isMemorySaver(): boolean {
  return session.memorySaver;
}

export function setMemorySaver(v: boolean): void {
  session.memorySaver = v;
}
