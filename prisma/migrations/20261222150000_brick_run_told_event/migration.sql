-- Where the message that told the person about a failed run went, so "Everything Brick did" can say it was told and open the chat there.
-- Nullable: runs from before this, and runs nobody was told about, have none.
-- told_at is when the person was told, kept also when the message was not named. headline is what a run's message was, in a few words.
SET lock_timeout = '5s';

ALTER TABLE "brick_item_runs" ADD COLUMN "told_event_id" VARCHAR(255);
ALTER TABLE "brick_item_runs" ADD COLUMN "told_at" TIMESTAMP(3);
ALTER TABLE "brick_item_runs" ADD COLUMN "headline" VARCHAR(120);

RESET lock_timeout;
