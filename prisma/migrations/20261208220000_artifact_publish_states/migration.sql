-- Publish screens, round 2 (Khalid 9 Dec 2026).
--
-- 1. follows_latest: older pages shared by link keep showing every change to visitors ("Every change goes live") until their
--    owner chooses "Only publish when I choose". Only pages that are shared by link and were never published are marked: a page
--    with a published version already shows that version, and Public with nothing published was never open to visitors.
--    Everything shared by link from now on starts as "Not published yet" (no visitor can open it until its owner publishes).
ALTER TABLE "artifacts" ADD COLUMN "follows_latest" BOOLEAN NOT NULL DEFAULT false;
UPDATE "artifacts" SET "follows_latest" = true WHERE "open_scope" = 'link' AND "published_version" IS NULL;

-- 2. The title each version had, so Restore brings back the title with the version. Existing versions stay empty: restoring
--    one keeps the title the artifact has now.
ALTER TABLE "artifact_versions" ADD COLUMN "title" VARCHAR(120);
