-- Whether the stored file behind a row is known to be theirs: one the bot server uploaded itself, or one the uploader's own
-- receipt says the sender uploaded. A column with a constant default: no table rewrite.
SET lock_timeout = '5s';
ALTER TABLE "bot_files" ADD COLUMN "upload_proven" BOOLEAN NOT NULL DEFAULT false;
-- A removal listed by itself rather than asked for also waits for lists of what was shared nearby (lib/brick-files.ts)
ALTER TABLE "bot_file_removals" ADD COLUMN "waits_for_lists" BOOLEAN NOT NULL DEFAULT false;
RESET lock_timeout;
-- What people sent nearby before this column keeps being removed with its row, as before. Only rows added from here on need the
-- mark.
UPDATE "bot_files" SET "upload_proven" = true WHERE "chat_kind" = 'nearby' AND "source" = 'person';
