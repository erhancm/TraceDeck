-- Migration 0006: per-claim blob keys so a lost-lease save cannot overwrite live bytes.
-- blob_key names the committed blob (NULL = legacy row stored at projects/<id> / hash key).
-- pending_blob_key names the key written by the active save claim; a failed or expired
-- claim only ever touches its own key and cleans it up, never the committed blob.
ALTER TABLE projects ADD COLUMN blob_key TEXT;
ALTER TABLE projects ADD COLUMN pending_blob_key TEXT;
