// Project naming: a project's name identifies it inside a store (this browser's local
// manifest, or a cloud folder's project list), so two different projects may not share
// one, and a save must ask before it replaces a project it did not come from.
//
// Every collision check goes through these helpers so there is exactly one notion of
// "the same name": surrounding whitespace is ignored and case does not matter, which is
// what a file manager does too — "Foo", "foo " and "FOO" are one name.

export interface NamedProject {
  id: string;
  name?: string | null;
}

/** Normalize a project name for comparison. Empty/absent names never match anything. */
export function projectNameKey(name: unknown): string {
  return String(name == null ? '' : name).trim().toLowerCase();
}

/**
 * The project in `projects` (other than `excludeId`) already carrying `name`, or null.
 * Duplicate names are legal in the stored data — the write paths are what keep them
 * from being created — so callers must not assume uniqueness here.
 */
export function findProjectByName<T extends NamedProject>(
  projects: readonly T[] | null | undefined,
  name: unknown,
  excludeId?: string | null,
): T | null {
  const key = projectNameKey(name);
  if (!key) return null;
  for (const project of projects || []) {
    if (!project || typeof project.id !== 'string') continue;
    if (excludeId && project.id === excludeId) continue;
    if (projectNameKey(project.name) === key) return project;
  }
  return null;
}

export interface LocalSaveTarget {
  /** The local slot to write into; null means "this project has no slot here yet". */
  id: string | null;
  /** True when the write would replace a different project and the user must agree. */
  needsConfirm: boolean;
}

/**
 * Which local slot a save belongs in, and whether it needs the overwrite question.
 *
 * - No other project uses the name: write into this project's own slot (or a new one).
 * - A different project uses it: the user is asked, unless they already agreed to
 *   replace that exact name (the New Project dialog asks up front).
 *
 * A project only ever replaces itself silently; that is the whole point — the previous
 * behaviour keyed the target off a single browser-wide pointer, so a Save could land on
 * a project the user never opened.
 */
export function decideLocalSaveTarget(options: {
  manifest?: readonly NamedProject[] | null;
  name: unknown;
  currentId?: string | null;
  approvedName?: string | null;
}): LocalSaveTarget {
  const currentId = options && options.currentId ? options.currentId : null;
  const clash = findProjectByName(options && options.manifest, options && options.name, currentId);
  if (!clash) return { id: currentId, needsConfirm: false };

  const wanted = projectNameKey(options && options.name);
  const approved = projectNameKey(options && options.approvedName);
  return { id: clash.id, needsConfirm: approved === '' || approved !== wanted };
}
