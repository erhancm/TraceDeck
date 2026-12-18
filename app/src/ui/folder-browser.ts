// Folder-browser breadcrumb building, shared by the local and cloud project
// browsers. Pure — no DOM, only string/array in and out. The two callers keep
// their own folder maps and parent-key naming (`parentId` local vs `parent_id`
// cloud); `getParentId` bridges that difference.

import { escHtml } from '../core/format';

export interface FolderCrumb {
  id: string;
  name: string;
}

/**
 * Walk a folder's ancestor chain (via `getParentId`) up to the root, returning
 * root-first crumbs. `foldersMap` is keyed by folder id; a missing/unknown
 * `folderId` yields an empty trail.
 */
export function buildFolderTrail<T extends { id: string; name: string }>(
  folderId: string | null | undefined,
  foldersMap: Record<string, T>,
  getParentId: (node: T) => string | null | undefined,
): FolderCrumb[] {
  const trail: FolderCrumb[] = [];
  if (folderId == null) return trail;
  let cur: T | undefined = foldersMap[folderId];
  while (cur) {
    trail.unshift({ id: cur.id, name: cur.name });
    const parentId = getParentId(cur);
    cur = parentId ? foldersMap[parentId] : undefined;
  }
  return trail;
}

/** Case-insensitive substring filter by `.name`; empty/whitespace `term` matches everything. */
export function filterByNameSearch<T extends { name: string }>(items: T[], term: string): T[] {
  const search = term.trim().toLowerCase();
  return items.filter((item) => !search || item.name.toLowerCase().includes(search));
}

/** Empty-state message for a folder listing: distinguishes "no search results" from "nothing here". */
export function emptyListMessage(term: string): string {
  return term.trim() ? 'No matches.' : 'Empty folder.';
}

/**
 * Collect `rootId` plus every folder nested under it (transitive closure via
 * `parentId`), for a cascading folder delete. Order-independent — repeatedly
 * scans until a pass adds nothing new, so it doesn't depend on `folders` being
 * parent-before-child ordered.
 */
export function collectFolderIdsWithDescendants<T extends { id: string; parentId?: string | null }>(
  folders: T[],
  rootId: string,
): Set<string> {
  const toDelete = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    folders.forEach((f) => {
      if (f.parentId && toDelete.has(f.parentId) && !toDelete.has(f.id)) {
        toDelete.add(f.id);
        changed = true;
      }
    });
  }
  return toDelete;
}

/**
 * Render "📁 Root › Crumb › Crumb" breadcrumb HTML. Ancestor segments are real
 * <button> elements so keyboard users can walk back up the folder tree; the current
 * segment stays a non-interactive span marked with aria-current.
 */
export function buildBreadcrumbHTML(trail: FolderCrumb[], isRootCurrent: boolean): string {
  const segment = (cls: string, id: string, label: string, current: boolean) => {
    const name = escHtml(label);
    if (current) {
      return `<span class="crumb current" data-folder-id="${escHtml(id)}" aria-current="page">${name}</span>`;
    }
    return `<button type="button" class="${cls}" data-folder-id="${escHtml(id)}">${name}</button>`;
  };
  const parts = [segment('crumb', '', '📁 Root', isRootCurrent)];
  trail.forEach((crumb, i) => {
    const isCurrent = i === trail.length - 1;
    parts.push('<span aria-hidden="true">›</span>');
    parts.push(segment('crumb', crumb.id, crumb.name, isCurrent));
  });
  return parts.join(' ');
}
