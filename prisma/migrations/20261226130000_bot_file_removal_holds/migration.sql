-- How a queued removal is held, in one column: until "held_until" at most, or for as long as something names the file (null)
-- AlterTable
ALTER TABLE "bot_file_removal_queue"
    ADD COLUMN IF NOT EXISTS "held_until" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "waits_for_lists" BOOLEAN NOT NULL DEFAULT false;

-- Rows queued under the step before: those held for lists keep their end date. The rest of this block is for test databases
-- that ran an earlier draft of these two steps
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'bot_file_removal_queue' AND column_name = 'lists_hold_until') THEN
    UPDATE "bot_file_removal_queue" SET "held_until" = "lists_hold_until", "waits_for_lists" = true WHERE "lists_hold_until" IS NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'bot_file_removals' AND column_name = 'waits_for_lists') THEN
    INSERT INTO "bot_file_removal_queue" ("id", "bot_id", "bucket", "file_id", "created_at", "held_until", "waits_for_lists")
      SELECT "id", "bot_id", "bucket", "file_id", "created_at", "created_at" + interval '30 days', true FROM "bot_file_removals" WHERE "waits_for_lists"
      ON CONFLICT DO NOTHING;
    DELETE FROM "bot_file_removals" WHERE "waits_for_lists";
  END IF;
END $$;

ALTER TABLE "bot_file_removal_queue" DROP COLUMN IF EXISTS "lists_hold_until", DROP COLUMN IF EXISTS "asked_at";
ALTER TABLE "bot_file_removals" DROP COLUMN IF EXISTS "waits_for_lists";
