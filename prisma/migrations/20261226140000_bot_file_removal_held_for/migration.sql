-- Whose rows hold a queued removal: the person who sent the file that asked for it. Two people can ask for one upload, each
-- in a row of their own
-- AlterTable
ALTER TABLE "bot_file_removal_queue"
    ADD COLUMN IF NOT EXISTS "held_for" VARCHAR(320) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS "waits_for_lists" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "lists_hold_until" TIMESTAMP(3);

-- DropIndex
DROP INDEX IF EXISTS "bot_file_removal_queue_bucket_file_id_key";

-- CreateIndex
CREATE UNIQUE INDEX "bot_file_removal_queue_bucket_file_id_held_for_key" ON "bot_file_removal_queue"("bucket", "file_id", "held_for");

-- Only for a database that ran an earlier head of the open pull request: carry its queued rows over and drop its columns.
-- "bot_file_removals" is left alone: another change adds a column of its own there
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'bot_file_removal_queue' AND column_name = 'held_until') THEN
    UPDATE "bot_file_removal_queue" SET "lists_hold_until" = COALESCE("held_until", "created_at" + interval '30 days') WHERE "waits_for_lists" OR "held_until" IS NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'bot_file_removal_queue' AND column_name = 'asked_at') THEN
    UPDATE "bot_file_removal_queue" SET "lists_hold_until" = "asked_at" + interval '30 days' WHERE "waits_for_lists";
  END IF;
END $$;

UPDATE "bot_file_removal_queue" SET "waits_for_lists" = true WHERE "lists_hold_until" IS NOT NULL;
-- A row queued before this rule does not say whose copy holds it, so it waits while any row opens the upload. A hold by the
-- lists of what was shared nearby that already ended keeps it from waiting for those
UPDATE "bot_file_removal_queue" SET "waits_for_lists" = true, "lists_hold_until" = "created_at" WHERE NOT "waits_for_lists";

ALTER TABLE "bot_file_removal_queue" DROP COLUMN IF EXISTS "held_until", DROP COLUMN IF EXISTS "asked_at";
