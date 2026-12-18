// v2 folder routes — D1 folder tree CRUD, scoped to the caller's own folders.
//
//   GET    /api/v2/folders        list (tree)
//   POST   /api/v2/folders        create { name, parent_id? }
//   PATCH  /api/v2/folders/:id    rename { name }
//   DELETE /api/v2/folders/:id    delete (cascade to sub-folders, projects move to root)

import { json } from "../lib/http.js";
import { isValidTokenFormat, generateToken } from "../lib/tokens.js";
import {
    MAX_FOLDER_DEPTH,
    requireAuth,
    readJsonBody,
    folderRefFromBody,
    nameFromBody,
    folderOwnedBy,
    getFolderDepth,
} from "./shared.js";

// D1 caps a query at 100 bound parameters; leave room for the owner binding.
const CASCADE_CHUNK = 90;

function chunksOf(ids) {
    const chunks = [];
    for (let i = 0; i < ids.length; i += CASCADE_CHUNK) chunks.push(ids.slice(i, i + CASCADE_CHUNK));
    return chunks;
}

/** Clear projects.folder_id for the given folder ids (chunked to D1's bind cap). */
async function orphanProjects(env, ids, owner) {
    for (const chunk of chunksOf(ids)) {
        const placeholders = chunk.map(() => "?").join(",");
        await env.PROJECT_DB.prepare(
            `UPDATE projects SET folder_id = NULL, updated_at = datetime('now') WHERE folder_id IN (${placeholders}) AND owner = ?`
        ).bind(...chunk, owner).run();
    }
}

/** Direct child folder ids of the given parents, scoped to owner. */
async function childFolderIds(env, parentIds, owner) {
    const found = [];
    for (const chunk of chunksOf(parentIds)) {
        const placeholders = chunk.map(() => "?").join(",");
        const { results } = await env.PROJECT_DB.prepare(
            `SELECT id FROM folders WHERE parent_id IN (${placeholders}) AND owner = ?`
        ).bind(...chunk, owner).all();
        for (const row of results) found.push(row.id);
    }
    return found;
}

/** Delete one level of folders with projects orphaned before and after the DELETE. */
async function deleteFolderLevel(env, ids, owner) {
    await orphanProjects(env, ids, owner);
    for (const chunk of chunksOf(ids)) {
        const placeholders = chunk.map(() => "?").join(",");
        await env.PROJECT_DB.prepare(
            `DELETE FROM folders WHERE id IN (${placeholders}) AND owner = ?`
        ).bind(...chunk, owner).run();
    }
    await orphanProjects(env, ids, owner);
}

// GET /api/v2/folders — List all folders as a tree (caller's own folders only)
export async function listFolders(request, env) {
    const auth = await requireAuth(request, env, "project-v2-read");
    if (!auth.ok) return auth.response;

    const { results } = await env.PROJECT_DB.prepare(
        "SELECT id, name, parent_id, owner, created_at, updated_at FROM folders WHERE owner = ? ORDER BY name"
    ).bind(auth.email).all();

    // Build tree structure (in-memory, since folder counts are small)
    const folderMap = {};
    for (const f of results) {
        folderMap[f.id] = { ...f, children: [] };
    }
    const roots = [];
    for (const f of results) {
        if (f.parent_id && folderMap[f.parent_id]) {
            folderMap[f.parent_id].children.push(folderMap[f.id]);
        } else {
            roots.push(folderMap[f.id]);
        }
    }

    return json({ folders: roots });
}

// POST /api/v2/folders — Create a new folder
export async function createFolder(request, env) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    const parsed = await readJsonBody(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;

    const name = nameFromBody(body);
    if (!name) return json({ error: "name is required" }, 400);

    const parentRef = folderRefFromBody(body, "parent_id");
    if (!parentRef.ok) return json({ error: "invalid parent_id" }, 400);
    const parentId = parentRef.id;
    const id = generateToken();

    // Validate parent exists and belongs to the caller, and enforce a nesting-depth cap
    // (an unbounded chain makes the deleteFolder recursive CTE and depth walks unbounded too).
    // Bound the reference first: a malformed or oversized string must never reach D1, and
    // answers the same 404 as an unknown/foreign parent.
    if (parentId) {
        if (!isValidTokenFormat(parentId)) return json({ error: "parent folder not found" }, 404);
        if (!(await folderOwnedBy(env, parentId, auth.email))) return json({ error: "parent folder not found" }, 404);

        const parentDepth = await getFolderDepth(env, parentId, auth.email);
        if (parentDepth >= MAX_FOLDER_DEPTH) {
            return json({ error: `folder nesting too deep (max ${MAX_FOLDER_DEPTH} levels)` }, 400);
        }
    }

    // The parent-exists guard is re-evaluated inside the INSERT: the pre-checks above
    // can race a concurrent delete of the parent folder, and a row inserted under a
    // deleted parent would dangle (invisible to the tree walk / treated as a root).
    const result = await env.PROJECT_DB.prepare(
        "INSERT INTO folders (id, name, parent_id, owner, created_at, updated_at) " +
        "SELECT ?, ?, ?, ?, datetime('now'), datetime('now') " +
        "WHERE (? IS NULL OR EXISTS (SELECT 1 FROM folders WHERE id = ? AND owner = ?))"
    ).bind(id, name, parentId, auth.email, parentId, parentId, auth.email).run();

    if (result.meta.changes === 0) return json({ error: "parent folder not found" }, 404);

    return json({ id, name, parent_id: parentId, owner: auth.email }, 201);
}

// PATCH /api/v2/folders/:id — Rename a folder
export async function renameFolder(request, env, folderId) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    const parsed = await readJsonBody(request);
    if (parsed.response) return parsed.response;
    const body = parsed.body;

    const name = nameFromBody(body);
    if (!name) return json({ error: "name is required" }, 400);

    // Bound the path id before the DB write so a short/malformed id answers 404.
    if (!isValidTokenFormat(folderId)) return json({ error: "not found" }, 404);

    const result = await env.PROJECT_DB.prepare(
        "UPDATE folders SET name = ?, updated_at = datetime('now') WHERE id = ? AND owner = ?"
    ).bind(name, folderId, auth.email).run();

    if (result.meta.changes === 0) return json({ error: "not found" }, 404);

    return json({ id: folderId, name });
}

// DELETE /api/v2/folders/:id — Delete folder (cascade to sub-folders)
export async function deleteFolder(request, env, folderId) {
    const auth = await requireAuth(request, env, "project-v2");
    if (!auth.ok) return auth.response;

    // Bound the path id so a short/malformed id never reaches D1 and answers 404.
    if (!isValidTokenFormat(folderId)) return json({ error: "not found" }, 404);

    // Recursive CTE to find all descendant folders, scoped to the caller's own folders at
    // every level — this both enforces ownership and prevents traversing into a foreign
    // subtree even if one somehow existed.
    const { results: descendants } = await env.PROJECT_DB.prepare(`
        WITH RECURSIVE subfolders AS (
            SELECT id FROM folders WHERE id = ? AND owner = ?
            UNION ALL
            SELECT f.id FROM folders f
            INNER JOIN subfolders s ON f.parent_id = s.id
            WHERE f.owner = ?
        )
        SELECT id FROM subfolders
    `).bind(folderId, auth.email, auth.email).all();

    const ids = descendants.map(d => d.id);
    if (ids.length === 0) return json({ error: "not found" }, 404);

    // D1 allows at most 100 bound parameters per query, so a wide tree is chunked
    // (one binding in each chunk is the owner). Without this, deleting a folder
    // with 100+ descendants failed with "too many SQL variables".
    //
    // The recursive CTE snapshot is taken before the DELETEs. A createFolder that
    // inserts a child under a doomed parent after that snapshot (but before the
    // parent row is removed — the INSERT's EXISTS guard still passes) would leave
    // an orphan folder row behind. Sweep children of every deleted level in turn,
    // bounded by the nesting cap, so no row ends up pointing at a missing parent.
    await deleteFolderLevel(env, ids, auth.email);

    let deleted = ids.length;
    let frontier = ids;
    for (let round = 0; round <= MAX_FOLDER_DEPTH + 1; round++) {
        const extra = await childFolderIds(env, frontier, auth.email);
        if (extra.length === 0) break;
        await deleteFolderLevel(env, extra, auth.email);
        deleted += extra.length;
        frontier = extra;
    }

    return json({
        ok: true,
        deletedFolders: deleted,
        message: `Deleted ${deleted} folder(s). Projects moved to root.`
    });
}
