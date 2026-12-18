// gzip helpers used by chunked local storage and share-link snapshots. Uses the
// standard Compression/DecompressionStream API (browser + Node 18+), so pure and
// unit-testable. JSON trace data (long decimal number arrays) typically shrinks
// 5-10x, which lowers both steady-state localStorage usage and the write-time peak.
//
// Every decode path handles bytes that may be untrusted (downloads, share links,
// imported files, another tab's storage), so decompression is streamed with a hard
// output cap instead of decoding an unbounded gzip bomb into memory.

export type SnapshotDecodeErrorCode = 'too-large' | 'malformed';

/** Clear, user-presentable rejection for a snapshot that cannot be decoded safely. */
export class SnapshotDecodeError extends Error {
  code: SnapshotDecodeErrorCode;
  constructor(code: SnapshotDecodeErrorCode, message: string) {
    super(message);
    this.name = 'SnapshotDecodeError';
    this.code = code;
  }
}

/** Maximum decompressed JSON text we will materialize in memory (256 MiB). */
export const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;

function formatByteLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return Math.round(maxBytes / (1024 * 1024)) + ' MiB';
  if (maxBytes >= 1024) return Math.round(maxBytes / 1024) + ' KiB';
  return maxBytes + ' bytes';
}

function tooLargeError(maxBytes: number): SnapshotDecodeError {
  return new SnapshotDecodeError(
    'too-large',
    'Snapshot is too large to open: it expands to more than ' + formatByteLimit(maxBytes) + '.',
  );
}

/** gzip a string and base64-encode it for string-only storage. */
export async function gzipCompressToBase64(str: string): Promise<string> {
  const res = new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip')));
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    binary += String.fromCharCode(...bytes.subarray(i, i + STEP));
  }
  return btoa(binary);
}

/** gzip a string, returning the raw compressed bytes (for network bodies / file blobs). */
export async function gzipCompressToBytes(str: string): Promise<ArrayBuffer> {
  const res = new Response(new Blob([str]).stream().pipeThrough(new CompressionStream('gzip')));
  return res.arrayBuffer();
}

/** Inverse of gzipCompressToBase64: base64-decode then gunzip to the original string. */
export async function gzipDecompressFromBase64(
  b64: string,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<string> {
  let binary: string;
  try {
    binary = atob(b64);
  } catch {
    throw new SnapshotDecodeError('malformed', 'Snapshot is not valid base64 data.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return gunzipToString(bytes, undefined, maxBytes);
}

function abortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal && signal.aborted) throw abortError();
}

/** gunzip a raw gzip buffer and JSON.parse the result (share-snapshot decode core).
 *  Rejects malformed gzip/JSON and output larger than `maxBytes` before parsing. */
export async function gunzipJson<T = unknown>(
  gzBuf: BufferSource,
  signal?: AbortSignal,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<T> {
  const text = await gunzipToString(gzBuf, signal, maxBytes);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SnapshotDecodeError('malformed', 'Snapshot does not contain valid JSON.');
  }
}

/** gunzip a raw gzip buffer to its original string (IndexedDB blob storage decode).
 *  With `signal`, decompression stops early and rejects with an AbortError, so a large
 *  cancelled project load does not spend a second or two decoding into a discarded result.
 *  Output over `maxBytes` is rejected while streaming, so a gzip bomb is never fully
 *  expanded or turned into one giant string. */
export async function gunzipToString(
  gzBuf: BufferSource,
  signal?: AbortSignal,
  maxBytes: number = MAX_DECOMPRESSED_BYTES,
): Promise<string> {
  checkAborted(signal);
  const stream = new Blob([gzBuf]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const onAbort = () => { reader.cancel(abortError()).catch(() => {}); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  let out = '';
  let total = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (err) {
        if (signal && signal.aborted) throw abortError();
        if (err instanceof SnapshotDecodeError) throw err;
        throw new SnapshotDecodeError('malformed', 'Snapshot is not a valid gzip file.');
      }
      if (chunk.done) break;
      checkAborted(signal);
      total += chunk.value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw tooLargeError(maxBytes);
      }
      out += decoder.decode(chunk.value, { stream: true });
    }
    checkAborted(signal);
    out += decoder.decode();
    return out;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    reader.releaseLock?.();
  }
}
