// =============================================================================
//  TraceDeck — Secure Share Backend (Cloudflare Worker)
// =============================================================================
//  Worker entry point: imports the bundled viewer shell and self-hosted vendor
//  libraries as text, then hands them to the v1/v2 router in router.js.
//
//  Storage:
//    SNAP_R2 (R2)  -> blob at key = sha256(token)
//    SNAP_KV (KV)  -> sha256(token) -> { expiresAt, size, hasPassword, createdAt }
//
//  NOTE: Only a HASH of the token is ever stored, so a storage leak cannot reveal
//  live links.
// =============================================================================

import { handleV1 } from "./router.js";
import { ASSETS } from "./bundled-assets.js";

export default {
  fetch(request, env) {
    return handleV1(request, env, ASSETS);
  },
};
