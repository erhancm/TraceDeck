// v2 project routes — project blobs and metadata in D1/R2/KV, owner-scoped.
//
//   GET    /api/v2/limits                  caps this deployment enforces
//   GET    /api/v2/projects                list (?folder=:id | ?folder=all | root)
//   GET    /api/v2/projects/:id            download project blob
//   POST   /api/v2/projects                save/create project (with x-folder-id)
//   DELETE /api/v2/projects/:id            delete project
//   PATCH  /api/v2/projects/:id/move       move project { folder_id }
//   PATCH  /api/v2/projects/:id/rename     rename project { name }

import { sizeCaps } from "../lib/limits.js";
import { generateToken, sha256Hex, isValidTokenFormat } from "../lib/tokens.js";
import { json, securityHeaders } from "../lib/http.js";
import { nameFromHeader } from "../lib/name.js";
import { readBoundedBody } from "../lib/body.js";
import { sweepStagingKeys } from "../lib/staging-keys.js";
import { metaText, metaTimestamp, metaSize, metaBlobKey } from "../lib/meta.js";
import {
    PENDING_LEASE_MS,
    SAVE_WAIT_MS,
    recoverStalePending,
    insertProjectTombstone,
    clearProjectTombstone,
    drainPendingSaves,
} from "../lib/project-guard.js";
export { PENDING_LEASE_MS };
import {
    requireAuth,
    readJsonBody,
    folderRefFromBody,
    nameFromBody,
    tooLargeResponse,
    folderOwnedBy,
} from "./shared.js";

// One atomic statement claims the row and enforces the per-owner storage quota in the
// same SQLite write. The WHERE guard sums the owner's other projects, so two concurrent
// uploads serialize at this write instead of both passing a separate SUM check and
// jointly exceeding MAX_OWNER_STORAGE_BYTES. The ON CONFLICT owner guard is unchanged:
// another owner's id still answers "not found" and writes nothing.
// The folder membership guard runs inside the same statement as the quota guard and
// the row write: a folder deleted after the handler's fast pre-check cannot be
// referenced by a racing create/overwrite, so no project is left pointing at a
// missing folder (hidden from both root and folder listings). The parameter order is
// kept (claim fields first, guards after) so diagnostics and test fakes stay aligned.
// `pending` counts saves that claimed this row and have not finished writing blobs yet.
// A save bumps pending inside the same upsert and only claims when pending = 0: two
// overlapping saves of the same id serialize instead of interleaving their blob puts
// (which could leave row metadata from the last claim paired with bytes from the other
// save, or disagreeing new/legacy keys). A busy claim reports `busy` so the handler can
// wait briefly for the in-flight save to finish. Delete first inserts a short-lived row in
// project_tombstones (the NOT EXISTS guard here refuses new claims for that id), waits
// until pending=0, removes the D1 row, then cleans R2/KV while the tombstone still blocks
// new claims, and removes the tombstone last. That prevents a late save from resurrecting
// the row or writing orphan blobs after the delete cleanup.
// A pending claim is leased for PENDING_LEASE_MS: pending_at records when the current
// claim started, and commit/rollback only apply while pending_at still matches the claim
// that wrote the blobs. A worker that dies mid-save leaves its pending row behind; once
// the lease expires the claim/download/delete paths clear (or remove) that stale claim so
// the project is not locked out with 409 forever. A late zombie worker's commit finds a
// different timestamp (or pending=0) and cannot overwrite the recovered/new state.
// Blob writes go to a per-claim key (pending_blob_key) and only become live when the
// fenced commit flips blob_key to that key. A late zombie save that lost its lease can
// therefore only write/delete its own unreferenced key; it can never overwrite the
// recovered or newly committed bytes, and its failed commit removes the stray key.

const CLAIM_PROJECT_SQL = `INSERT INTO projects (id, name, folder_id, size, owner, pending, created_at, updated_at, pending_name, pending_folder_id, pending_size, committed, pending_at, pending_blob_key) SELECT ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'), ?, ?, ?, 0, ?, ? WHERE (SELECT COALESCE(SUM(CASE WHEN pending > 0 AND pending_size IS NOT NULL THEN pending_size ELSE size END), 0) FROM projects WHERE owner = ? AND id != ?) + ? <= ? AND (? IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ? AND owner = ?)) AND NOT EXISTS (SELECT 1 FROM project_tombstones WHERE id = ? AND owner = ? AND created_at > datetime('now', '-5 minutes')) ON CONFLICT(id) DO UPDATE SET pending_name = excluded.pending_name, pending_folder_id = excluded.pending_folder_id, pending_size = excluded.pending_size, pending = projects.pending + 1, pending_at = excluded.pending_at, pending_blob_key = excluded.pending_blob_key WHERE projects.owner = excluded.owner AND projects.pending = 0`;

// Atomically claim `projectId` if the owner's stored total plus `size` fits under the
// quota. Returns { ok: true } on write; { ok: false, notFound: true } for a foreign id;
// { ok: false, quota: true, currentTotal } when the cap blocks it. A quota that frees
// between the claim and the diagnostic read (concurrent delete) retries once.
async function claimProjectRow(env, { projectId, name, folderId, size, owner, maxOwnerBytes, pendingBlobKey }) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const pendingAt = Date.now();
        const claim = await env.PROJECT_DB.prepare(CLAIM_PROJECT_SQL)
            .bind(
                projectId, name, folderId, size, owner,
                name, folderId, size,
                pendingAt, pendingBlobKey,
                owner, projectId, size, maxOwnerBytes,
                folderId, folderId, owner,
                projectId, owner
            )
            .run();
        if (claim.meta.changes > 0) return { ok: true, pendingAt };

        // changes = 0 means either the quota guard blocked the insert or the id belongs
        // to another owner (ON CONFLICT DO UPDATE ... WHERE owner = excluded.owner false).
        const row = await env.PROJECT_DB.prepare("SELECT owner FROM projects WHERE id = ?")
            .bind(projectId).first();
        if (row && row.owner !== owner) return { ok: false, notFound: true };
        // Same-id save still writing its blobs: recover it if its lease expired, else
        // report busy so the caller can wait.
        if (row) {
            const inFlight = await env.PROJECT_DB.prepare(
                "SELECT pending FROM projects WHERE id = ? AND owner = ?"
            ).bind(projectId, owner).first();
            if (inFlight && (inFlight.pending || 0) > 0) {
                if (await recoverStalePending(env, projectId, owner, pendingAt)) continue;
                return { ok: false, busy: true };
            }
        }

        // changes = 0 with no foreign owner means the folder guard rejected the write
        // (the folder was deleted after the pre-check), or the quota just filled.
        if (folderId && !(await folderOwnedBy(env, folderId, owner))) {
            return { ok: false, folderMissing: true };
        }

        const totalRow = await env.PROJECT_DB.prepare(
            `SELECT COALESCE(SUM(CASE WHEN pending > 0 AND pending_size IS NOT NULL THEN pending_size ELSE size END), 0) AS total FROM projects WHERE owner = ? AND id != ?`
        ).bind(owner, projectId).first();
        const currentTotal = (totalRow && totalRow.total) || 0;
        if (currentTotal + size > maxOwnerBytes) return { ok: false, quota: true, currentTotal };
        // Under the cap again (space freed concurrently): retry the atomic claim.
    }
    return { ok: false, conflict: true };
}

// Another save of the same id is still writing its blobs. Wait for it to finish so the
// newer save's writes never interleave with the older one's, then claim the row. Bounded
// wait: if the other save is stuck, answer 409 so the client can retry instead of piling up.
async function claimProjectWithWait(env, opts) {
    const deadline = Date.now() + SAVE_WAIT_MS;
    let delay = 10;
    for (;;) {
        const claim = await claimProjectRow(env, opts);
        if (!claim.busy || Date.now() >= deadline) return claim;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 100);
    }
}

// Flip the pending metadata recorded at claim time into the visible columns in one
// statement, after every blob write has succeeded. The folder existence guard is
// re-checked here because a folder can be deleted while the blob write is in flight;
// the project then falls back to root instead of pointing at a missing folder.
async function commitProjectRow(env, projectId, owner, pendingAt) {
    return env.PROJECT_DB.prepare(
        `UPDATE projects SET name = pending_name, folder_id = CASE WHEN pending_folder_id IS NULL THEN NULL WHEN EXISTS (SELECT 1 FROM folders WHERE id = pending_folder_id AND owner = ?) THEN pending_folder_id ELSE NULL END, size = pending_size, pending = 0, committed = 1, blob_key = pending_blob_key, pending_name = NULL, pending_folder_id = NULL, pending_size = NULL, pending_at = NULL, pending_blob_key = NULL, updated_at = datetime('now') WHERE id = ? AND owner = ? AND pending > 0 AND pending_at = ?`
    ).bind(owner, projectId, owner, pendingAt).run();
}

// Undo a claim whose blob writes failed: a brand-new uncommitted row is removed
// (with any partially written blobs); an overwrite simply drops its pending target
// fields so readers keep the previous committed metadata and blob.
async function rollbackProjectClaim(env, projectId, owner, pendingAt, pendingBlobKey) {
    const removed = await env.PROJECT_DB.prepare(
        `DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0 AND pending > 0 AND pending_at = ?`
    ).bind(projectId, owner, pendingAt).run().catch(() => null);
    if (removed && removed.meta && removed.meta.changes > 0) {
        if (pendingBlobKey) await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
        const hash = await sha256Hex(projectId);
        await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
        await env.SNAP_R2.delete(hash).catch(() => {});
        await env.SNAP_KV.delete("proj:" + hash).catch(() => {});
        return;
    }
    await env.PROJECT_DB.prepare(
        `UPDATE projects SET pending = CASE WHEN pending > 0 THEN pending - 1 ELSE 0 END, pending_name = NULL, pending_folder_id = NULL, pending_size = NULL, pending_at = NULL, pending_blob_key = NULL WHERE id = ? AND owner = ? AND pending_at = ?`
    ).bind(projectId, owner, pendingAt).run().catch(() => {});
    if (pendingBlobKey) await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
}

// Readers wait briefly for an in-flight save to commit metadata and blob together so a
// download never pairs the new bytes with the previous size/name (or vice versa). If
// the save is still running past the budget, answer 409 so the client can retry.
const READ_WAIT_MS = 2000;

async function waitForCommittedProject(env, projectId, owner) {
    const deadline = Date.now() + READ_WAIT_MS;
    let delay = 10;
    for (;;) {
        const row = await env.PROJECT_DB.prepare(
            "SELECT pending, committed, blob_key FROM projects WHERE id = ? AND owner = ?"
        ).bind(projectId, owner).first();
        if (!row) return { ok: false, notFound: true };
        if ((row.pending || 0) <= 0) {
            if (row.committed === 0) return { ok: false, notFound: true };
            return { ok: true, blobKey: metaBlobKey(row.blob_key) };
        }
        // A save that died mid-write left pending stuck; once its lease is stale, recover
        // it instead of answering 409 forever (committed rows keep the old version, an
        // uncommitted new project is removed).
        if (await recoverStalePending(env, projectId, owner)) continue;
        if (Date.now() >= deadline) return { ok: false, busy: true };
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 100);
    }
}

// GET /api/v2/projects?folder=:id — List projects
export async function listProjects(request, env) {
    const auth = await requireAuth(request, env, "project-v2-read");
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const folderId = url.searchParams.get("folder");

    // Bound the query-string id the same way path ids are bounded: an unbounded
    // value would otherwise reach the D1 bind as a giant string (and the "all"
    // sentinel is the only non-id value we accept).
    if (folderId && folderId !== "all" && !isValidTokenFormat(folderId)) {
        return json({ error: "not found" }, 404);
    }

    let query, bindings;

    if (folderId === "all") {
        // Return ALL of the caller's own projects regardless of folder
        query = "SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE owner = ? AND committed = 1 ORDER BY updated_at DESC";
        bindings = [auth.email];
    } else if (folderId) {
        // Return the caller's own projects in a specific folder
        query = "SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id = ? AND owner = ? AND committed = 1 ORDER BY updated_at DESC";
        bindings = [folderId, auth.email];
    } else {
        // Return the caller's own root-level projects (folder_id IS NULL)
        query = "SELECT id, name, folder_id, size, owner, created_at, updated_at FROM projects WHERE folder_id IS NULL AND owner = ? AND committed = 1 ORDER BY updated_at DESC";
        bindings = [auth.email];
    }

    const { results } = await env.PROJECT_DB.prepare(query).bind(...bindings).all();
    // Return a stable JSON shape even for a hand-repaired or partially migrated row with
    // a wrong-typed field (e.g. a non-numeric size or object name), so the client never
    // renders "[object Object]" or computes with NaN.
    const projects = (results || []).map((row) => ({
        id: metaText(row.id),
        name: metaText(row.name),
        folder_id: metaText(row.folder_id) || null,
        size: metaSize(row.size),
        owner: metaText(row.owner),
        created_at: metaTimestamp(row.created_at),
        updated_at: metaTimestamp(row.updated_at),
    }));
    return json({ projects });
}

// GET /api/v2/projects/:id — Download project blob
export async function fetchProject(request, env, projectId) {
    const auth = await requireAuth(request, env, "project-v2-read");
    if (!auth.ok) return auth.response;

    const state = await waitForCommittedProject(env, projectId, auth.email);
    if (!state.ok) {
        if (state.busy) return json({ error: "save in progress, please retry" }, 409);
        return json({ error: "not found" }, 404);
    }

    // Prefer the committed per-claim key; legacy rows without one fall back to the
    // shared projects/<id> key and then the old hash-based key.
    let obj = null;
    if (state.blobKey) {
        obj = await env.SNAP_R2.get(state.blobKey);
    } else {
        obj = await env.SNAP_R2.get("projects/" + projectId);
    }
    if (!obj && !state.blobKey) {
        const hash = await sha256Hex(projectId);
        obj = await env.SNAP_R2.get(hash);
    }
    if (!obj) return json({ error: "not found" }, 404);

    return new Response(obj.body, {
        status: 200,
        // Shared header set, like every other route: the hand-rolled copy that lived here
        // dropped CSP and X-Frame-Options, so the one response that returns a project
        // blob was the only one that could be framed.
        headers: securityHeaders({
            "Content-Type": "application/octet-stream",
            "Content-Encoding": "identity",
            "Cache-Control": "private, no-store",
        }),
    });
}

// GET /api/v2/limits — the caps this deployment enforces, so the app can check a payload
// against them before it uploads it.
//
// Throttled inside requireAuth() before the Access JWT check, like /api/me: the route
// verifies a token, so an unthrottled caller could force RSA key imports / JWKS
// refreshes with junk tokens. Its own bucket keeps the one-per-load limits read from
// spending the listing budget.
export async function getLimits(request, env) {
    const auth = await requireAuth(request, env, "project-v2-limits");
    if (!auth.ok) return auth.response;
    return json(sizeCaps(env));
}

// POST /api/v2/projects — Save/create project
export async function createProject(request, env) {
    // Per-IP throttle runs inside requireAuth() before the JWT check (own bucket,
    // "project-v2"): a save writes two R2 objects plus D1/KV rows and verifies an Access
    // token, so one client must not be able to stream saves — or junk tokens — at line speed.
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    const caps = sizeCaps(env);
    const maxBytes = caps.maxSnapshotBytes;

    // Read the body with a hard streaming cap: a declared Content-Length over the limit is
    // refused before any read, and a chunked/forged-length body is cut off as soon as it
    // crosses the cap instead of being buffered whole.
    const read = await readBoundedBody(request, maxBytes);
    if (read.error) return json({ error: "invalid body" }, 400);
    if (read.tooLarge) return tooLargeResponse(read.size, caps);
    const body = read.buf;
    if (!body || body.byteLength === 0) return json({ error: "empty body" }, 400);

    const projectId = request.headers.get("x-project-id") || generateToken();
    if (!isValidTokenFormat(projectId)) return json({ error: "invalid project id" }, 400);

    // `x-project-name` is percent-encoded by the app. Unlike the JSON name path this
    // used to accept a decoded blank/whitespace-only value and control characters such
    // as %00 or %0A, and cut the 200-char cap through the middle of an emoji.
    const headerName = nameFromHeader(request.headers.get("x-project-name"));
    if (headerName === null) return json({ error: "invalid x-project-name header" }, 400);
    const name = headerName || "Untitled Project";
    const rawFolderId = request.headers.get("x-folder-id");
    const folderId = rawFolderId ? rawFolderId : null;
    // Bound the header-supplied folder id the same way path/query ids are bounded: an
    // unbounded or malformed value must never reach D1 (DoS via giant bind, or a
    // foreign/non-id string silently treated as a folder id).
    if (folderId && !isValidTokenFormat(folderId)) {
        return json({ error: "folder not found" }, 404);
    }

    // If this id already exists, only its owner may overwrite it.
    const existing = await env.PROJECT_DB.prepare(
        "SELECT id, owner FROM projects WHERE id = ?"
    ).bind(projectId).first();
    // Another owner's project answers "not found" (matching the read routes) so this
    // route never confirms that an id is taken by someone else.
    if (existing && existing.owner !== auth.email) return json({ error: "not found" }, 404);

    // The target folder, if given, must belong to the caller.
    if (folderId && !(await folderOwnedBy(env, folderId, auth.email))) {
        return json({ error: "folder not found" }, 404);
    }

    // Per-owner total-storage quota, independent of the single-upload MAX_SNAPSHOT_BYTES cap.
    const maxOwnerBytes = caps.maxOwnerStorageBytes;
    const totalRow = await env.PROJECT_DB.prepare(
        `SELECT COALESCE(SUM(CASE WHEN pending > 0 AND pending_size IS NOT NULL THEN pending_size ELSE size END), 0) AS total FROM projects WHERE owner = ? AND id != ?`
    ).bind(auth.email, projectId).first();
    const currentTotal = (totalRow && totalRow.total) || 0;
    if (currentTotal + body.byteLength > maxOwnerBytes) {
        return json({
            error: "storage quota exceeded",
            size: body.byteLength,
            currentTotal,
            maxOwnerBytes,
        }, 413);
    }

    const hash = await sha256Hex(projectId);

    // Claim/update the D1 row first. The guarded upsert closes the same-id race and its
    // quota guard closes the different-id race: the SUM check above is only a fast
    // pre-check, while this single statement re-evaluates the owner's total atomically
    // and refuses the write when it would cross the cap. It runs before the R2 writes,
    // so a lost race leaves no blob and a foreign racing create clobbers nothing.
    const pendingBlobKey = "projects/" + projectId + "/" + generateToken();
    const claim = await claimProjectWithWait(env, {
        projectId,
        name,
        folderId,
        size: body.byteLength,
        owner: auth.email,
        maxOwnerBytes,
        pendingBlobKey,
    });
    if (!claim.ok) {
        if (claim.notFound) return json({ error: "not found" }, 404);
        if (claim.folderMissing) return json({ error: "folder not found" }, 404);
        if (claim.busy || claim.conflict) return json({ error: "save conflict, please retry" }, 409);
        return json({
            error: "storage quota exceeded",
            size: body.byteLength,
            currentTotal: claim.currentTotal,
            maxOwnerBytes,
        }, 413);
    }
    const pendingAt = claim.pendingAt;
    // The claim leaves the previously committed blob_key intact (commit flips it), so
    // this read identifies the old blob to clean up once the new version commits.
    const previousRow = await env.PROJECT_DB.prepare(
        "SELECT blob_key FROM projects WHERE id = ? AND owner = ?"
    ).bind(projectId, auth.email).first();
    const previousBlobKey = metaBlobKey(previousRow && previousRow.blob_key);

    try {
        // Stage bytes under this claim's private key; the live blob is untouched until
        // the fenced commit below makes this key visible.
        await env.SNAP_R2.put(pendingBlobKey, body);

        // Flip name/folder/size visible together only after every blob write succeeded;
        // retry once for a transient D1 error, then let rollback release pending.
        const committed = await commitProjectRow(env, projectId, auth.email, pendingAt).catch(() =>
            commitProjectRow(env, projectId, auth.email, pendingAt));
        // Lease lost (claim expired and was recovered/re-claimed while blobs were being
        // written): do not report success over metadata this save no longer owns.
        if (!committed || !committed.meta || committed.meta.changes === 0) {
            await env.SNAP_R2.delete(pendingBlobKey).catch(() => {});
            return json({ error: "save conflict, please retry" }, 409);
        }
    } catch (err) {
        await rollbackProjectClaim(env, projectId, auth.email, pendingAt, pendingBlobKey);
        throw err;
    }

    // The new blob is committed. Best-effort cleanup of the previous versioned blob, the
    // legacy shared keys, and legacy KV metadata (KV failure must not turn a persisted
    // save into a 500 — D1/R2 are the source of truth).
    if (previousBlobKey && previousBlobKey !== pendingBlobKey) {
        await env.SNAP_R2.delete(previousBlobKey).catch(() => {});
    }
    await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
    await env.SNAP_R2.delete(hash).catch(() => {});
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

    return json({
        id: projectId,
        name,
        folder_id: folderId,
        size: body.byteLength,
        owner: auth.email,
        updatedAt: new Date().toISOString(),
    });
}

// DELETE /api/v2/projects/:id — Delete project
export async function deleteProject(request, env, projectId) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;
    if (!isValidTokenFormat(projectId)) return json({ error: "not found" }, 404);

    const existing = await env.PROJECT_DB.prepare(
        "SELECT owner, blob_key, pending_blob_key FROM projects WHERE id = ?"
    ).bind(projectId).first();
    // Unknown ids and another owner's ids both answer "not found" — no existence oracle.
    if (!existing || existing.owner !== auth.email) return json({ error: "not found" }, 404);

    const hash = await sha256Hex(projectId);

    // Tombstone the id first: the claim upsert's NOT EXISTS guard refuses new saves while
    // this marker exists, so a claim arriving mid-delete cannot resurrect the project.
    const marked = await insertProjectTombstone(env, projectId, auth.email);

    try {
        // Drain saves that already claimed the row before the tombstone: they hold
        // pending > 0 until their R2/KV writes have finished. Waiting for 0 means no
        // writer can land a blob after the cleanup below. A crashed worker can leak
        // pending, so give up after a bounded wait and proceed with the delete.
        await drainPendingSaves(env, projectId, auth.email);

        // Remove the D1 row BEFORE the blob cleanup: a D1 failure leaves R2/KV untouched
        // and the project intact, and the tombstone keeps new saves out while cleanup runs.
        await env.PROJECT_DB.prepare(
            "DELETE FROM projects WHERE id = ? AND owner = ?"
        ).bind(projectId, auth.email).run();

        // Remove from R2 (both new and old keys) and KV.
        if (metaBlobKey(existing.blob_key)) await env.SNAP_R2.delete(metaBlobKey(existing.blob_key)).catch(() => {});
        if (metaBlobKey(existing.pending_blob_key)) await env.SNAP_R2.delete(metaBlobKey(existing.pending_blob_key)).catch(() => {});
        await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
        await env.SNAP_R2.delete(hash).catch(() => {});
        // Tombstone still blocks new claims, so any remaining per-claim staging key
        // under this prefix is unreferenced (e.g. a zombie put that landed after its
        // lease was recovered). Sweep a bounded page set before releasing the marker.
        await sweepStagingKeys(env, projectId);
        await env.SNAP_KV.delete("proj:" + hash).catch(() => {});
    } catch (err) {
        // Clear our marker on failure so the caller can retry (project row and blobs are
        // still intact because cleanup only runs after the row DELETE succeeds).
        if (marked) await clearProjectTombstone(env, projectId, auth.email);
        throw err;
    }

    // Release the tombstone only after every blob step is done; anything still arriving
    // with this id from here on is a fresh create after the delete finished.
    if (marked) await clearProjectTombstone(env, projectId, auth.email);

    return json({ ok: true });
}

// PATCH /api/v2/projects/:id/move — Move project to folder
export async function moveProject(request, env, projectId) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    const parsed = await readJsonBody(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;

    const folderRef = folderRefFromBody(body, "folder_id");
    if (!folderRef.ok) return json({ error: "invalid folder_id" }, 400);
    const folderId = folderRef.id; // null = move to root

    // Validate the target folder exists and belongs to the caller, if specified. Bound the
    // reference first so a malformed/oversized string never reaches D1 and answers the
    // same 404 as an unknown/foreign folder.
    if (folderId) {
        if (!isValidTokenFormat(folderId)) return json({ error: "folder not found" }, 404);
        if (!(await folderOwnedBy(env, folderId, auth.email))) return json({ error: "folder not found" }, 404);
    }

    // Ownership is re-checked inside the UPDATE itself: the pre-check above is only a
    // fast reject, and a folder deleted between the two must not be assigned to the
    // project (which would hide it from root and folder listings).
    const result = await env.PROJECT_DB.prepare(
        `UPDATE projects SET folder_id = ?, pending_folder_id = CASE WHEN pending > 0 THEN ? ELSE pending_folder_id END, updated_at = datetime('now') WHERE id = ? AND owner = ? AND (? IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ? AND owner = ?))`
    ).bind(folderId, folderId, projectId, auth.email, folderId, folderId, auth.email).run();

    if (result.meta.changes === 0) {
        if (folderId && !(await folderOwnedBy(env, folderId, auth.email))) {
            return json({ error: "folder not found" }, 404);
        }
        return json({ error: "project not found" }, 404);
    }

    return json({ id: projectId, folder_id: folderId });
}

// PATCH /api/v2/projects/:id/rename — Rename project
export async function renameProject(request, env, projectId) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    const parsed = await readJsonBody(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;

    const name = nameFromBody(body);
    if (!name) return json({ error: "name is required" }, 400);

    const result = await env.PROJECT_DB.prepare(
        `UPDATE projects SET name = ?, pending_name = CASE WHEN pending > 0 THEN ? ELSE pending_name END, updated_at = datetime('now') WHERE id = ? AND owner = ?`
    ).bind(name, name, projectId, auth.email).run();

    if (result.meta.changes === 0) return json({ error: "project not found" }, 404);

    return json({ id: projectId, name });
}
