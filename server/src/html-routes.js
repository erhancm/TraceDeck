// HTML document routes: the full editor ("/", "/graph_viewer.html") and the read-only
// share viewer ("/v/:token").
//
// Both routes serve a read-only document, so only GET and HEAD are meaningful. Any other
// method used to fall through to the 200 HTML handler (POST/PUT/DELETE all shipped the
// whole app shell and minted a fresh nonce). They now answer 405 with an Allow header;
// HEAD gets the same headers as GET without the body.

import { buildCsp, generateNonce, applyCspNonce, securityHeaders, methodNotAllowed, text } from "./lib/http.js";
import { isValidTokenFormat } from "./lib/tokens.js";
import { injectShareLoader } from "./lib/share-loader.js";

export const READ_METHODS = ["GET", "HEAD"];

export function isReadMethod(method) {
  return READ_METHODS.includes(String(method || "").toUpperCase());
}

// Re-exported for callers that imported the HTML-route policy directly.
export { methodNotAllowed };

// Returns the 405 response to send, or null when the method is allowed.
export function guardReadMethod(method) {
  return isReadMethod(method) ? null : methodNotAllowed(READ_METHODS);
}

function htmlHeaders(nonce) {
  return securityHeaders({
    "Content-Type": "text/html; charset=utf-8",
    // The app shell is one file that changes on every deploy and carries no validator, so
    // without a cache directive a browser may reuse the copy it already has and the reader
    // sees the previous build — which reads as "the fix never shipped". Revalidate every load.
    "Cache-Control": "no-cache",
    // Scripts run only from 'self' or with this response's fresh nonce; inline handlers
    // and injected <script> elements without the nonce are blocked.
    "Content-Security-Policy": buildCsp(nonce),
  });
}

function isHead(method) {
  return String(method || "").toUpperCase() === "HEAD";
}

export function serveEditor(html, method = "GET") {
  const denied = guardReadMethod(method);
  if (denied) return denied;
  const nonce = generateNonce();
  const body = isHead(method) ? null : applyCspNonce(html, nonce);
  return new Response(body, { status: 200, headers: htmlHeaders(nonce) });
}

export function serveViewer(html, token, method = "GET") {
  const denied = guardReadMethod(method);
  if (denied) return denied;
  if (!isValidTokenFormat(token)) {
    return text("Invalid link.", 404, {}, method);
  }
  const nonce = generateNonce();
  const body = isHead(method) ? null : applyCspNonce(injectShareLoader(html, token), nonce);
  return new Response(body, { status: 200, headers: htmlHeaders(nonce) });
}
