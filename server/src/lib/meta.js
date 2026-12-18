// KV metadata rows (`<hash>` for share links, `proj:<hash>` for projects) are JSON
// written by this Worker. A truncated, hand-edited or half-migrated row used to reach a
// bare JSON.parse in the route handlers and throw SyntaxError, which the router's
// catch-all turned into 500 "internal error" plus a logged stack — for a record that is
// simply unusable. parseMeta() returns null instead of throwing so the route can answer
// the same 404 it uses for an unknown id, and logs a warning without echoing the value.

export function parseMeta(raw, label = "metadata") {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      console.warn(`ignoring malformed ${label}: not an object`);
      return null;
    }
    return value;
  } catch {
    console.warn(`ignoring malformed ${label}: invalid JSON`);
    return null;
  }
}

// Read-side field guards. KV metadata is JSON written by earlier builds and D1 rows can
// be hand-repaired or partially migrated, so a field may carry the wrong type. Trusting
// JS truthiness (`value || null`, `value && compare`) turned those values into plausible
// ones: `owner: 0` became a legacy "ownerless" project readable by anyone, and
// `expiresAt: "..."` made the expiry comparison NaN (never expired). Each helper either
// returns a clean value or a sentinel the caller can fail closed on.

// A stored owner is either absent (pre-owner legacy records), a non-empty string, or
// corrupt. Returns { ok: false } for the corrupt case so callers do not treat it as
// ownerless.
export function readOwner(value) {
  if (value === undefined || value === null) return { ok: true, owner: null };
  if (typeof value === "string" && value.trim() !== "") return { ok: true, owner: value };
  return { ok: false, owner: null };
}

// Display strings: anything that is not a string becomes "" instead of "[object Object]".
export function metaText(value) {
  return typeof value === "string" ? value : "";
}

// Timestamps are stored as epoch millis (KV) or SQLite datetime text (D1). Keep either
// usable type; wrong-typed values become "".
export function metaTimestamp(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return "";
}

// Byte sizes are non-negative finite numbers; numeric strings from a hand-repaired D1 row
// are accepted, everything else becomes 0 so quota/listing arithmetic stays numeric.
export function metaSize(value) {
  const n = typeof value === "number"
    ? value
    : (typeof value === "string" && value.trim() !== "" ? Number(value) : NaN);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// R2 object keys must be strings; a wrong-typed key is treated as absent so the caller
// can use its legacy-key fallback instead of passing a non-string to R2.
export function metaBlobKey(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

// Snapshot expiry is written as epoch milliseconds. A missing or wrong-typed value is
// returned as null so the caller can fail closed rather than compare against NaN.
export function metaExpiry(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
