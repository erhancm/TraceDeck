// Shared HTTP response helpers for the Worker.
//
// Every route — the v1 API in index.js and the v2 D1 API in v2.js — must answer with the
// same security-header set. Keeping the CSP and the `json()` helper here (instead of a
// private copy per router) means a new endpoint cannot quietly ship without CSP /
// frame-blocking / nosniff, which is exactly how the v2 JSON responses drifted.

// Content-Security-Policy. Third-party libraries are self-hosted (script-src 'self') and
// the app's inline scripts must carry the per-request nonce on HTML responses. Inline
// event handlers are never allowed (no 'unsafe-inline'). The app builds its data Web
// Worker from a blob: URL and renders images as data:/blob:, hence worker-src/child-src
// blob: and img-src data: blob:.
//
// Styles are split by CSP Level 3: the viewer's <style> blocks carry the response nonce
// (`style-src-elem`), so injected <style> markup without the nonce is refused. Inline
// style attributes cannot carry a nonce, so `style-src-attr` is 'none'; the app sets
// dynamic styles through CSSOM properties instead. The plain `style-src` carries the
// nonce for browsers that predate the split.
export function buildCsp(nonce) {
  if (nonce !== undefined && !/^[A-Za-z0-9+/]+={0,2}$/.test(nonce)) {
    throw new TypeError("invalid CSP nonce");
  }
  return [
  "default-src 'self'",
  nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'",
  nonce ? `style-src 'self' 'nonce-${nonce}'` : "style-src 'self'",
  nonce ? `style-src-elem 'self' 'nonce-${nonce}'` : "style-src-elem 'self'",
  "style-src-attr 'none'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ].join("; ");
}

// Policy for responses that never execute scripts (JSON, blobs, plain text).
export const CSP = buildCsp();

// 128-bit base64 nonce for one HTML response. The page's inline <script> tags are tagged
// with the same value by applyCspNonce() below, so a script injected into the HTML (e.g.
// via an escaping bug) cannot run: it would have to guess the nonce.
export function generateNonce() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// Add nonce="…" to the viewer's own inline <script> and <style> tags. Only a whole line
// that is exactly <script> or <style> / <style id="…"> (optional indentation/whitespace)
// is tagged: the bundle also contains the text "<script>" / "<style>" inside JS string
// literals (HTML export / report builders) which must stay untouched, and the vendor
// <script src="..."> tags are allowed by 'self' without a nonce.
export function applyCspNonce(html, nonce) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(String(nonce || ""))) {
    throw new TypeError("invalid CSP nonce");
  }
  return String(html)
    .replace(
    /^([ \t]*)<script>([ \t]*)$/gm,
    (_m, lead, tail) => `${lead}<script nonce="${nonce}">${tail}`
    )
    .replace(
      /^([ \t]*)<style(\s+id="[A-Za-z0-9_-]+")?>([ \t]*)$/gm,
      (_m, lead, attrs, tail) => `${lead}<style${attrs || ""} nonce="${nonce}">${tail}`
    );
}

// Permissions-Policy. The viewer only parses uploaded files, draws canvases and copies
// text, so every powerful feature the browser exposes by default (camera, microphone,
// location, USB, screen capture, payments, serial/HID/Bluetooth, fullscreen, picture-in-
// picture ...) is switched off outright. `clipboard-write` is deliberately left at its
// default (self) because the Copy buttons call navigator.clipboard.writeText(); reading
// the clipboard is not needed and stays denied. Denying features the app never calls
// shrinks what injected script could abuse if an escaping bug ever appeared.
export const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "autoplay=()",
  "bluetooth=()",
  "browsing-topics=()",
  "camera=()",
  "clipboard-read=()",
  "display-capture=()",
  "encrypted-media=()",
  "fullscreen=()",
  "geolocation=()",
  "gyroscope=()",
  "hid=()",
  "idle-detection=()",
  "local-fonts=()",
  "magnetometer=()",
  "microphone=()",
  "midi=()",
  "payment=()",
  "picture-in-picture=()",
  "publickey-credentials-get=()",
  "screen-wake-lock=()",
  "serial=()",
  "speaker-selection=()",
  "usb=()",
  "window-management=()",
  "xr-spatial-tracking=()",
].join(", ");

// Cross-origin isolation. TraceDeck is a single-origin app: the viewer, its libraries and
// its API all live on the same Worker host, and it never needs to be opened by, or read
// resources from, another origin.
//
// COOP `same-origin` keeps the page in its own browsing-context group, so a cross-origin
// page cannot keep a live handle on the window (reverse-tabnabbing / XS-Leaks). The
// printable report opens `window.open('')` (an about:blank popup that inherits this
// origin) and is written by its opener, so it stays in the same group and keeps working;
// the report e2e test guards that in a real browser.
// CORP `same-origin` stops other sites from pulling the viewer, its vendor scripts or the
// API in as no-cors subresources (silent hotlinking and timing probes).
// COEP is deliberately NOT sent: it would require every subresource to opt in and there
// is no cross-origin-isolation feature (SharedArrayBuffer, high-resolution timers) here
// that needs it.
export const CROSS_ORIGIN_POLICY = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

// Default cache directive: "private, no-store".
//
// Every JSON answer from the Worker is per-user (projects, folders, limits, `me`) or
// carries an error, and the API replies to authenticated requests. Without a directive a
// shared cache (corporate proxy, CDN edge) is allowed to store the response by default and
// can hand one user's project list to the next requester. `private` forbids shared caches,
// `no-store` forbids writing to disk at all. Downloads and the plain-text 404s want the
// same treatment.
//
// Anything genuinely cacheable overrides it through `extra`: the viewer shell sends
// `no-cache` (revalidate each load) and the pinned vendor scripts send
// `public, max-age=31536000, immutable`. Keeping the safe value in the helper (rather than
// at each call site) means a new endpoint cannot ship cacheable private data by omission.
export const DEFAULT_CACHE_CONTROL = "private, no-store";

export function securityHeaders(extra = {}) {
  return {
    ...CROSS_ORIGIN_POLICY,
    "Referrer-Policy": "no-referrer",
    // TraceDeck links are capability URLs (/v/<token>, project links) and the app carries
    // confidential EMC test data, so no response may be indexed, linked into or archived
    // by a search engine. The header covers JSON, blob and HTML responses alike (a meta
    // tag only reaches HTML that a crawler chooses to parse).
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
    "X-Download-Options": "noopen",
    "X-DNS-Prefetch-Control": "off",
    "X-Frame-Options": "DENY",
    "X-Permitted-Cross-Domain-Policies": "none",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Content-Security-Policy": CSP,
    "Permissions-Policy": PERMISSIONS_POLICY,
    "Cache-Control": DEFAULT_CACHE_CONTROL,
    ...extra,
  };
}

export function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders({ "Content-Type": "application/json", ...extra }),
  });
}

// Plain-text response for the non-JSON routes (viewer 404/429, vendor 404). The charset
// is explicit: a bare Response with a string body infers `text/plain;charset=UTF-8`,
// while the matching HEAD response built with a null body carries no Content-Type at
// all, so GET and HEAD answered different header sets (RFC 9110 §9.3.2 requires the
// same). Building HEAD here through withoutBody() keeps them identical by construction.
export function text(body, status = 200, extra = {}, method = "GET") {
  const res = new Response(body, {
    status,
    headers: securityHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }),
  });
  return String(method || "").toUpperCase() === "HEAD" ? withoutBody(res) : res;
}

// 405 Method Not Allowed with the RFC 9110 Allow header. A known route reached with an
// unimplemented method is not the same as an unknown route; clients use Allow to discover
// what the endpoint accepts, and proxies/crawlers can tell the endpoint exists.
export function methodNotAllowed(allowed = []) {
  return json({ error: "method not allowed" }, 405, { Allow: allowed.join(", ") });
}

export function retryAfterSeconds(retryAfter) {
  return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 60;
}

// Every throttled route answers the same 429: the same error code, the same integer
// `retryAfter` in the JSON body, and the matching Retry-After header. Routes drifted into
// two shapes (`{error:"rate limited", retryAfter}` vs `{error:"too many requests"}` with
// no body field), so clients could not reliably read when to retry.
export function rateLimited(retryAfter) {
  const seconds = retryAfterSeconds(retryAfter);
  return json({ error: "rate limited", retryAfter: seconds }, 429, {
    "Retry-After": String(seconds),
  });
}

// Same throttle contract on a plain-text route: Retry-After header, no JSON body. The
// HTML viewer never parses the 429 body (the share loader only checks r.ok), so it stays
// human-readable text but uses the shared rounding and HEAD handling.
export function textRateLimited(retryAfter, method = "GET") {
  const seconds = retryAfterSeconds(retryAfter);
  return text("Too many requests.", 429, { "Retry-After": String(seconds) }, method);
}

// HEAD carries the status and headers of the matching GET but no content (RFC 9110
// §9.3.2). A GET handler builds a normal Response with a body, so the API routers pass
// its result through here to keep the headers and drop the bytes on the wire.
export function withoutBody(response) {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// Stored metadata (a project name or updatedAt) ends up in response headers, and the
// Response/Headers constructors throw TypeError for CR, LF, NUL or any text above Latin-1.
// encodeURIComponent likewise throws URIError on a lone surrogate. One corrupt or hostile
// metadata row therefore turned a valid download into a 500 with a logged stack.
//
// encodeHeaderText percent-encodes a display name into printable ASCII, replacing any
// unpaired surrogate with U+FFFD so the value is always well-formed and round-trips.
// safeHeaderValue keeps printable ASCII (timestamps, ISO dates) and drops anything else.
export function encodeHeaderText(value) {
  const s = typeof value === "string" ? value : String(value ?? "");
  let wellFormed = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        wellFormed += s[i] + s[i + 1];
        i++;
      } else {
        wellFormed += "\uFFFD";
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      wellFormed += "\uFFFD";
    } else {
      wellFormed += s[i];
    }
  }
  return encodeURIComponent(wellFormed);
}

export function safeHeaderValue(value, maxLength = 200) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const s = String(value).slice(0, maxLength);
  // Printable ASCII only: no controls (CR/LF/NUL), no DEL and no non-ASCII bytes.
  return /^[\x20-\x7e]*$/.test(s) ? s : "";
}

// 500 for an unexpected exception. The raw message (D1/R2/KV errors can name tables,
// buckets and SQL) is logged for the operator, never sent to the client.
export function internalError(err) {
  console.error(err);
  return json({ error: "internal error" }, 500);
}
