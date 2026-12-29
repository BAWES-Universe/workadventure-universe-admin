-- On its own and CONCURRENTLY: nearby_shared_items takes writes while this builds.
-- The last part of a shared link, read as LISTED_LINK_ID in lib/brick-files.ts
CREATE INDEX CONCURRENTLY IF NOT EXISTS "nearby_shared_items_link_file_idx" ON "nearby_shared_items" (left(regexp_replace(replace(split_part(split_part("link", '#', 1), '?', 1), chr(92), '/'), '^.*/', ''), 300));
