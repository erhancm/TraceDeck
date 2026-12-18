-- Migration 0004: defer visible project metadata until the blob write commits.
-- A save records its target metadata in pending_* and bumps pending; readers keep
-- seeing the previous committed name/folder/size (and blob) until the post-write
-- UPDATE flips all of them together. committed = 0 marks a new project that has no
-- committed version yet, so listings hide it until its first save finishes.
ALTER TABLE projects ADD COLUMN pending_name TEXT;
ALTER TABLE projects ADD COLUMN pending_folder_id TEXT;
ALTER TABLE projects ADD COLUMN pending_size INTEGER;
ALTER TABLE projects ADD COLUMN committed INTEGER NOT NULL DEFAULT 1;
