// Method policy for the public /api/* surface (v1 and v2).
//
// Known endpoints reached with an unsupported HTTP method used to fall through every
// branch and answer 404 "not found" (e.g. POST /api/me, PUT /api/projects, POST
// /api/v2/limits). That made a misuse indistinguishable from a missing route. Every
// known path now answers 405 with the RFC 9110 Allow header listing the methods the
// router actually implements. The check runs before auth, throttle and body parsing, so
// unsupported verbs never reach handlers or their rate-limit/JWKS work.
//
// HEAD is listed wherever GET is: the routers dispatch it to the GET handler and strip
// the response body (RFC 9110 §9.3.2 — same status and headers, no content).

import { methodNotAllowed } from "./http.js";

// The `/move` and `/rename` suffix routes are listed before the bare project id regex;
// the anchored patterns do not overlap, but that keeps reading the table predictable.
export const API_ROUTES = [
  { match: /^\/api\/me$/, allow: ["GET", "HEAD"] },
  { match: /^\/api\/snapshots$/, allow: ["POST"] },
  { match: /^\/api\/snapshots\/.*$/, allow: ["GET", "HEAD", "DELETE"] },
  { match: /^\/api\/projects$/, allow: ["GET", "HEAD", "POST"] },
  { match: /^\/api\/projects\/.*$/, allow: ["GET", "HEAD", "DELETE"] },
  { match: /^\/api\/v2\/limits$/, allow: ["GET", "HEAD"] },
  { match: /^\/api\/v2\/folders$/, allow: ["GET", "HEAD", "POST"] },
  { match: /^\/api\/v2\/folders\/[A-Za-z0-9_-]{1,64}$/, allow: ["PATCH", "DELETE"] },
  { match: /^\/api\/v2\/projects$/, allow: ["GET", "HEAD", "POST"] },
  { match: /^\/api\/v2\/projects\/[A-Za-z0-9_-]{1,64}\/move$/, allow: ["PATCH"] },
  { match: /^\/api\/v2\/projects\/[A-Za-z0-9_-]{1,64}\/rename$/, allow: ["PATCH"] },
  { match: /^\/api\/v2\/projects\/[A-Za-z0-9_-]{1,64}$/, allow: ["GET", "HEAD", "DELETE"] },
];

// Methods implemented for a known API path, or null when the path is unknown.
export function allowedApiMethods(pathname) {
  for (const route of API_ROUTES) {
    if (route.match.test(pathname)) return route.allow;
  }
  return null;
}

// Returns the 405 response for a known API path with an unsupported method, else null.
export function guardApiMethod(pathname, method) {
  const allowed = allowedApiMethods(pathname);
  if (!allowed) return null;
  return allowed.includes(String(method || "").toUpperCase()) ? null : methodNotAllowed(allowed);
}
