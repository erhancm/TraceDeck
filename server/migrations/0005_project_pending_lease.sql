-- Migration 0005: lease timestamps for in-flight save claims.
-- pending_at records when the current claim started (epoch milliseconds). A claim whose
-- lease is older than the recovery window can be expired by claim/download/delete paths,
-- so a worker dying mid-save no longer locks the project out forever. Existing pending
-- rows are marked immediately stale so they can be recovered after deployment.
ALTER TABLE projects ADD COLUMN pending_at INTEGER;
UPDATE projects SET pending_at = 0 WHERE pending > 0;
