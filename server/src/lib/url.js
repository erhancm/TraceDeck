// URL path decoding that cannot throw. `decodeURIComponent("%E0%A4%A")` raises URIError,
// and when that happened inside the Worker router the request fell into the catch-all
// and answered 500 "internal error" (with a stack logged) for what is only a malformed id.
// Callers get null and answer the same 404 they use for any unknown id.

export function safeDecodePath(value) {
  // Bound the input so a megabyte-sized path segment cannot force us to allocate and
  // decode an arbitrarily large string before the route's format check rejects it.
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return null;
  try {
    const decoded = decodeURIComponent(value);
    // Reject a decoded value that is still oversized (percent-encoding shrinks it).
    if (decoded.length > 256) return null;
    return decoded;
  } catch {
    return null;
  }
}
