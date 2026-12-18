// Zero-knowledge snapshot encryption. The password never leaves the browser: an
// AES-GCM key is derived with PBKDF2 and the gzipped snapshot is encrypted
// client-side, so the server only ever stores opaque bytes.
//
// Pure w.r.t. app state — uses only the standard WebCrypto API (available in the
// browser and in Node's globalThis.crypto), so it is unit-testable as-is.
//
// Wire format: [ magic "LVEN" (4) | version (1) | salt (16) | iv (12) | ciphertext ].

const ENC_MAGIC = [0x4c, 0x56, 0x45, 0x4e]; // "LVEN"
const ENC_VERSION = 1;
const ENC_HEADER_LEN = 4 + 1 + 16 + 12; // magic + version + salt(16) + iv(12)
const PBKDF2_ITERS = 200000;

export async function deriveSnapshotKey(password: string, salt: BufferSource): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt plaintext bytes with a password, returning the framed wire buffer. */
export async function encryptSnapshotBytes(plainBuf: BufferSource, password: string): Promise<ArrayBuffer> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveSnapshotKey(password, salt);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBuf));
  const out = new Uint8Array(ENC_HEADER_LEN + cipher.length);
  out.set(ENC_MAGIC, 0);
  out[4] = ENC_VERSION;
  out.set(salt, 5);
  out.set(iv, 21);
  out.set(cipher, ENC_HEADER_LEN);
  return out.buffer;
}

/**
 * Decrypt a framed snapshot buffer with a password. Throws 'Not an encrypted
 * snapshot.' on a bad header, or an OperationError (wrong password / tampered
 * ciphertext — the AES-GCM auth tag fails) on a decryption failure.
 */
export async function decryptSnapshotBytes(buf: ArrayBuffer, password: string): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(buf);
  if (
    bytes.length <= ENC_HEADER_LEN ||
    bytes[0] !== ENC_MAGIC[0] ||
    bytes[1] !== ENC_MAGIC[1] ||
    bytes[2] !== ENC_MAGIC[2] ||
    bytes[3] !== ENC_MAGIC[3]
  ) {
    throw new Error('Not an encrypted snapshot.');
  }
  const salt = bytes.slice(5, 21);
  const iv = bytes.slice(21, 33);
  const cipher = bytes.slice(ENC_HEADER_LEN);
  const key = await deriveSnapshotKey(password, salt);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
}
