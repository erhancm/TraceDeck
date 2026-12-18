// =============================================================================
//  TraceDeck — v1 Worker router
// =============================================================================
//  Dispatch for the HTML editor/share routes, /vendor/*, the v1 API (snapshots and
//  projects) and the v2 API delegation. Kept free of `with { type: "text" }` imports so
//  tests can call handleV1() directly; index.js injects the bundled viewer shell and
//  vendor sources as `assets`.
//
//  The top-level catch turns any handler exception into the generic 500 JSON response,
//  and every HEAD response is passed through withoutBody() so status and headers match
//  GET with no content.
// =============================================================================

import { handleV2 } from "./v2.js";
import { createProject, fetchProject, listProjects, deleteProject } from "./projects.js";
import { createSnapshot } from "./create-snapshot.js";
import { deleteSnapshot, readSnapshot } from "./snapshots.js";
import { handleMe } from "./me.js";
import { json, internalError, methodNotAllowed, text, textRateLimited, withoutBody } from "./lib/http.js";
import { guardApiMethod } from "./lib/api-methods.js";
import { checkRateLimit } from "./lib/ratelimit.js";
import { safeDecodePath } from "./lib/url.js";
import { guardReadMethod, serveEditor, serveViewer } from "./html-routes.js";
import { serveVendorAsset } from "./lib/vendor-assets.js";

async function route(request, env, pathname, method, assets) {
  // Known API paths with an unsupported method are 405 + Allow, not 404. The guard
  // runs before route handlers (and their auth / throttle / body work).
  const apiDenied = guardApiMethod(pathname, method);
  if (apiDenied) return apiDenied;
  // HEAD runs the matching GET handler; handleV1() strips the body from its answer.
  const apiMethod = method === "HEAD" ? "GET" : method;

  if (pathname === "/" || pathname === "/graph_viewer.html") {
    return serveEditor(assets.viewerHtml, method);
  }

  if (pathname.startsWith("/vendor/")) {
    return serveVendorAsset(
      assets.vendorFiles,
      assets.vendorHashes,
      pathname.slice("/vendor/".length),
      {
        version: new URL(request.url).searchParams.get("v"),
        ifNoneMatch: request.headers.get("If-None-Match"),
        method,
      },
    );
  }

  if (pathname.startsWith("/v/")) {
    // Reject non-read methods before token decoding or the per-IP rate limit.
    const denied = guardReadMethod(method);
    if (denied) return denied;
    const token = safeDecodePath(pathname.slice("/v/".length));
    if (token === null) return text("Invalid link.", 404, {}, method);
    const rl = await checkRateLimit(request, env, "view");
    if (!rl.ok) return textRateLimited(rl.retryAfter, method);
    return serveViewer(assets.viewerHtml, token, method);
  }

  if (pathname === "/api/me" && apiMethod === "GET") {
    return await handleMe(request, env);
  }

  if (pathname === "/api/snapshots" && apiMethod === "POST") {
    return await createSnapshot(request, env);
  }
  if (pathname.startsWith("/api/snapshots/")) {
    const token = safeDecodePath(pathname.slice("/api/snapshots/".length));
    if (token === null) return json({ error: "not found" }, 404);
    if (apiMethod === "GET") {
      return await readSnapshot(request, token, env);
    }
    if (apiMethod === "DELETE") return await deleteSnapshot(request, token, env);
    return methodNotAllowed(["GET", "HEAD", "DELETE"]);
  }

  if (pathname === "/api/projects" && apiMethod === "GET") {
    return await listProjects(request, env);
  }
  if (pathname === "/api/projects" && apiMethod === "POST") {
    return await createProject(request, env);
  }
  if (pathname.startsWith("/api/projects/")) {
    const projectId = safeDecodePath(pathname.slice("/api/projects/".length));
    if (projectId === null) return json({ error: "not found" }, 404);
    if (apiMethod === "GET") return await fetchProject(request, projectId, env);
    if (apiMethod === "DELETE") return await deleteProject(request, projectId, env);
    return methodNotAllowed(["GET", "HEAD", "DELETE"]);
  }

  // v2 API — D1-backed folder system + project management
  if (pathname.startsWith("/api/v2/")) {
    return await handleV2(request, env);
  }

  return json({ error: "not found" }, 404);
}

export async function handleV1(request, env, assets = {}) {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();

  let res;
  try {
    res = await route(request, env, pathname, method, assets);
  } catch (err) {
    res = internalError(err);
  }
  // Every HEAD answer mirrors GET status/headers without content — including unknown
  // paths and responses built in the catch above.
  return method === "HEAD" ? withoutBody(res) : res;
}
