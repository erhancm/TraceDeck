// Cloud project storage (v2 API): the D1 folder + R2 blob backend in
// server/src/v2.js. Pure fetch/serialize logic — the folder-browser DOM and its
// event wiring stay in the HTML; callers pass an auth config instead of this
// module reading share-form fields itself.

import { gzipCompressToBytes, gunzipJson, SnapshotDecodeError } from './compression';

export interface CloudAuthConfig {
  baseUrl?: string;
  devUser?: string;
}

/** MiB with one decimal, for messages a person reads. */
function mebibytes(bytes: number): string {
  return (bytes / 1048576).toFixed(1) + ' MiB';
}

/** Shared v2 API fetch wrapper: adds the dev-auth header and throws on non-OK. */
export async function v2Fetch(path: string, cfg: CloudAuthConfig, opts: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = Object.assign({}, opts.headers as Record<string, string>);
  if (cfg.devUser) headers['x-dev-user'] = cfg.devUser;
  const res = await fetch((cfg.baseUrl || '') + path, Object.assign({ credentials: 'include' }, opts, { headers }));
  if (!res.ok) {
    let detail = '';
    let sizes = '';
    try {
      // A size refusal names both numbers, so say them rather than a bare "too large": the
      // user cannot act on the limit otherwise. `size`/`maxBytes` is the single-upload cap,
      // `currentTotal`/`maxOwnerBytes` the per-owner quota.
      const body = await res.json();
      detail = body.error || '';
      if (typeof body.size === 'number' && typeof body.maxBytes === 'number') {
        sizes = ' (' + mebibytes(body.size) + ' compressed, limit ' + mebibytes(body.maxBytes) + ')';
      } else if (typeof body.currentTotal === 'number' && typeof body.maxOwnerBytes === 'number') {
        sizes = ' (' + mebibytes(body.currentTotal) + ' stored of ' + mebibytes(body.maxOwnerBytes) + ')';
      }
    } catch {
      /* body wasn't JSON */
    }
    throw new Error('request failed (' + res.status + ')' + (detail ? ': ' + detail : '') + sizes);
  }
  return res;
}

export interface CloudFolderTreeNode {
  id: string;
  name: string;
  children?: CloudFolderTreeNode[];
}

export type CloudFolderFlatMap = Record<string, { id: string; name: string; parent_id: string | null }>;

export function flattenFolderTree(folders: CloudFolderTreeNode[] | undefined): CloudFolderFlatMap {
  const flat: CloudFolderFlatMap = {};
  (function walk(nodes: CloudFolderTreeNode[] | undefined, parentId: string | null) {
    (nodes || []).forEach((n) => {
      flat[n.id] = { id: n.id, name: n.name, parent_id: parentId };
      walk(n.children, n.id);
    });
  })(folders, null);
  return flat;
}

export async function fetchFolderTree(cfg: CloudAuthConfig): Promise<CloudFolderFlatMap> {
  const res = await v2Fetch('/api/v2/folders', cfg);
  const data = await res.json();
  return flattenFolderTree(data.folders);
}

export interface CloudSaveTarget {
  name?: string;
  currentCloudProjectId?: string | null;
  folderId?: string | null;
}

export interface CloudSaveResult {
  id: string;
  name: string;
  folder_id: string | null;
}

/** The size caps the server enforces (server/src/lib/limits.js), as `GET /api/v2/limits`
 *  reports them. The numbers are deployment settings, so the client never guesses them. */
export interface CloudLimits {
  maxSnapshotBytes: number;
  maxOwnerStorageBytes?: number;
}

/** Ask the server for its caps. Returns null when it cannot say (an older deployment, or
 *  offline) — in that case the save goes ahead and the server's own answer decides. */
export async function fetchCloudLimits(cfg: CloudAuthConfig): Promise<CloudLimits | null> {
  try {
    const res = await v2Fetch('/api/v2/limits', cfg);
    const body = await res.json();
    return typeof body.maxSnapshotBytes === 'number' ? (body as CloudLimits) : null;
  } catch {
    return null;
  }
}

/** What a save is doing, for the UI: `report(text, cancellable)`. The wait this exists for is
 *  the trace export in serializeProject, which on a big project is minutes; the stages below
 *  are seconds, so they report as not cancellable. */
export type CloudSaveReport = (text: string, cancellable: boolean) => void;

/** Core cloud save: gzip the project JSON and POST it, overwriting in place if
 * `currentCloudProjectId` is supplied. */
export async function saveProjectToCloud(
  projectJson: string,
  target: CloudSaveTarget,
  cfg: CloudAuthConfig,
  report?: CloudSaveReport,
): Promise<CloudSaveResult> {
  if (report) report('compressing ' + mebibytes(projectJson.length) + '…', false);
  const body = await gzipCompressToBytes(projectJson);

  // Check the payload against the server's own cap before uploading it. Without this, a
  // project over the limit spends a minute going up only to come back a 413 — which is
  // exactly how a real 31 MiB project met "Cloud save failed: ... project too large".
  const limits = await fetchCloudLimits(cfg);
  if (limits && body.byteLength > limits.maxSnapshotBytes) {
    throw new Error(
      'project too large: ' + mebibytes(body.byteLength) +
      ' compressed, and this server takes up to ' + mebibytes(limits.maxSnapshotBytes) +
      '. Save it in parts — "Save As" under a new name with fewer graphs — or raise the ' +
      'server\'s limit.',
    );
  }

  if (report) report('uploading ' + mebibytes(body.byteLength) + '…', false);
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
  if (target.name) headers['x-project-name'] = encodeURIComponent(target.name);
  if (target.currentCloudProjectId) headers['x-project-id'] = target.currentCloudProjectId;
  if (target.folderId) headers['x-folder-id'] = target.folderId;

  const res = await v2Fetch('/api/v2/projects', cfg, { method: 'POST', headers, body });
  return res.json();
}

export type CloudLoadStage = 'downloading' | 'unpacking';

/**
 * Fetch + gunzip + JSON.parse a stored project. Caller runs it through deserializeProject.
 *
 * `onStage` is the caller's chance to put a label on the two waits that happen in here:
 * a large project spends most of its load time on the wire and then in the decompressor,
 * and without those labels the window just looks frozen. Optional and purely observational.
 */
export async function loadProjectFromCloud<T = unknown>(
  projectId: string,
  cfg: CloudAuthConfig,
  onStage?: (stage: CloudLoadStage) => void,
  signal?: AbortSignal,
): Promise<T> {
  if (signal && signal.aborted) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    throw err;
  }
  if (onStage) onStage('downloading');
  const res = await v2Fetch('/api/v2/projects/' + encodeURIComponent(projectId), cfg, { signal });
  const arrayBuffer = await res.arrayBuffer();
  if (signal && signal.aborted) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    throw err;
  }
  if (onStage) onStage('unpacking');
  try {
    return await gunzipJson<T>(arrayBuffer, signal);
  } catch (err) {
    if (err && (err as Error).name === 'AbortError') throw err;
    if (signal && signal.aborted) {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    // A gzip bomb past the decode cap gets its own clear message (the generic
    // "damaged" wording would wrongly suggest the file is corrupt).
    if (err instanceof SnapshotDecodeError && err.code === 'too-large') throw err;
    // The HTTP fetch succeeded (so this is not a missing/deleted project); the body
    // itself is not a readable gzip JSON snapshot. Say so instead of leaking a raw
    // decompression/SyntaxError that looks like a network failure.
    throw new Error('This cloud project file is damaged or incomplete and cannot be opened.');
  }
}
