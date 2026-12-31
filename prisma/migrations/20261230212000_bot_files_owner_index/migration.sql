-- On its own and CONCURRENTLY: bot_files takes writes while this builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "bot_files_owner_id_idx" ON "bot_files"("owner_id");
