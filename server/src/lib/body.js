// Bounded request-body reader shared by every write route (v1/v2 project uploads,
// share snapshots and the v2 JSON metadata routes).
//
// Checking Content-Length alone is not a bound: a chunked upload (or one with a forged
// header) has no reliable length, and `request.arrayBuffer()` buffers the whole body
// before the caller can compare `byteLength` against the cap. A signed-in client could
// stream an arbitrarily large body and spend the Worker's 128 MB memory allowance before
// the check ran. Reading the stream chunk by chunk and cancelling the reader as soon as
// the cap is crossed keeps peak buffering at roughly the cap.

// Returns `{ buf }` (a Uint8Array, possibly empty), `{ tooLarge: true, size }` where
// `size` is the declared Content-Length when it was over the cap or the bytes read when
// the stream crossed it, or `{ error: true }` when the body stream itself failed.
export async function readBoundedBody(request, maxBytes) {
  const declared = parseInt(request.headers.get("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { tooLarge: true, size: declared };
  }
  if (!request.body) return { buf: new Uint8Array(0) };

  let reader;
  try {
    reader = request.body.getReader();
  } catch (e) {
    return { error: true };
  }

  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch (e) { /* already closed */ }
        return { tooLarge: true, size: total };
      }
      chunks.push(value);
    }
  } catch (e) {
    try { await reader.cancel(); } catch (e2) { /* already closed */ }
    return { error: true };
  }

  if (chunks.length === 0) return { buf: new Uint8Array(0) };
  if (chunks.length === 1) return { buf: chunks[0] };
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { buf };
}
