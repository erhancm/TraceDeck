// =============================================================================
//  TraceDeck — per-IP request throttle for the upload endpoints
// =============================================================================
//  Coarse, best-effort guard: a 1-minute KV counter per (scope, client IP). KV is
//  eventually consistent, so a burst can slip past; the aim is to stop one signed-in client
//  from streaming blobs into R2/D1 at line speed, not to be a hard quota.
//
//  RATE_LIMIT_PER_MIN unset or "0" disables the limiter entirely (every call returns ok),
//  which is what a bare `wrangler dev` and the unit tests see. Production sets 20 in
//  server/wrangler.toml and the CF_RATE_LIMIT_PER_MIN variable (see DEPLOYMENT.md).
//
//  Scopes keep separate buckets: a share-link upload must not spend a project-save budget
//  (and vice versa), because both routes share one client IP.
//
//  Returns { ok: true } or { ok: false, retryAfter } where retryAfter is the number of
//  seconds left in the current minute window (the caller puts it in Retry-After).

function clientIp(request) {
    return (
        request.headers.get("cf-connecting-ip") ||
        (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
        "local"
    );
}

export async function checkRateLimit(request, env, scope = "snap") {
    const perMin = parseInt((env && env.RATE_LIMIT_PER_MIN) || "0", 10);
    if (!Number.isFinite(perMin) || perMin <= 0) return { ok: true };

    const windowId = Math.floor(Date.now() / 60000); // 1-minute bucket
    const key = `rl:${scope}:${windowId}:${clientIp(request)}`;

    let count = 0;
    try {
        count = parseInt((await env.SNAP_KV.get(key)) || "0", 10) || 0;
    } catch (e) {
        return { ok: true }; // fail-open if the limiter store is unavailable
    }
    if (count >= perMin) {
        return { ok: false, retryAfter: 60 - Math.floor((Date.now() % 60000) / 1000) };
    }
    // Best-effort increment; 90s TTL so the bucket self-expires.
    await env.SNAP_KV.put(key, String(count + 1), { expirationTtl: 90 }).catch(() => {});
    return { ok: true };
}
