// GET /api/me — who am I? Verifies the caller's Access JWT and echoes the email.
//
// Every route that verifies an Access token is per-IP throttled. JWT verification
// imports an RSA key and an unknown `kid` can trigger a JWKS refresh, so an
// unthrottled caller could use this endpoint as a CPU/egress amplifier even
// before authentication succeeds.

import { verifyAccess } from "./access.js";
import { checkRateLimit } from "./lib/ratelimit.js";
import { json, rateLimited } from "./lib/http.js";

export async function handleMe(request, env) {
    const rl = await checkRateLimit(request, env, "me");
    if (!rl.ok) return rateLimited(rl.retryAfter);
    const auth = await verifyAccess(request, env);
    if (!auth.ok) return json({ authenticated: false, error: auth.error }, auth.status || 401);
    return json({ authenticated: true, email: auth.email });
}
