-- Whether the stored file behind a row is known to be theirs: one the bot server uploaded itself, or one the uploader's own
-- receipt says the sender uploaded. A column with a constant default: no table rewrite.
SET lock_timeout = '5s';
ALTER TABLE "bot_files" ADD COLUMN "upload_proven" BOOLEAN NOT NULL DEFAULT false;
RESET lock_timeout;
-- Removals that may have to wait live apart from "bot_file_removals": the release before hands out every row of that table.
-- "waits_for_lists": listed by itself rather than asked for, so it also waits for lists of what was shared nearby
-- (lib/brick-files.ts)
CREATE TABLE IF NOT EXISTS "bot_file_removal_queue" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "bucket" VARCHAR(255) NOT NULL,
    "file_id" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "waits_for_lists" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "bot_file_removal_queue_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_created_at_idx" ON "bot_file_removal_queue"("created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "bot_file_removal_queue_bucket_file_id_key" ON "bot_file_removal_queue"("bucket", "file_id");
-- A stored file (a bucket and an id) that someone sent nearby before this column keeps being removed with its row, as before.
-- A row that only keeps a link was never removed with it, so it gets no mark. Only rows added from here on need one.
UPDATE "bot_files" SET "upload_proven" = true WHERE "chat_kind" = 'nearby' AND "source" = 'person' AND "bucket" <> '' AND "file_id" <> '';
-- "handed_at": given to the bot server to remove, so no new reference to the stored file is taken. "removed_at": it confirmed.
ALTER TABLE "bot_file_removal_queue" ADD COLUMN IF NOT EXISTS "handed_at" TIMESTAMP(3);
ALTER TABLE "bot_file_removal_queue" ADD COLUMN IF NOT EXISTS "removed_at" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_file_id_idx" ON "bot_file_removal_queue"("file_id");
-- Confirmed ones stay, so what is still to be handed out is found past them
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_removed_at_created_at_idx" ON "bot_file_removal_queue"("removed_at", "created_at");
