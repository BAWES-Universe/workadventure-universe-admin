-- On its own and CONCURRENTLY: bot_files takes writes while this builds.
-- The last part of a kept link. The SQL in lib/brick-files.ts (ROW_LINK_ID) reads exactly as here, or this goes unused.
-- Cut to a length an index takes: a link can end in thousands of characters
CREATE INDEX CONCURRENTLY IF NOT EXISTS "bot_files_url_file_idx" ON "bot_files" (left(regexp_replace(split_part(split_part("url", '#', 1), '?', 1), '^.*/', ''), 300));
