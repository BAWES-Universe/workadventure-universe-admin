-- The removal handout looks at one batch at a time, the one that has waited longest for its turn, and asks only what names
-- those files (lib/brick-files.ts). "turn_at": when it was last looked at, or listed.
SET lock_timeout = '5s';
ALTER TABLE "bot_file_removal_queue" ADD COLUMN IF NOT EXISTS "turn_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_removed_at_turn_at_idx" ON "bot_file_removal_queue"("removed_at", "turn_at");
CREATE INDEX IF NOT EXISTS "bot_files_file_id_idx" ON "bot_files"("file_id");
-- The last part of a kept link or listed id. The SQL in lib/brick-files.ts reads exactly as here, or these go unused. Cut to
-- a length an index takes: a link can end in thousands of characters
CREATE INDEX IF NOT EXISTS "bot_files_url_file_idx" ON "bot_files" (left(regexp_replace(split_part(split_part("url", '#', 1), '?', 1), '^.*/', ''), 300));
CREATE INDEX IF NOT EXISTS "nearby_shared_items_link_file_idx" ON "nearby_shared_items" (left(regexp_replace(replace(split_part(split_part("link", '#', 1), '?', 1), chr(92), '/'), '^.*/', ''), 300));
CREATE INDEX IF NOT EXISTS "nearby_shared_items_listed_file_idx" ON "nearby_shared_items" (left(regexp_replace("file_id", '^.*/', ''), 300));
RESET lock_timeout;
