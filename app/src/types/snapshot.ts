// Snapshot / share-link domain types. Leaf module — no runtime, no imports.

import type { Project } from './project';

/** Version tag distinguishing legacy single-graph snapshots from project snapshots. */
export type SnapshotVersion = 1 | 2;

/**
 * A serialized snapshot of the viewer state, uploaded for Share View. Version 2
 * carries the full multi-graph project; version 1 is the legacy single-graph shape
 * (kept for restoring old links).
 */
export interface Snapshot {
  version: SnapshotVersion;
  project?: Project;
  /** Present on version-1 legacy snapshots only. */
  traces?: unknown[];
  createdAt?: string;
}

/** Response from POST /api/snapshots (services/share.ts uploadSnapshot). */
export interface ShareLinkResult {
  url: string;
  token: string;
  expiresAt: number;
  hasPassword: boolean;
}

/** A share link the current user has generated, as stored in "my links" (localStorage). */
export interface ShareLink extends ShareLinkResult {
  /** baseUrl used at creation time, so revoke can target the same origin. */
  baseUrl?: string;
}
