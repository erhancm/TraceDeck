// Shared token/hash helpers used by both the v1 (index.js) and v2 (v2.js) route
// handlers — identical logic, previously duplicated in both files.

function base64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateToken() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isValidTokenFormat(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(token);
}
