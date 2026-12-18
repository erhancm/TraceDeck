// =============================================================================
//  TraceDeck — v2 API router (D1 folder system)
// =============================================================================
//  Phase B of the folder-based file system migration. Dispatch for the folder and
//  project CRUD routes; the handlers live in ./v2/folders.js (folder tree) and
//  ./v2/projects.js (project blobs), with the shared auth/throttle/body gates in
//  ./v2/shared.js.
//
//  Endpoints:
//    GET    /api/v2/limits               — The caps this deployment enforces
//    GET    /api/v2/folders              — List all folders (tree structure)
//    POST   /api/v2/folders              — Create folder { name, parent_id? }
//    PATCH  /api/v2/folders/:id          — Rename folder { name }
//    DELETE /api/v2/folders/:id          — Delete folder (cascade to sub-folders)
//    GET    /api/v2/projects             — List projects (?folder=:id or root)
//    GET    /api/v2/projects/:id         — Download project blob
//    POST   /api/v2/projects             — Save/create project (with folder_id)
//    DELETE /api/v2/projects/:id         — Delete project
//    PATCH  /api/v2/projects/:id/move    — Move project to folder { folder_id }
//    PATCH  /api/v2/projects/:id/rename  — Rename project { name }
// =============================================================================

import { json, internalError, methodNotAllowed, withoutBody } from "./lib/http.js";
import { guardApiMethod } from "./lib/api-methods.js";
import {
    listFolders,
    createFolder,
    renameFolder,
    deleteFolder,
} from "./v2/folders.js";
import {
    listProjects,
    fetchProject,
    getLimits,
    createProject,
    deleteProject,
    moveProject,
    renameProject,
} from "./v2/projects.js";

async function routeV2(request, env, pathname, requestMethod) {
    const denied = guardApiMethod(pathname, requestMethod);
    if (denied) return denied;
    // HEAD runs the matching GET handler; handleV2() strips the body it returns.
    const method = requestMethod === "HEAD" ? "GET" : requestMethod;

    // /api/v2/limits
    if (pathname === "/api/v2/limits" && method === "GET") return await getLimits(request, env);

    // /api/v2/folders[/:id]
    if (pathname === "/api/v2/folders" && method === "GET") return await listFolders(request, env);
    if (pathname === "/api/v2/folders" && method === "POST") return await createFolder(request, env);

    const folderMatch = pathname.match(/^\/api\/v2\/folders\/([A-Za-z0-9_-]{1,64})$/);
    if (folderMatch) {
        const folderId = folderMatch[1];
        if (method === "PATCH") return await renameFolder(request, env, folderId);
        if (method === "DELETE") return await deleteFolder(request, env, folderId);
        return methodNotAllowed(["PATCH", "DELETE"]);
    }

    // /api/v2/projects[/:id][/move|/rename]
    if (pathname === "/api/v2/projects" && method === "GET") return await listProjects(request, env);
    if (pathname === "/api/v2/projects" && method === "POST") return await createProject(request, env);

    const projectMatch = pathname.match(/^\/api\/v2\/projects\/([A-Za-z0-9_-]{1,64})$/);
    if (projectMatch) {
        const projectId = projectMatch[1];
        if (method === "GET") return await fetchProject(request, env, projectId);
        if (method === "DELETE") return await deleteProject(request, env, projectId);
        return methodNotAllowed(["GET", "HEAD", "DELETE"]);
    }

    const projectMoveMatch = pathname.match(/^\/api\/v2\/projects\/([A-Za-z0-9_-]{1,64})\/move$/);
    if (projectMoveMatch && method === "PATCH") return await moveProject(request, env, projectMoveMatch[1]);

    const projectRenameMatch = pathname.match(/^\/api\/v2\/projects\/([A-Za-z0-9_-]{1,64})\/rename$/);
    if (projectRenameMatch && method === "PATCH") return await renameProject(request, env, projectRenameMatch[1]);

    return json({ error: "not found" }, 404);
}

export async function handleV2(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    let res;
    try {
        res = await routeV2(request, env, pathname, method);
    } catch (err) {
        res = internalError(err);
    }
    // HEAD carries the GET status and headers but no body — including a 500 built in the
    // catch above (returning internalError() directly leaked the JSON body on HEAD).
    return method === "HEAD" ? withoutBody(res) : res;
}
