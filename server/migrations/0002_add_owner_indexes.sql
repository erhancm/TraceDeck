-- Migration 0002: Index the owner column on both tables.
-- v2 API now filters every folder/project query by owner (ownership enforcement),
-- so these lookups need an index to stay fast as the tables grow.

CREATE INDEX IF NOT EXISTS idx_folders_owner ON folders(owner);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner);
