-- Where the message that told the person about a failed run went, so "Everything Brick did" can say it was told and open the chat there.
-- Nullable: runs from before this, and runs nobody was told about, have none.
SET lock_timeout = '5s';

ALTER TABLE "brick_item_runs" ADD COLUMN "told_event_id" VARCHAR(255);
ALTER TABLE "brick_item_runs" ADD COLUMN "headline" VARCHAR(120);

RESET lock_timeout;
