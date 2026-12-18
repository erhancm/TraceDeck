// Versioned vendor asset URLs and cache policy.
//
// Vendor libraries are self-hosted and were served with a one-year `immutable` cache
// header from a bare `/vendor/<file>.js` URL. That URL never changes, so upgrading a
// library (including a security fix) left browsers and shared caches running the old
// bytes for up to a year. Each script tag now carries `?v=<content hash>` and only a
// request with the current hash is `immutable`; unversioned or stale URLs revalidate
// (cheaply, via ETag) instead of staying pinned to old content.
import { securityHeaders, withoutBody, text } from "./http.js";
import { guardReadMethod } from "../html-routes.js";

// Stable 64-bit content fingerprint (two independent 32-bit FNV-1a lanes). Cache key
// only — not a security primitive — so a fast synchronous hash is enough.
export function vendorHash(text) {
  const s = String(text);
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

// Add `?v=<hash>` to every `<script src="/vendor/<name>">` tag whose name is known.
// Other markup and query-bearing URLs are left alone (idempotent).
export function versionVendorHtml(html, hashes) {
  return String(html).replace(
    /(<script\b[^>]*\bsrc=")\/vendor\/([^"?]+)(")/g,
    (match, before, name, after) => {
      const hash = hashes && hashes[name];
      return hash ? `${before}/vendor/${name}?v=${hash}${after}` : match;
    },
  );
}

// Build a vendor response. `currentHash` is the hash of `code`; only a request whose
// `?v=` matches it gets the long-lived immutable cache header.
export function vendorResponse(code, currentHash, { version = null, ifNoneMatch = null } = {}) {
  const etag = `"${currentHash}"`;
  const immutable = version === currentHash;
  const headers = securityHeaders({
    "Content-Type": "text/javascript; charset=utf-8",
    "Cache-Control": immutable
      ? "public, max-age=31536000, immutable"
      : "public, max-age=0, must-revalidate",
    ETag: etag,
  });
  if (ifNoneMatch) {
    const tags = String(ifNoneMatch).split(",").map((v) => v.trim());
    if (tags.includes(etag) || tags.includes("*")) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(code, { status: 200, headers });
}

// Route-facing helper for `/vendor/<name>`: GET and HEAD only (HEAD returns the same
// status and headers as GET, including 304/404, with an empty body). Any other verb
// answers 405 with `Allow: GET, HEAD`.
export function serveVendorAsset(files, hashes, name, { version = null, ifNoneMatch = null, method = "GET" } = {}) {
  const denied = guardReadMethod(method);
  if (denied) return denied;
  const head = String(method || "").toUpperCase() === "HEAD";
  const code = files[name];
  if (typeof code !== "string") {
    return text("Not found.", 404, {}, method);
  }
  const res = vendorResponse(code, hashes[name], { version, ifNoneMatch });
  return head ? withoutBody(res) : res;
}
