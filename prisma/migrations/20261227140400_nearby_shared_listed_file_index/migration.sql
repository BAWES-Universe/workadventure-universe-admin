-- On its own and CONCURRENTLY: nearby_shared_items takes writes while this builds.
-- The last part of a listed id, read as LISTED_FILE_ID in lib/brick-files.ts
CREATE INDEX CONCURRENTLY IF NOT EXISTS "nearby_shared_items_listed_file_idx" ON "nearby_shared_items" (left(regexp_replace("file_id", '^.*/', ''), 300));
