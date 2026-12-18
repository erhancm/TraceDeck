// Share-link read and revocation — GET/DELETE /api/snapshots/:token.
//
// GET is a capability URL: anyone holding the token can fetch the blob and is not
// authenticated (the viewer loads it from the share page). Its 404/410 answers must be
// indistinguishable from each other for malformed, unknown and unreadable records, and
// every read error uses the shared JSON/header helpers from lib/http.js.
//
// createSnapshot records the creator's email in the KV metadata. Revoking used to require
// only *some* signed-in user, so a team member who had the link (it is easy to forward)
// could destroy a colleague's link. Reading a link is a capability (anyone holding the
// token can fetch the blob), but destroying it is an owner action — the same rule the v1
// project routes apply. Records without a recorded owner fail closed; they simply expire.
//
// The per-IP throttle runs BEFORE verifyAccess() (like /api/me): this route verifies an
// Access JWT, and an unthrottled caller could force RSA key imports / a JWKS refresh with
// junk tokens at line speed. Its own bucket keeps revocation from spending upload budget.
//
// Lives in its own module because index.js imports the viewer HTML through
// `with { type: "text" }`, which Node's ESM loader cannot load; this file is unit-tested
// in tests/js/snapshot-revoke.test.js.

import { verifyAccess } from "./access.js";
import { json, rateLimited, securityHeaders } from "./lib/http.js";
import { parseMeta, metaExpiry } from "./lib/meta.js";
import { checkRateLimit } from "./lib/ratelimit.js";
import { sha256Hex, isValidTokenFormat } from "./lib/tokens.js";

export async function fetchSnapshot(token, env) {
  if (!isValidTokenFormat(token)) return json({ error: "not found" }, 404);
  const hash = await sha256Hex(token);

  // A capability read never surfaces storage errors: a failed metadata/blob lookup
  // answers the same 404 as an unknown token instead of a 500 that would confirm the
  // token is well-formed and stored (same fail-closed rule as project reads).
  let metaRaw;
  try {
    metaRaw = await env.SNAP_KV.get(hash);
  } catch {
    return json({ error: "not found" }, 404);
  }
  if (!metaRaw) return json({ error: "not found" }, 404);
  const meta = parseMeta(metaRaw, "snapshot metadata");
  if (!meta) return json({ error: "not found" }, 404);
  const expiresAt = metaExpiry(meta.expiresAt);
  if (expiresAt === null) {
    // Every snapshot written by this Worker records a numeric expiry. A missing or
    // wrong-typed one cannot prove the link is still live; serving it would compare
    // Date.now() against NaN or a string and keep an expired share accessible forever.
    // Fail closed like unreadable JSON: 404, no blob, and no cleanup of unverified data.
    console.warn("ignoring malformed snapshot metadata: missing or non-numeric expiresAt");
    return json({ error: "not found" }, 404);
  }
  if (Date.now() > expiresAt) {
    // Best-effort cleanup; KV TTL will also expire it. Delete the blob first and keep
    // the KV row until that succeeds: removing metadata while the blob delete failed
    // would leave an orphan with no record left to trigger a retry.
    try {
      await env.SNAP_R2.delete(hash);
      await env.SNAP_KV.delete(hash);
    } catch {}
    return json({ error: "expired" }, 410);
  }

  let obj;
  try {
    obj = await env.SNAP_R2.get(hash);
  } catch {
    return json({ error: "not found" }, 404);
  }
  if (!obj) return json({ error: "not found" }, 404);

  return new Response(obj.body, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity", // body is gzip *content*, decompressed by the client loader
      "Cache-Control": "private, no-store",
      "X-Snapshot-Encrypted": meta.hasPassword === true ? "1" : "0",
    }),
  });
}

// GET /api/snapshots/:token handler: per-IP throttle before any KV/R2 work, then the
// capability fetch. Public (no Access check) — the token is the capability.
export async function readSnapshot(request, token, env) {
  const rl = await checkRateLimit(request, env, "snap-read");
  if (!rl.ok) return rateLimited(rl.retryAfter);
  return await fetchSnapshot(token, env);
}

export async function deleteSnapshot(request, token, env) {
  const rl = await checkRateLimit(request, env, "snap-revoke");
  if (!rl.ok) return rateLimited(rl.retryAfter);
  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);
  if (!isValidTokenFormat(token)) return json({ error: "not found" }, 404);
  const hash = await sha256Hex(token);

  // Read the metadata first: nothing is deleted until the caller is confirmed as owner.
  // A failed lookup is treated like unreadable metadata: 404, nothing deleted, retryable.
  let metaRaw;
  try {
    metaRaw = await env.SNAP_KV.get(hash);
  } catch {
    return json({ error: "not found" }, 404);
  }
  if (!metaRaw) return json({ error: "not found" }, 404);
  // Unreadable metadata cannot be matched against the caller, so the link is not
  // provably theirs: answer 404 like an unknown token rather than throw (500) or 403
  // (which would confirm the row exists).
  const meta = parseMeta(metaRaw, "snapshot metadata");
  if (!meta) return json({ error: "not found" }, 404);
  if (typeof meta.owner !== "string" || meta.owner !== auth.email) {
    return json({ error: "forbidden" }, 403);
  }

  // The KV row is the authority (GET checks it before R2), so its delete must not be
  // swallowed: answering { ok: true } while the record survives would tell the owner
  // the link is dead when it is still readable. A retry finds the row and finishes.
  // The blob cleanup is best-effort; once the KV row is gone the blob is unreachable.
  await env.SNAP_R2.delete(hash).catch(() => {});
  await env.SNAP_KV.delete(hash);
  return json({ ok: true });
}
