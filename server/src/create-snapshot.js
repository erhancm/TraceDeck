// Share-link creation — POST /api/snapshots (Access-authenticated).
//
// Lives in its own module so it can be unit-tested: index.js imports the viewer HTML
// through `with { type: "text" }`, which Node's ESM loader cannot load.
//
// The per-IP throttle runs BEFORE verifyAccess() (own "snap" bucket): this route
// verifies an Access JWT, and an unthrottled caller could force RSA key imports /
// JWKS refreshes with junk tokens at line speed (same pattern as /api/me).

import { verifyAccess } from "./access.js";
import { json, rateLimited } from "./lib/http.js";
import { maxSnapshotBytes } from "./lib/limits.js";
import { checkRateLimit } from "./lib/ratelimit.js";
import { readBoundedBody } from "./lib/body.js";
import { generateToken, sha256Hex } from "./lib/tokens.js";

// Only the scheme + host of SHARE_BASE_URL are used, so a misconfigured path or
// trailing slash cannot leak into the returned link.
export function normalizeShareBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch (e) {
    return "";
  }
}

export async function createSnapshot(request, env) {
  const rl = await checkRateLimit(request, env, "snap");
  if (!rl.ok) return rateLimited(rl.retryAfter);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);

  const maxBytes = maxSnapshotBytes(env);

  // Stream the body with a hard cap: a declared Content-Length over the limit is refused
  // before any read, and a chunked/forged-length body is cancelled as soon as it crosses
  // the cap instead of being buffered whole.
  const read = await readBoundedBody(request, maxBytes);
  if (read.error) return json({ error: "invalid body" }, 400);
  if (read.tooLarge) return json({ error: "snapshot too large", size: read.size, maxBytes }, 413);
  const body = read.buf;
  if (!body || body.byteLength === 0) return json({ error: "empty body" }, 400);

  const hasPassword = request.headers.get("x-snapshot-encrypted") === "1";
  let expiryDays = parseInt(request.headers.get("x-expiry-days") || env.DEFAULT_EXPIRY_DAYS || "30", 10);
  if (!Number.isFinite(expiryDays) || expiryDays <= 0 || expiryDays > 365) expiryDays = 30;

  const token = generateToken();
  const hash = await sha256Hex(token);
  const ttlSeconds = expiryDays * 24 * 60 * 60;
  const expiresAt = Date.now() + ttlSeconds * 1000;

  await env.SNAP_R2.put(hash, body);
  try {
    await env.SNAP_KV.put(
      hash,
      JSON.stringify({ expiresAt, size: body.byteLength, hasPassword, createdAt: Date.now(), owner: auth.email }),
      { expirationTtl: ttlSeconds }
    );
  } catch (err) {
    // No token is returned for a failed create, so the blob above would be an
    // unreachable orphan. Remove it before surfacing the error.
    await env.SNAP_R2.delete(hash).catch(() => {});
    throw err;
  }

  const origin = new URL(request.url).origin;
  const shareBase = normalizeShareBaseUrl(env.SHARE_BASE_URL) || origin;
  return json({
    token,
    url: `${shareBase}/v/${token}`,
    expiresAt,
    hasPassword,
    size: body.byteLength,
    owner: auth.email,
  });
}
