// Shared helpers for the v2 D1 folder/project modules.
//
// Every handler starts with the same gate — per-IP throttle, then Access identity —
// and the metadata routes read the same bounded JSON body. Keeping that in one place
// means the ordering (throttle -> auth -> body -> id validation) is defined once for
// all ten routes.
//
// Ownership note: every folder/project row is scoped to the caller's own `owner`
// email. All queries filter on it explicitly (rather than checking ownership after
// an unscoped fetch) so a caller can never observe, via status code or timing,
// whether a given id belongs to someone else — it just looks like "not found".

import { verifyAccess } from "../access.js";
import { json, rateLimited } from "../lib/http.js";
import { cleanName } from "../lib/name.js";
import { checkRateLimit } from "../lib/ratelimit.js";
import { readJsonObject, MAX_JSON_BODY_BYTES } from "../lib/json-body.js";

export const MAX_FOLDER_DEPTH = 12;

/** Auth gate: per-IP throttle first, then Access identity. Returns `{ ok: true, email }`
 *  or `{ ok: false, response }` (the 429/401 to return).
 *
 *  The throttle runs before verifyAccess(): verifying an Access token imports an RSA
 *  key and an unknown `kid` can trigger a JWKS refresh, so checking the JWT first would
 *  let an anonymous caller use the endpoint as a CPU/egress amplifier. */
export async function requireAuth(request, env, scope) {
    const rl = await checkRateLimit(request, env, scope);
    if (!rl.ok) return { ok: false, response: rateLimited(rl.retryAfter) };
    const auth = await verifyAccess(request, env);
    if (!auth.ok) {
        return { ok: false, response: json({ error: auth.error || "unauthorized" }, auth.status || 401) };
    }
    return { ok: true, email: auth.email };
}

/** Bounded JSON metadata body: `{ body }` or `{ response }` (413/400 to return). */
export async function readJsonBody(request) {
    const parsed = await readJsonObject(request);
    if (parsed.tooLarge) {
        return { response: json({ error: "request body too large", maxBytes: MAX_JSON_BODY_BYTES }, 413) };
    }
    if (!parsed.body) return { response: json({ error: "invalid JSON" }, 400) };
    return { body: parsed.body };
}

// Optional folder reference from a JSON body. Missing, null or empty string means "root".
// JSON can also carry objects, arrays, numbers or booleans here; binding those to D1 threw
// a TypeError (500) instead of rejecting the malformed request, so only strings pass.
export function folderRefFromBody(body, field) {
    const raw = body[field];
    if (raw === undefined || raw === null || raw === "") return { ok: true, id: null };
    if (typeof raw !== "string") return { ok: false, id: null };
    return { ok: true, id: raw };
}

// Display name from a JSON body. JSON can carry objects, arrays, numbers or booleans for
// `name`; passing those through `String()` stored "[object Object]" or a comma-joined
// array, so only a clean string is accepted. Returns null otherwise (caller answers 400
// `name is required`).
export function nameFromBody(body) {
    return cleanName(body.name);
}

/** The 413 for a body over the single-upload cap. Names both sizes so the app can say which
 *  project is how big and what the server takes, instead of just "too large". */
export function tooLargeResponse(size, caps) {
    return json({ error: "project too large", size, maxBytes: caps.maxSnapshotBytes }, 413);
}

/** True when `folderId` exists and belongs to `owner`. */
export async function folderOwnedBy(env, folderId, owner) {
    const row = await env.PROJECT_DB.prepare(
        "SELECT id FROM folders WHERE id = ? AND owner = ?"
    ).bind(folderId, owner).first();
    return !!row;
}

/** Depth of `folderId` (root-level folder = depth 1), walking the parent chain. Scoped to
 *  `owner` throughout — if the chain leaves the caller's own folders, treat it as an
 *  (impossible, given creation is owner-scoped) foreign subtree and stop. */
export async function getFolderDepth(env, folderId, owner) {
    let depth = 0;
    let currentId = folderId;
    const seen = new Set();
    while (currentId && !seen.has(currentId) && depth <= MAX_FOLDER_DEPTH + 1) {
        seen.add(currentId);
        depth++;
        const row = await env.PROJECT_DB.prepare(
            "SELECT parent_id FROM folders WHERE id = ? AND owner = ?"
        ).bind(currentId, owner).first();
        if (!row) break;
        currentId = row.parent_id;
    }
    return depth;
}
