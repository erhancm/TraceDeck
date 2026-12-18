// Share View business logic: upload/revoke a snapshot link, and the "my links"
// localStorage list. DOM (share modal, form fields, alerts) stays in the HTML —
// callers pass in config values instead of this module reading the DOM itself.

import { gzipCompressToBytes } from './compression';
import { encryptSnapshotBytes } from './crypto';
import type { ShareLink, ShareLinkResult } from '../types/snapshot';

const SHARE_LINKS_KEY = 'labviewer:myShareLinks';
const MAX_SHARE_LINKS = 25;

export interface ShareUploadOpts {
  baseUrl?: string;
  devUser?: string;
  expiryDays?: number;
  password?: string;
}

/** POST a gzipped (optionally password-encrypted) snapshot to /api/snapshots. */
export async function uploadSnapshot(
  snapshotJson: string,
  opts: ShareUploadOpts = {},
): Promise<ShareLinkResult> {
  let body: ArrayBuffer = await gzipCompressToBytes(snapshotJson);
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  if (opts.password) {
    body = await encryptSnapshotBytes(body, opts.password);
    headers['x-snapshot-encrypted'] = '1';
  }
  if (opts.devUser) headers['x-dev-user'] = opts.devUser;
  if (opts.expiryDays) headers['x-expiry-days'] = String(opts.expiryDays);

  const res = await fetch((opts.baseUrl || '') + '/api/snapshots', {
    method: 'POST',
    headers,
    body,
    credentials: 'include',
  });
  if (!res.ok) throw new Error('Share failed: ' + res.status + ' ' + (await res.text()));
  return res.json();
}

/** DELETE a previously created share link. 404 is treated as already-revoked, not an error. */
export async function revokeShareLink(
  token: string,
  cfg: { baseUrl?: string; devUser?: string } = {},
): Promise<void> {
  const headers: Record<string, string> = {};
  if (cfg.devUser) headers['x-dev-user'] = cfg.devUser;
  const res = await fetch((cfg.baseUrl || '') + '/api/snapshots/' + encodeURIComponent(token), {
    method: 'DELETE',
    headers,
    credentials: 'include',
  });
  if (!res.ok && res.status !== 404) throw new Error('Revoke failed: ' + res.status);
}

export function readMyShareLinks(): ShareLink[] {
  try {
    return JSON.parse(localStorage.getItem(SHARE_LINKS_KEY) || '[]');
  } catch {
    return [];
  }
}

export function writeMyShareLinks(list: ShareLink[]): void {
  localStorage.setItem(SHARE_LINKS_KEY, JSON.stringify(list.slice(0, MAX_SHARE_LINKS)));
}
