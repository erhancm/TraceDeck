// Sample arrays in the project model are Float64Array, not plain number[].
//
// Why: the trace worker already works on Float64Array, but every cold view copied each
// trace from a boxed JS array (61 traces × 20k points on the owner's DO160D project =
// ~27 ms of conversion per cold view before transfer). Holding the model in typed arrays
// removes that conversion; a transfer copy is then a fast native memcpy.
//
// Compatibility: saved projects, share snapshots and exports are JSON with plain arrays.
// A Float64Array normally stringifies to {"0":…}, so this module installs a toJSON on
// Float64Array.prototype once (non-enumerable) that returns a plain array. Loading goes
// through normalizeGraphShape, which turns plain arrays back into Float64Array.
//
// This is a leaf module: no imports, safe for both the state layer and services.

/** Model arrays are always Float64Array (or null while unloaded by Memory Saver). */
export type ModelArray = Float64Array;

let jsonInstalled = false;

/**
 * Make JSON.stringify write a Float64Array as a plain JSON array. Installed once, at
 * module load, so every save/export/snapshot path stays byte-compatible with old files.
 */
export function installModelArrayJson(): void {
  if (jsonInstalled || typeof Float64Array === 'undefined') return;
  jsonInstalled = true;
  if (Object.prototype.hasOwnProperty.call(Float64Array.prototype, 'toJSON')) return;
  Object.defineProperty(Float64Array.prototype, 'toJSON', {
    value(this: Float64Array): number[] {
      return Array.from(this);
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

installModelArrayJson();

/** True for a model sample array. Kept narrow so callers don't accept arbitrary objects. */
export function isModelArray(value: unknown): value is Float64Array {
  return value instanceof Float64Array;
}

/**
 * Coerce a loaded/serialized sample list to a Float64Array. Typed input is returned
 * unchanged (no copy); null/undefined stay null; plain arrays become a Float64Array.
 */
export function toModelArray(
  value: ArrayLike<number> | null | undefined,
): Float64Array | null {
  installModelArrayJson();
  if (value == null) return null;
  return value instanceof Float64Array ? value : Float64Array.from(value);
}

/** Same as toModelArray but an absent array becomes an empty one (legacy snapshots). */
export function toModelArrayOrEmpty(
  value: ArrayLike<number> | null | undefined,
): Float64Array {
  return toModelArray(value) || new Float64Array(0);
}

/**
 * Fresh copy of a trace's samples for moving between graphs, so source and destination
 * never share a buffer. Returns undefined when there is no data to copy.
 */
export function copyModelArray(
  value: ArrayLike<number> | null | undefined,
): Float64Array | undefined {
  const arr = toModelArray(value);
  return arr && arr.length > 0 ? arr.slice() : undefined;
}

/**
 * A transferable copy of a model array for a worker ADD_TRACE message. A Float64Array is
 * copied with the engine's native memcpy (slice) instead of element-by-element
 * conversion; the model keeps its own array (buffers are detached by transfer).
 */
export function toTraceBuffer(
  value: ArrayLike<number> | null | undefined,
): ArrayBuffer {
  const arr = value instanceof Float64Array ? value.slice() : Float64Array.from(value || []);
  return arr.buffer;
}
