// Shared D1 coordination for project saves and deletes: short-lived tombstone markers
// that block new same-id claims during delete cleanup, pending-save leases that
// serialize overlapping writes, and bounded waits used by both the v1 and v2 routes.

import { sha256Hex } from "./tokens.js";

// A pending claim is leased for PENDING_LEASE_MS: pending_at records when the claim
// started. Once the lease expires the claim/download/delete paths recover it instead
// of locking the project out forever.
export const PENDING_LEASE_MS = 120000;

// Bounded wait for another same-id save to finish before answering 409.
export const SAVE_WAIT_MS = 2000;

// Upper bound for a delete draining already-claimed saves before cleanup.
export const DELETE_DRAIN_MS = 15000;

// Expire a stale pending claim left by a crashed save. A committed row drops its staged
// metadata and becomes readable/writable again with the previously committed version; an
// uncommitted row (first save never committed) is hidden by definition, so remove it and
// its staged blobs under the same tombstone guard the delete path uses. Returns true when
// a stale claim was actually recovered.
export async function recoverStalePending(env, projectId, owner, now = Date.now()) {
    const cutoff = now - PENDING_LEASE_MS;
    const row = await env.PROJECT_DB.prepare(
        "SELECT pending, pending_at, committed, pending_blob_key FROM projects WHERE id = ? AND owner = ?"
    ).bind(projectId, owner).first();
    if (!row || (row.pending || 0) <= 0) return false;
    // A live claim always stamps pending_at = Date.now(). A missing, non-numeric or
    // implausibly-far-future timestamp cannot belong to an active lease; treating it as
    // merely "not expired yet" would lock the project out forever (readers wait 2 s and
    // then answer 409, saves conflict). Recover it like an expired lease instead; the
    // exact-value fence below still protects a concurrently re-claimed row.
    const stamp = row.pending_at == null ? NaN : Number(row.pending_at);
    if (Number.isFinite(stamp) && stamp > cutoff && stamp <= now + PENDING_LEASE_MS) return false;

    if (row.committed === 0) {
        const pendingKey = row.pending_blob_key || null;
        const marked = await insertProjectTombstone(env, projectId, owner);
        if (!marked) return false;
        try {
            const removed = await env.PROJECT_DB.prepare(
                "DELETE FROM projects WHERE id = ? AND owner = ? AND committed = 0 AND pending > 0 AND pending_at IS ?"
            ).bind(projectId, owner, row.pending_at).run();
            if (!removed || !removed.meta || removed.meta.changes === 0) return false;
            if (pendingKey) await env.SNAP_R2.delete(pendingKey).catch(() => {});
            const hash = await sha256Hex(projectId);
            await env.SNAP_R2.delete("projects/" + projectId).catch(() => {});
            await env.SNAP_R2.delete(hash).catch(() => {});
            await env.SNAP_KV.delete("proj:" + hash).catch(() => {});
            return true;
        } finally {
            await clearProjectTombstone(env, projectId, owner);
        }
    }

    const cleared = await env.PROJECT_DB.prepare(
        "UPDATE projects SET pending = 0, pending_name = NULL, pending_folder_id = NULL, pending_size = NULL, pending_at = NULL, pending_blob_key = NULL WHERE id = ? AND owner = ? AND pending > 0 AND pending_at IS ? AND committed = 1"
    ).bind(projectId, owner, row.pending_at).run();
    if (!cleared || !cleared.meta || cleared.meta.changes === 0) return false;
    if (row.pending_blob_key) await env.SNAP_R2.delete(row.pending_blob_key).catch(() => {});
    return true;
}

// Insert a short-lived tombstone for `owner`. Returns true only for the caller that
// actually created the marker, so a concurrent delete does not clear the other's guard.
export async function insertProjectTombstone(env, projectId, owner) {
    const tomb = await env.PROJECT_DB.prepare(
        "INSERT OR IGNORE INTO project_tombstones (id, owner) VALUES (?, ?)"
    ).bind(projectId, owner).run();
    return !!(tomb && tomb.meta && tomb.meta.changes > 0);
}

export async function clearProjectTombstone(env, projectId, owner) {
    await env.PROJECT_DB.prepare(
        "DELETE FROM project_tombstones WHERE id = ? AND owner = ?"
    ).bind(projectId, owner).run().catch(() => {});
}

// Wait for saves that already claimed the row (pending > 0) to finish before deleting
// and cleaning its blobs. Stale claims are ignored (their commit is fenced by
// pending_at), and the wait is bounded so a dead worker cannot stall the delete.
export async function drainPendingSaves(env, projectId, owner) {
    const deadline = Date.now() + DELETE_DRAIN_MS;
    for (;;) {
        const row = await env.PROJECT_DB.prepare(
            "SELECT pending FROM projects WHERE id = ? AND owner = ?"
        ).bind(projectId, owner).first();
        if (!row || (row.pending || 0) <= 0) return;
        const stamp = await env.PROJECT_DB.prepare(
            "SELECT pending_at FROM projects WHERE id = ? AND owner = ?"
        ).bind(projectId, owner).first();
        // A stale claim belongs to a dead/slow worker whose commit is fenced, so it
        // must not delay the delete for the full drain window.
        if (stamp && stamp.pending_at != null &&
            Number(stamp.pending_at) <= Date.now() - PENDING_LEASE_MS) return;
        if (Date.now() >= deadline) return;
        await new Promise((r) => setTimeout(r, 5));
    }
}
