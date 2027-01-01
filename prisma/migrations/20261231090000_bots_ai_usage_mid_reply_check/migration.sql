-- The check of a message sent while a bot is still writing (game #315): one small call on the bot's key. Its row keeps what it cost and
-- is never counted as a reply anywhere. It arrives marked a greeting, which every reply limit already leaves out; this says what it was,
-- so the pages that count replies can leave it out too. Adds one column with a default, so servers from before it keep working.
ALTER TABLE "bots_ai_usage" ADD COLUMN "mid_reply_check" BOOLEAN NOT NULL DEFAULT false;
