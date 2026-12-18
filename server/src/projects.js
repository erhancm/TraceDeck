// v1 project routes — create, fetch, list and delete saved projects with an owner check.
//
// These handlers live in their own module so they can be unit-tested: index.js imports the
// viewer HTML through `with { type: "text" }`, which Node's ESM loader cannot load. Every
// response goes through json() / securityHeaders() from lib/http.js like the rest of the
// Worker, so no route here needs its own header set.

import { verifyAccess } from "./access.js";
import { encodeHeaderText, json, rateLimited, safeHeaderValue, securityHeaders } from "./lib/http.js";
import { maxSnapshotBytes } from "./lib/limits.js";
import { parseMeta, readOwner, metaText, metaTimestamp, metaSize, metaBlobKey } from "./lib/meta.js";
import { checkRateLimit } from "./lib/ratelimit.js";
import { nameFromHeader } from "./lib/name.js";
import { readBoundedBody } from "./lib/body.js";
import { generateToken, sha256Hex, isValidTokenFormat } from "./lib/tokens.js";
import { sweepStagingKeys } from "./lib/staging-keys.js";
import {
    SAVE_WAIT_MS,
    recoverStalePending,
    insertProjectTombstone,
    clearProjectTombstone,
    drainPendingSaves,
} from "./lib/project-guard.js";

// v1 claims the same pending slot v2 uses so a v2 save waits for an in-flight v1
// overwrite (and vice versa). It keeps the legacy metadata columns visible until the
// blobs are written; the tombstone guard stops an overwrite from recreating a row while
// a delete is still cleaning up its keys.
const CLAIM_LEGACY_PROJECT_SQL = `INSERT INTO projects (id, name, size, owner, created_at, updated_at, pending, pending_name, pending_size, committed, pending_at, pending_blob_key) SELECT ?, ?, ?, ?, datetime('now'), datetime('now'), 1, ?, ?, 0, ?, ? WHERE NOT EXISTS (SELECT 1 FROM project_tombstones WHERE id = ? AND owner = ? AND created_at > datetime('now', '-5 minutes')) ON CONFLICT(id) DO UPDATE SET pending_name = excluded.pending_name, pending_size = excluded.pending_size, pending = projects.pending + 1, pending_at = excluded.pending_at, pending_blob_key = excluded.pending_blob_key WHERE (projects.owner = excluded.owner OR projects.owner IS NULL) AND projects.pending = 0`;

const COMMIT_LEGACY_PROJECT_SQL = `UPDATE projects SET name = pending_name, size = pending_size, committed = 1, pending = 0, pending_name = NULL, pending_size = NULL, pending_at = NULL, blob_key = pending_blob_key, pending_blob_key = NULL, updated_at = datetime('now') WHERE id = ? AND owner = ? AND pending > 0 AND pending_at = ?`;

const RELEASE_LEGACY_PROJECT_SQL = `UPDATE projects SET pending = 0, pending_name = NULL, pending_size = NULL, pending_at = NULL, pending_blob_key = NULL WHERE id = ? AND owner = ? AND pending > 0 AND pending_at = ?`;

// Readers wait briefly for an in-flight save to commit its metadata/blob together.
// Without this, a pending first save or a legacy-row overwrite could expose
// committed=0 rows or new legacy-key bytes paired with old metadata.
const READ_WAIT_MS = 2000;

// Resolve what a v1 reader may see for an id from D1: wait (bounded) for any pending
// save to settle, hide uncommitted rows, and return the committed row snapshot. Rows
// absent from D1 fall back to the KV metadata migration path (`row: null, legacy: true`).
async function waitForReadableProject(env, projectId, deadline = Date.now() + READ_WAIT_MS) {
  if (!env.PROJECT_DB) return { ok: true, row: null, legacy: true };
  let delay = 10;
  for (;;) {
    let row;
    try {
      row = await env.PROJECT_DB.prepare(
        "SELECT owner, name, size, created_at, updated_at, blob_key, pending, committed FROM projects WHERE id = ?"
      ).bind(projectId).first();
    } catch (e) {
      return { ok: true, row: null, legacy: true };
    }
    if (!row) return { ok: true, row: null, legacy: true };
    if ((row.pending || 0) > 0) {
      if (row.owner && await recoverStalePending(env, projectId, row.owner)) continue;
      if (Date.now() >= deadline) return { ok: false, busy: true };
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(1, deadline - Date.now()))));
      delay = Math.min(delay * 2, 100);
      continue;
    }
    if (row.committed === 0) return { ok: true, row: null, hidden: true };
    return { ok: true, row };
  }
}

async function claimLegacyProject(env, { projectId, name, size, owner, pendingBlobKey }) {
  const deadline = Date.now() + SAVE_WAIT_MS;
  let delay = 10;
  for (;;) {
    const pendingAt = Date.now();
    const claim = await env.PROJECT_DB.prepare(CLAIM_LEGACY_PROJECT_SQL)
      .bind(projectId, name, size, owner, name, size, pendingAt, pendingBlobKey, projectId, owner)
      .run();
    if (claim && claim.meta && claim.meta.changes > 0) return { ok: true, pendingAt };

    const row = await env.PROJECT_DB.prepare(
      "SELECT owner, pending, pending_at FROM projects WHERE id = ?"
    ).bind(projectId).first().catch(() => null);
    if (row && row.owner != null && row.owner !== owner) return { ok: false, notFound: true };
    if (row && (row.pending || 0) > 0) {
      if (await recoverStalePending(env, projectId, owner, pendingAt)) continue;
      if (Date.now() >= deadline) return { ok: false, conflict: true };
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 100);
      continue;
    }
    // Row missing (delete tombstone active) or another guard blocked the claim.
    return { ok: false, conflict: true };
  }
}

async function commitLegacyProject(env, projectId, owner, pendingAt) {
  return env.PROJECT_DB.prepare(COMMIT_LEGACY_PROJECT_SQL)
    .bind(projectId, owner, pendingAt).run();
}

async function releaseLegacyClaim(env, projectId, owner, pendingAt) {
  await env.PROJECT_DB.prepare(RELEASE_LEGACY_PROJECT_SQL)
    .bind(projectId, owner, pendingAt).run().catch(() => {});
}

// Undo a failed legacy save: a brand-new uncommitted row is removed together with the
// legacy blobs already written, so it neither stays as a hidden ghost row (counted in
// owner storage) nor leaves orphaned bytes. An overwrite just releases its pending
// target so readers keep the committed metadata. The tombstone stops a new claim from
// starting while keys are cleaned, and the pending_at fences keep a stale rollback from
// touching a newer claim.
async function rollbackLegacyClaim(env, projectId, owner, pendingAt, pendingBlobKey) {
  if (env.PROJECT_DB) {
    const marked = await insertProjectTombstone(env, projectId, owner);
    try {
      const removed = await env.PROJECT_DB.prepare(
        "DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0 AND pending > 0 AND pending_at = ?"
      ).bind(projectId, owner, pendingAt).run().catch(() => null);
      if (removed && removed.meta && removed.meta.changes > 0) {
        await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
        await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
        const hash = await sha256Hex(projectId);
        await env.SNAP_R2.delete(hash).catch(() => {});
        await env.SNAP_KV.delete("proj:" + hash).catch(() => {});
        return;
      }
      await releaseLegacyClaim(env, projectId, owner, pendingAt);
    } finally {
      if (marked) await clearProjectTombstone(env, projectId, owner);
    }
  }
  await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
}

// What the store knows about a project id: whether it exists at all, and its recorded
// owner. D1 is the source of truth; the KV metadata (Phase A records) is the migration
// window fallback. Older records may predate owner tracking altogether and come back as
// { exists: true, owner: null }.
export async function projectState(env, projectId, hash) {
  let exists = false;
  let owner = null;
  let unavailable = false;
  let blobKey = null;
  let pendingBlobKey = null;
  let corruptOwner = false;
  if (env.PROJECT_DB) {
    try {
      const existing = await env.PROJECT_DB.prepare(
        "SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?"
      ).bind(projectId).first();
      if (existing) {
        exists = true;
        const parsedOwner = readOwner(existing.owner);
        if (parsedOwner.ok) owner = parsedOwner.owner;
        else corruptOwner = true;
        blobKey = metaBlobKey(existing.blob_key);
        pendingBlobKey = metaBlobKey(existing.pending_blob_key);
      }
    } catch (e) {
      // D1 may not be configured yet; fall through to the KV check below
      unavailable = true;
    }
  }
  // A present but wrong-typed (or empty) owner is corrupt metadata, not an ownerless
  // legacy record: fail closed instead of letting `value || null` hand the project to
  // the next signed-in caller.
  if (corruptOwner) {
    unavailable = true;
  } else if (owner === null) {
    try {
      const metaRaw = await env.SNAP_KV.get("proj:" + hash);
      if (metaRaw) {
        const meta = parseMeta(metaRaw, "project metadata");
        if (meta) {
          exists = true;
          const parsedOwner = readOwner(meta.owner);
          if (parsedOwner.ok) {
            owner = parsedOwner.owner;
            blobKey = blobKey || metaBlobKey(meta.blobKey);
          } else {
            unavailable = true;
          }
        } else {
          // Corrupt metadata cannot prove ownership: fail closed instead of
          // treating the record as an ownerless legacy project.
          unavailable = true;
        }
      }
    } catch (e) { unavailable = true; }
  }
  return { exists, owner, unavailable, blobKey, pendingBlobKey };
}

// Recorded owner of a project id, or null when nothing (or no owner) knows it.
export async function projectOwner(env, projectId, hash) {
  return (await projectState(env, projectId, hash)).owner;
}

export async function createProject(request, env) {
  // Same per-IP throttle as the share-link endpoint, and before verifyAccess(): a save
  // writes two R2 objects plus KV/D1 rows and verifies an Access token, so one client
  // must not be able to force JWT/RSA work or writes at will.
  const rl = await checkRateLimit(request, env, "project");
  if (!rl.ok) return rateLimited(rl.retryAfter);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);

  const maxBytes = maxSnapshotBytes(env);

  // Stream the body with a hard cap: a declared Content-Length over the limit is refused
  // before any read, and a chunked/forged-length body is cancelled as soon as it crosses
  // the cap instead of being buffered whole.
  const read = await readBoundedBody(request, maxBytes);
  if (read.error) return json({ error: "invalid body" }, 400);
  if (read.tooLarge) return json({ error: "project too large", size: read.size, maxBytes }, 413);
  const body = read.buf;
  if (!body || body.byteLength === 0) return json({ error: "empty body" }, 400);

  // Client can provide an existing project ID to overwrite (PUT semantics)
  const projectId = request.headers.get("x-project-id") || generateToken();
  if (!isValidTokenFormat(projectId)) return json({ error: "invalid project id" }, 400);

  // The app sends `x-project-name` percent-encoded. Passing it straight through stored
  // control characters (%00/%0A/%7F), accepted blank names, and `substring(0, 200)` cut
  // an emoji at the cap into a lone surrogate — the v2 route already rejects these;
  // both routes now share the same cleaner.
  const headerName = nameFromHeader(request.headers.get("x-project-name"));
  if (headerName === null) return json({ error: "invalid x-project-name header" }, 400);
  const name = headerName || "Untitled Project";
  const hash = await sha256Hex(projectId);

  // If this id already exists, only its owner may overwrite it. Another owner's project
  // answers "not found" (like fetchProject) so this route never confirms that an id is
  // taken by someone else.
  const existing = await projectState(env, projectId, hash);
  if (existing.unavailable && !existing.owner) {
    // Ownership could not be verified (store error or corrupt legacy metadata).
    // Refuse the write without revealing whether the id exists.
    return json({ error: "not found" }, 404);
  }
  if (existing.owner && existing.owner !== auth.email) {
    return json({ error: "not found" }, 404);
  }

  // Claim/update the D1 row first. The guarded upsert closes the same-id race:
  // two concurrent creates both passed the read above, and the old INSERT hit
  // the UNIQUE constraint (swallowed silently, leaving stale metadata). The
  // owner guard also stops a racing foreign create from overwriting the row
  // and, because it runs before the R2 writes, from clobbering the blob. The
  // pending claim serializes with v2 saves while the legacy R2 keys are written.
  let d1Saved = false;
  let pendingAt = null;
  const pendingBlobKey = "projects/" + projectId + "/" + generateToken();
  let previousBlobKey = null;
  let previousPendingBlobKey = existing.pendingBlobKey || null;
  if (previousPendingBlobKey === pendingBlobKey) previousPendingBlobKey = null;
  if (env.PROJECT_DB) {
    let claim = null;
    try {
      claim = await claimLegacyProject(env, {
        projectId, name, size: body.byteLength, owner: auth.email, pendingBlobKey,
      });
    } catch (e) {
      // D1 may not be configured yet; silently fall back to KV-only
    }
    if (claim && !claim.ok) {
      if (claim.notFound) return json({ error: "not found" }, 404);
      return json({ error: "save conflict, please retry" }, 409);
    }
    if (claim && claim.ok) {
      pendingAt = claim.pendingAt;
      d1Saved = true;
      try {
        const row = await env.PROJECT_DB.prepare(
          "SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?"
        ).bind(projectId).first();
        previousBlobKey = metaBlobKey(row && row.blob_key);
      } catch (e) { /* old per-claim keys will just be cleaned by a later v2 save */ }
    }
  }

  if (d1Saved) {
    // Stage the new bytes under the per-claim key first, then commit metadata (which
    // flips name/size and blob_key to the staged key atomically). The shared legacy
    // keys are refreshed only after the commit, so a failed save/overwrite can never
    // leave new bytes under the legacy key while the committed row describes the old
    // project (readers prefer blob_key; legacy keys are kept for older readers).
    let committed = null;
    try {
      await env.SNAP_R2.put(pendingBlobKey, body);
      committed = await commitLegacyProject(env, projectId, auth.email, pendingAt)
        .catch(() => commitLegacyProject(env, projectId, auth.email, pendingAt));
    } catch (err) {
      await rollbackLegacyClaim(env, projectId, auth.email, pendingAt, pendingBlobKey);
      throw err;
    }
    if (!committed || !committed.meta || committed.meta.changes === 0) {
      // Lease lost and recovered while the blobs were being written: do not report
      // success over metadata this save no longer owns.
      await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
      return json({ error: "save conflict, please retry" }, 409);
    }

    // The new bytes are committed. Refresh the legacy blob keys best-effort for
    // older readers, remove the previous per-claim blobs so they do not leak in R2,
    // then write KV metadata as legacy best-effort.
    await env.SNAP_R2.put("projects/" + projectId, body).catch(() => {});
    await env.SNAP_R2.put(hash, body).catch(() => {});
    if (previousBlobKey) await env.SNAP_R2.delete(previousBlobKey).catch(() => {});
    if (previousPendingBlobKey && previousPendingBlobKey !== pendingBlobKey) {
      await env.SNAP_R2.delete(previousPendingBlobKey).catch(() => {});
    }
    await env.SNAP_KV.put(
      "proj:" + hash,
      JSON.stringify({
        name,
        size: body.byteLength,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        owner: auth.email,
      })
    ).catch(() => {});
  } else {
    // KV is the only metadata store when D1 is unavailable. Stage the new bytes under a
    // per-save key and commit by writing the KV record that points at them; the shared
    // legacy keys are refreshed afterwards best-effort. A failed metadata put removes
    // only the staged blob, so an overwrite keeps the previous metadata and bytes.
    const stagedKey = pendingBlobKey;
    await env.SNAP_R2.put(stagedKey, body);
    try {
      await env.SNAP_KV.put(
        "proj:" + hash,
        JSON.stringify({
          name,
          size: body.byteLength,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          owner: auth.email,
          blobKey: stagedKey,
        })
        // No expirationTtl — projects persist until explicitly deleted
      );
    } catch (err) {
      await env.SNAP_R2.delete(stagedKey).catch(() => {});
      throw err;
    }
    await env.SNAP_R2.put("projects/" + projectId, body).catch(() => {});
    await env.SNAP_R2.put(hash, body).catch(() => {});
    if (existing.blobKey && existing.blobKey !== stagedKey) {
      await env.SNAP_R2.delete(existing.blobKey).catch(() => {});
    }
  }

  return json({
    id: projectId,
    name,
    size: body.byteLength,
    owner: auth.email,
    updatedAt: Date.now(),
  });
}

export async function fetchProject(request, projectId, env) {
  // Throttle first (own "project-read" bucket) so junk tokens never reach verifyAccess().
  const rl = await checkRateLimit(request, env, "project-read");
  if (!rl.ok) return rateLimited(rl.retryAfter);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);

  if (!isValidTokenFormat(projectId)) return json({ error: "not found" }, 404);
  const hash = await sha256Hex(projectId);

  // Wait for an in-flight save on this id to settle and hide uncommitted rows, so a
  // download never pairs uncommitted/partial bytes with the previous metadata.
  const gate = await waitForReadableProject(env, projectId);
  if (!gate.ok) return json({ error: "save in progress, please retry" }, 409);
  if (gate.hidden) return json({ error: "not found" }, 404);

  // Only the owner may download. Another owner's project answers "not found" so the
  // route does not confirm that an id exists (matching the v2 download route).
  const rowOwner = gate.row ? readOwner(gate.row.owner) : { ok: true, owner: null };
  if (!rowOwner.ok) return json({ error: "not found" }, 404);
  const state = gate.row
    ? {
      exists: true,
      owner: rowOwner.owner,
      unavailable: false,
      blobKey: metaBlobKey(gate.row.blob_key),
      pendingBlobKey: null,
    }
    : await projectState(env, projectId, hash);
  // A missing metadata record means the project was deleted (even if a best-effort
  // R2 delete left a blob behind), and an unreadable one cannot prove ownership.
  // Both answer 404, matching the other not-found paths.
  if (!state.exists || (state.unavailable && !state.owner)) return json({ error: "not found" }, 404);
  if (state.owner && state.owner !== auth.email) return json({ error: "not found" }, 404);
  if (gate.row && !state.owner) {
    // A legacy D1 row may have no owner while its KV record still names one; preserve
    // the same owner boundary/corrupt-metadata refusal projectState applies.
    try {
      const metaRaw = await env.SNAP_KV.get("proj:" + hash);
      if (metaRaw) {
        const meta = parseMeta(metaRaw, "project metadata");
        if (!meta) return json({ error: "not found" }, 404);
        const metaOwner = readOwner(meta.owner);
        if (!metaOwner.ok) return json({ error: "not found" }, 404);
        if (metaOwner.owner && metaOwner.owner !== auth.email) return json({ error: "not found" }, 404);
      }
    } catch (e) {
      return json({ error: "not found" }, 404);
    }
  }

  // Prefer a v2 committed per-claim blob key; legacy rows fall back to the shared
  // projects/<id> key and then the old hash key (Phase A migration).
  let obj = state.blobKey ? await env.SNAP_R2.get(state.blobKey) : await env.SNAP_R2.get("projects/" + projectId);
  if (!obj && !state.blobKey) {
    obj = await env.SNAP_R2.get(hash);
  }
  if (!obj) return json({ error: "not found" }, 404);

  // Try to get metadata from D1 first, fall back to KV
  let name = "";
  let updatedAt = "";
  if (gate.row) {
    name = metaText(gate.row.name);
    updatedAt = String(metaTimestamp(gate.row.updated_at) || "");
  } else if (env.PROJECT_DB) {
    try {
      const meta = await env.PROJECT_DB.prepare(
        "SELECT name, updated_at FROM projects WHERE id = ?"
      ).bind(projectId).first();
      if (meta) {
        name = metaText(meta.name);
        updatedAt = String(metaTimestamp(meta.updated_at) || "");
      }
    } catch (e) { /* fallback to KV */ }
  }
  if (!name) {
    const metaRaw = await env.SNAP_KV.get("proj:" + hash);
    if (metaRaw) {
      try {
        const meta = parseMeta(metaRaw, "project metadata");
        if (meta) {
          name = metaText(meta.name);
          updatedAt = String(metaTimestamp(meta.updatedAt) || metaTimestamp(meta.createdAt) || "");
        }
      } catch (e) {}
    }
  }

  return new Response(obj.body, {
    status: 200,
    headers: securityHeaders({
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "identity",
      "Cache-Control": "private, no-store",
      "X-Project-Name": encodeHeaderText(name),
      "X-Project-Updated": safeHeaderValue(updatedAt),
    }),
  });
}

export async function listProjects(request, env) {
  // Throttle first (own "project-read" bucket) so junk tokens never reach verifyAccess().
  const rl = await checkRateLimit(request, env, "project-read");
  if (!rl.ok) return rateLimited(rl.retryAfter);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);

  // KV doesn't support listing by prefix natively in Workers, so the client
  // tracks its own project IDs in localStorage. This endpoint just verifies
  // which IDs still exist and returns their metadata.
  const idsHeader = request.headers.get("x-project-ids") || "";
  // Bound the client-supplied id list so a single request cannot force an unbounded
  // number of SHA-256 hashes and KV lookups (DoS). Oversized input is rejected
  // outright rather than silently truncated, so the client learns the cap.
  if (idsHeader.length > 8192) return json({ error: "too many project ids" }, 400);
  const candidateIds = idsHeader.split(",").map(s => s.trim()).filter(Boolean);
  if (candidateIds.length > 200) return json({ error: "too many project ids" }, 400);
  const results = [];
  const deadline = Date.now() + READ_WAIT_MS;

  for (const pid of candidateIds) {
    if (!isValidTokenFormat(pid)) continue;
    const hash = await sha256Hex(pid);
    try {
      // Wait for any pending save to settle and hide uncommitted rows before listing.
      const gate = await waitForReadableProject(env, pid, deadline);
      if (!gate.ok || gate.hidden) continue;
      // Existence and ownership come from projectState(), the same policy fetch/delete
      // use (D1 first, KV metadata as the migration fallback). Reading only KV metadata
      // here let a record whose KV row had no owner but whose D1 row did belong to
      // somebody else be listed to everybody — the other v1 routes hide it. That also
      // made the listing an existence oracle for such records.
      const state = await projectState(env, pid, hash);
      if (!state.exists) continue;
      if (state.unavailable && !state.owner) continue;
      if (state.owner && state.owner !== auth.email) continue;
      if (gate.row && metaText(gate.row.name)) {
        // The committed D1 row is the authoritative metadata; the KV record is written
        // after commit and can lag briefly behind it. A row whose name is not a usable
        // string falls through to KV instead of being listed as "[object Object]".
        results.push({
          id: pid,
          name: metaText(gate.row.name),
          size: metaSize(gate.row.size),
          createdAt: metaTimestamp(gate.row.created_at),
          updatedAt: metaTimestamp(gate.row.updated_at),
          owner: state.owner || auth.email,
        });
        continue;
      }
      const metaRaw = await env.SNAP_KV.get("proj:" + hash);
      if (metaRaw) {
        const meta = parseMeta(metaRaw, "project metadata");
        if (!meta) continue;
        results.push({
          id: pid,
          name: metaText(meta.name),
          size: metaSize(meta.size),
          createdAt: metaTimestamp(meta.createdAt),
          updatedAt: metaTimestamp(meta.updatedAt),
          owner: state.owner || undefined,
        });
      }
    } catch (e) { /* skip */ }
  }

  return json(results);
}

export async function deleteProject(request, projectId, env) {
  // Throttle first (shared "project" write bucket) so junk tokens never reach verifyAccess().
  const rl = await checkRateLimit(request, env, "project");
  if (!rl.ok) return rateLimited(rl.retryAfter);

  const auth = await verifyAccess(request, env);
  if (!auth.ok) return json({ error: auth.error || "unauthorized" }, auth.status || 401);

  if (!isValidTokenFormat(projectId)) return json({ error: "not found" }, 404);
  const hash = await sha256Hex(projectId);

  // Unknown ids and another owner's ids must answer identically, or the route becomes an
  // existence oracle: the old code answered 200 {ok:true} for a missing id and 404 for a
  // foreign one, which confirmed that an id existed. Both now answer "not found", the
  // same policy the v2 delete and the v1 read routes use. Pre-owner legacy records
  // (exists, no owner) stay deletable, matching how they are still readable.
  const existing = await projectState(env, projectId, hash);
  if (!existing.exists || (existing.owner && existing.owner !== auth.email) || (existing.unavailable && !existing.owner)) {
    return json({ error: "not found" }, 404);
  }

  // Tombstone the id and drain any v2 save that already claimed the row, so no writer
  // can land a blob after cleanup and the latest per-claim key is captured below.
  const tombOwner = existing.owner || auth.email;
  let marked = false;
  if (env.PROJECT_DB) {
    marked = await insertProjectTombstone(env, projectId, tombOwner);
  }
  try {
    let cleanupState = existing;
    if (env.PROJECT_DB) {
      await drainPendingSaves(env, projectId, tombOwner);
      // No new claim can start under the tombstone and pending is drained; re-read the
      // row so a save that committed while we waited has its blob key cleaned too.
      cleanupState = await projectState(env, projectId, hash);
      // Phase A: Remove from D1 (if available)
      await env.PROJECT_DB.prepare("DELETE FROM projects WHERE id = ?").bind(projectId).run();
    }

    // Remove from R2 (v2 per-claim key if any, plus the legacy shared/hash keys)
    if (cleanupState.blobKey) await env.SNAP_R2.delete(cleanupState.blobKey).catch(() => {});
    if (cleanupState.pendingBlobKey) await env.SNAP_R2.delete(cleanupState.pendingBlobKey).catch(() => {});
    await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
    await env.SNAP_R2.delete(hash).catch(() => {});
    if (env.PROJECT_DB) {
      // Tombstone blocks new claims and pending is drained, so every remaining
      // per-claim staging key under the prefix is unreferenced.
      await sweepStagingKeys(env, projectId);
    } else {
      await sweepStagingKeys(env, projectId, { olderThanMs: 120000 });
    }

    // Remove from KV
    // A failed KV delete leaves a ghost entry in listProjects (KV is the v1 listing
    // source), so surface the failure; a retry finds the KV record and finishes it.
    await env.SNAP_KV.delete("proj:" + hash);
  } catch (err) {
    if (marked) await clearProjectTombstone(env, projectId, tombOwner);
    throw err;
  }
  if (marked) await clearProjectTombstone(env, projectId, tombOwner);

  return json({ ok: true });
}
