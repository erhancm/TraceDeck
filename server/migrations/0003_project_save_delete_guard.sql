-- Migration 0003: in-flight save / delete coordination for v2 projects.
-- pending = saves that claimed the row and have not finished writing R2/KV;
-- project_tombstones = short-lived delete markers that block new same-id claims while a
-- delete drains in-flight saves and cleans blobs.
ALTER TABLE projects ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS project_tombstones (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_project_tombstones_owner ON project_tombstones(owner);
