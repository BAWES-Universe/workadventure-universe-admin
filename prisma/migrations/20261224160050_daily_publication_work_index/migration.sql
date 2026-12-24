-- On its own and CONCURRENTLY: the record takes writes while this builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "daily_publications_user_id_work_id_idx" ON "daily_publications"("user_id", "work_id");
