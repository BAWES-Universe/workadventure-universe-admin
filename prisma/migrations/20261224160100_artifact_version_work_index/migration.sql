-- On its own and CONCURRENTLY: artifact_versions takes writes while this builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "artifact_versions_work_id_idx" ON "artifact_versions"("work_id");
