// Bounded JSON-object body reader for the v2 metadata routes (folder/project names,
// parent/folder ids, moves and renames).
//
// A valid metadata body is only a few hundred bytes: names are capped at 200 code points
// and ids at 64 bytes. Without a bound, `request.json()` buffered and parsed an arbitrarily
// large body before rejecting it, letting one signed-in client spend the Worker's whole
// memory allowance (128 MB) on a single request. The actual byte limit is enforced while
// streaming in lib/body.js — Content-Length is only a fast-path hint.

import { readBoundedBody } from "./body.js";

/** 8 KiB — ample for the four known metadata fields, far below any Worker memory risk. */
export const MAX_JSON_BODY_BYTES = 8 * 1024;

// Returns `{ body }` for a JSON object, `{ tooLarge: true }` when the body exceeds the cap
// (declared Content-Length or the stream itself), or `{ body: null }` for a missing,
// malformed or non-object JSON body.
export async function readJsonObject(request) {
  const read = await readBoundedBody(request, MAX_JSON_BODY_BYTES);
  if (read.tooLarge) return { tooLarge: true };
  if (read.error || !read.buf) return { body: null };

  try {
    const body = JSON.parse(new TextDecoder().decode(read.buf));
    return { body: body && typeof body === "object" && !Array.isArray(body) ? body : null };
  } catch (e) {
    return { body: null };
  }
}
