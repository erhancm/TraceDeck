// Bounded cleanup for per-claim v2 blob staging keys (projects/<id>/<token>).
//
// A save stages bytes under a private key and the fenced commit flips blob_key to it.
// Recovery/rollback delete the staged key, but a worker that dies after the R2 put and
// before that cleanup can leave an unreferenced key behind. Callers sweep only inside
// paths where the project row is already gone (delete) so no active claim is at risk.

export const STAGING_SWEEP_MAX_KEYS = 500;
const LIST_PAGE_SIZE = 100;

export function stagingPrefix(projectId) {
    return "projects/" + projectId + "/";
}

// Delete up to `maxKeys` keys under the project's staging prefix (best effort, bounded).
// `keep` protects a live key; `olderThanMs` skips recently uploaded objects so a delete
// racing a concurrent save cannot remove that save's fresh staging blob. The R2 list
// binding is optional (some test doubles omit it): without it this is a no-op.
export async function sweepStagingKeys(env, projectId, options = {}) {
    const bucket = env && env.SNAP_R2;
    if (!bucket || typeof bucket.list !== "function") return 0;
    const prefix = stagingPrefix(projectId);
    const keep = options.keep || null;
    const maxKeys = Math.max(1, Math.min(Number(options.maxKeys) || STAGING_SWEEP_MAX_KEYS, STAGING_SWEEP_MAX_KEYS));
    const olderThanMs = Number(options.olderThanMs) || 0;
    const cutoff = olderThanMs > 0 ? Date.now() - olderThanMs : null;
    let deleted = 0;
    let scanned = 0;
    let cursor;

    try {
        while (scanned < maxKeys) {
            const page = await bucket.list({
                prefix,
                cursor,
                limit: Math.min(LIST_PAGE_SIZE, maxKeys - scanned),
            });
            const objects = (page && page.objects) || [];
            for (const object of objects) {
                if (!object || !object.key || object.key === keep) continue;
                if (cutoff !== null) {
                    const raw = object.uploaded;
                    const uploaded = raw && typeof raw.getTime === "function"
                        ? raw.getTime()
                        : (typeof raw === "number" ? raw : Date.parse(raw || ""));
                    if (Number.isFinite(uploaded) && uploaded > cutoff) continue;
                }
                await bucket.delete(object.key).catch(() => {});
                deleted++;
            }
            scanned += objects.length;
            if (!page || !page.truncated || !page.cursor || objects.length === 0) break;
            cursor = page.cursor;
        }
    } catch (e) {
        // Best-effort cleanup: a list failure must not fail a completed delete.
    }
    return deleted;
}
