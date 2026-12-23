-- Whether the stored file behind a row is known to be theirs: one the bot server uploaded itself, or one the uploader's own
-- receipt says the sender uploaded. A column with a constant default: no table rewrite.
SET lock_timeout = '5s';
ALTER TABLE "bot_files" ADD COLUMN "upload_proven" BOOLEAN NOT NULL DEFAULT false;
RESET lock_timeout;
