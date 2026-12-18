// =============================================================================
//  TraceDeck — upload size caps, shared by the v1 and v2 project endpoints
// =============================================================================
//  One upload may not exceed MAX_SNAPSHOT_BYTES (gzipped bytes, since every project blob is
//  gzipped before it is sent), and one owner may not store more than
//  MAX_OWNER_STORAGE_BYTES across all of their projects. Both are deployment settings —
//  server/wrangler.toml locally, the CF_MAX_* repo variables in production (see the
//  deploy-worker workflow) — so the constants below are only the fallback a bare
//  `wrangler dev` with no vars at all would use. GET /api/v2/limits reports the effective
//  pair, which is how the app checks a payload before uploading it.
//
//  Why 64 MiB. A single radiated-emission test imports as ~60 traces of 20,000 samples each,
//  which gzips to ~12 MiB; the 25 MiB this used to be could not hold two such tests, and a
//  real project does hold two. The ceiling on raising it further is not ours to choose:
//  Cloudflare rejects a request body over 100 MB at the edge (Free/Pro plans) before the
//  Worker sees it, and an isolate has 128 MB of memory for the body it buffers, so a cap
//  near either number trades a clean 413 for an opaque edge error or an OOM kill.
//
//  Measured with tests/e2e/project-payload-size.e2e.mjs, which imports the owner's DO160D
//  test through the real Import Workspace and reports the gzipped payload it would post.

/** 64 MiB — the largest single project blob one upload may carry. */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 67108864;

/** 1 GiB — the total a single owner may store. */
export const DEFAULT_MAX_OWNER_STORAGE_BYTES = 1073741824;

function positiveInt(raw, fallback) {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** The size caps this deployment enforces, as `{ maxSnapshotBytes, maxOwnerStorageBytes }`. */
export function sizeCaps(env) {
    return {
        maxSnapshotBytes: positiveInt(env && env.MAX_SNAPSHOT_BYTES, DEFAULT_MAX_SNAPSHOT_BYTES),
        maxOwnerStorageBytes: positiveInt(env && env.MAX_OWNER_STORAGE_BYTES, DEFAULT_MAX_OWNER_STORAGE_BYTES),
    };
}

/** Just the single-upload cap, for the endpoints that only need that one. */
export function maxSnapshotBytes(env) {
    return sizeCaps(env).maxSnapshotBytes;
}
