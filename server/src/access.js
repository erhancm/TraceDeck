// =============================================================================
//  Cloudflare Access authentication — Phase 3
// =============================================================================
//  Gates link CREATION (POST/DELETE) to authenticated team members.
//  Viewer links (/v/:token, GET blob) stay public.
//
//  Two modes (selected by env.DEV_AUTH_MODE):
//    "shim"  -> local dev: trust an `x-dev-user` (or cf email) header. No crypto.
//               Only honoured for loopback requests (localhost / 127.x / ::1), or
//               any host when DEV_AUTH_SHIM_ALLOW_REMOTE=1 is set explicitly, so a
//               stray shim env var on the public worker cannot be a login bypass.
//    else    -> production: verify the Cloudflare Access JWT (RS256) against the
//               team's JWKS, check `iss`, `aud`, `iat`/`exp` and `kid`, extract the email claim.
// =============================================================================

// In-memory JWKS cache (per isolate), keyed by team domain so one team's keys can
// never be used to verify another team's tokens. Access rotates its signing key
// every ~6 weeks and publishes the rotated-out key for 7 days alongside the new one.
// Entries live for an hour; an unknown `kid` triggers one forced refetch so a
// rotation is picked up immediately, rate-limited by a cooldown so a stream of
// bogus `kid`s cannot hammer the certs endpoint.
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 30 * 1000;
// A stalled or oversized certs response must not pin the auth request open or
// let a third party make us buffer an arbitrarily large body.
const JWKS_TIMEOUT_MS = 5000;
const JWKS_MAX_BYTES = 128 * 1024;
const jwksCache = new Map(); // teamDomain -> { keys, fetchedAt, exp }
const jwksInflight = new Map(); // teamDomain -> Promise<keys>

// Clock tolerance for `iat` (issuers and this worker's clock can drift a little).
const CLOCK_SKEW_SEC = 60;
// Longest lifetime we accept for an Access token. Cloudflare caps an Access
// application's session duration at one month, so anything longer than this can
// only come from a mis-issued or tampered token.
const MAX_TOKEN_LIFETIME_SEC = 31 * 24 * 60 * 60;
// Bound the size of an incoming Access JWT so a caller cannot force the worker to
// base64-decode and JSON-parse an arbitrarily large token (memory/CPU DoS).
const MAX_JWT_CHARS = 8192;

function b64urlToUint8(b64url) {
  let b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  if (pad) b64 += "=".repeat(4 - pad);
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

function decodeJwtSegment(seg) {
  if (typeof seg !== "string" || seg.length === 0 || seg.length > MAX_JWT_CHARS) {
    throw new Error("malformed token segment");
  }
  return JSON.parse(new TextDecoder().decode(b64urlToUint8(seg)));
}

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf("=");
    if (eq > -1 && part.slice(0, eq) === name) return part.slice(eq + 1);
  }
  return null;
}

function normalizeTeamDomain(teamDomain) {
  return String(teamDomain || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

async function fetchJwks(teamDomain) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JWKS_TIMEOUT_MS);
  try {
    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`, {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("JWKS fetch failed (" + res.status + ")");
    // Reject an oversized body up front when the length is declared, then again
    // after reading because Content-Length can be absent or wrong.
    const declared = Number(res.headers && res.headers.get && res.headers.get("content-length"));
    if (declared > JWKS_MAX_BYTES) throw new Error("JWKS response too large");
    const body = await res.text();
    if (new TextEncoder().encode(body).length > JWKS_MAX_BYTES) {
      throw new Error("JWKS response too large");
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch (e) {
      throw new Error("JWKS response is not valid JSON");
    }
    // Fail closed instead of caching an empty key list for the full TTL.
    if (!data || !Array.isArray(data.keys)) throw new Error("JWKS response has no keys array");
    return data.keys;
  } catch (e) {
    if (controller.signal.aborted) throw new Error("JWKS fetch timed out");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function getJwks(teamDomain, { force = false } = {}) {
  const now = Date.now();
  const cached = jwksCache.get(teamDomain);
  if (cached && now < cached.exp) {
    const canRefetch = now - cached.fetchedAt >= JWKS_MIN_REFRESH_MS;
    if (!force || !canRefetch) return cached.keys;
  }
  const pending = jwksInflight.get(teamDomain);
  if (pending) return pending;
  const p = fetchJwks(teamDomain)
    .then((keys) => {
      const t = Date.now();
      jwksCache.set(teamDomain, { keys, fetchedAt: t, exp: t + JWKS_TTL_MS });
      return keys;
    })
    .finally(() => {
      jwksInflight.delete(teamDomain);
    });
  jwksInflight.set(teamDomain, p);
  return p;
}

async function verifyAccessJwt(token, teamDomain, aud) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const [h, p, s] = parts;
  const header = decodeJwtSegment(h);
  const payload = decodeJwtSegment(p);
  const now = Math.floor(Date.now() / 1000);

  // Fail closed on every claim we rely on. Access tokens are short-lived RS256 JWTs that
  // always carry exp; a missing exp used to skip the expiry check entirely, so a signed
  // token without one stayed valid forever. nbf is optional, but if present it must hold.
  if (header.alg !== "RS256") throw new Error("unsupported token algorithm");
  // `kid` selects the signing key. It must be a non-empty string: a missing kid used
  // to compare `undefined` against JWKS entries and could match a key without one.
  if (typeof header.kid !== "string" || !header.kid) throw new Error("token has no key id");
  if (typeof payload.exp !== "number") throw new Error("token has no expiry");
  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
    throw new Error("token has no issued-at time");
  }
  // A token claiming to be issued in the future, or valid for years, cannot be a
  // genuine Access session token (max session duration is one month).
  if (payload.iat > now + CLOCK_SKEW_SEC) throw new Error("token issued in the future");
  if (payload.exp <= payload.iat) throw new Error("token expiry precedes issue time");
  if (payload.exp - payload.iat > MAX_TOKEN_LIFETIME_SEC) throw new Error("token lifetime too long");
  if (now > payload.exp) throw new Error("token expired");
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || now < payload.nbf)) {
    throw new Error("token not yet valid");
  }

  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (aud && !auds.includes(aud)) throw new Error("audience mismatch");

  // `aud` identifies the Access application, `iss` the team that minted the token. Without
  // the issuer check a token signed by a different Access team but carrying a matching aud
  // would be accepted.
  const domain = normalizeTeamDomain(teamDomain);
  if (!domain) throw new Error("Access team domain not configured");
  const expectedIss = "https://" + domain;
  if (payload.iss !== expectedIss) throw new Error("issuer mismatch");

  let keys = await getJwks(domain);
  let jwk = keys.find((k) => k && k.kid === header.kid);
  if (!jwk) {
    // The cached JWKS may predate a key rotation; look once more against a fresh copy.
    keys = await getJwks(domain, { force: true });
    jwk = keys.find((k) => k && k.kid === header.kid);
  }
  if (!jwk) throw new Error("no matching signing key");
  if (jwk.kty !== "RSA") throw new Error("unexpected signing key type");

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const signed = new TextEncoder().encode(h + "." + p);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToUint8(s), signed);
  if (!ok) throw new Error("invalid signature");

  return payload;
}

function emailAllowed(email, env) {
  const raw = (env.ACCESS_ALLOWED_EMAILS || "").trim();
  if (!raw) return true; // empty allowlist => any authenticated team member
  const allow = raw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return allow.includes((email || "").toLowerCase());
}

// State-changing requests must not be triggerable from another site. Browsers attach
// the Access cookie (CF_Authorization) to cross-site requests automatically, so a
// cookie-authenticated POST/DELETE with no Origin check is a CSRF hole. Browsers send
// Origin on unsafe methods; reject when it is present and differs from our own origin
// (or is the opaque "null" origin from a sandboxed frame).
//
// Sec-Fetch-Site is an independent initiator label Chrome, Firefox and Safari send on
// every request. Rejecting anything except same-origin/none closes the gap where
// Origin is absent (a proxy, extension or older browser stripping it): a cross-site
// write is refused by either signal alone. Requests with neither header are non-browser
// clients (curl, tests) and stay allowed.
export function isSameOriginWrite(request) {
  const method = String(request.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch (e) {
    return false;
  }
}

// Owner ids come from the verified `email` claim. Service-token JWTs have no
// email (only `common_name`) and `identity_nonce` is a cache key, not an
// identity; falling back to either produced an empty or rotating owner that
// made a caller's projects vanish from its own list.
function tokenEmail(payload) {
  const raw = typeof payload.email === "string" ? payload.email.trim() : "";
  return raw.includes("@") ? raw : "";
}

// True for hostnames that can only mean "this machine": localhost, IPv4 127/8 and
// IPv6 ::1. Parsed from the request URL, not trusted from a header.
export function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

function shimHostAllowed(request, env) {
  if (env.DEV_AUTH_SHIM_ALLOW_REMOTE === "1") return true;
  try {
    return isLoopbackHost(new URL(request.url).hostname);
  } catch (e) {
    return false; // unparseable URL: fail closed
  }
}

// Returns { ok:true, email } or { ok:false, status, error }.
export async function verifyAccess(request, env) {
  if (!isSameOriginWrite(request)) {
    return { ok: false, status: 403, error: "cross-origin request rejected" };
  }

  if (env.DEV_AUTH_MODE === "shim") {
    if (!shimHostAllowed(request, env)) {
      return {
        ok: false,
        status: 403,
        error: "dev auth shim disabled for non-loopback host (set DEV_AUTH_SHIM_ALLOW_REMOTE=1 to opt in)",
      };
    }
    const email =
      request.headers.get("x-dev-user") ||
      request.headers.get("cf-access-authenticated-user-email") ||
      "";
    if (!email) {
      return { ok: false, status: 401, error: "not authenticated (dev shim: send x-dev-user header)" };
    }
    if (!emailAllowed(email, env)) return { ok: false, status: 403, error: "email not allowed" };
    return { ok: true, email };
  }

  const token =
    request.headers.get("cf-access-jwt-assertion") || readCookie(request, "CF_Authorization");
  if (!token) return { ok: false, status: 401, error: "not authenticated" };
  if (typeof token !== "string" || token.length > MAX_JWT_CHARS) {
    return { ok: false, status: 401, error: "invalid Access token", detail: "token too large" };
  }

  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    // Misconfiguration is an operator problem, not something to describe to the caller
    // (the old body named the two env vars to every anonymous visitor).
    console.error("Access not configured: ACCESS_TEAM_DOMAIN/ACCESS_AUD missing");
    return { ok: false, status: 500, error: "internal error" };
  }

  try {
    const payload = await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
    const email = tokenEmail(payload);
    if (!email) return { ok: false, status: 403, error: "Access token has no email identity" };
    if (!emailAllowed(email, env)) return { ok: false, status: 403, error: "email not allowed" };
    return { ok: true, email };
  } catch (e) {
    // Keep the internal reason (JWKS HTTP status, timeout, key-shape errors) on the
    // returned object for the operator log and tests; the response body callers send is
    // generic so an anonymous client cannot map internal infrastructure from a 401.
    return { ok: false, status: 401, error: "invalid Access token", detail: e && e.message };
  }
}
