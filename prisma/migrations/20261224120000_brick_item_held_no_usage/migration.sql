-- Whether a waiting goal or task waits because its owner has no Universe AI usage at all, so no screen or message names a time it carries on.
-- Adding the column takes the table only for an instant; if it cannot have it within the wait, the migration stops and is run again.
SET lock_timeout = '5s';
ALTER TABLE "brick_items" ADD COLUMN "held_no_usage" BOOLEAN NOT NULL DEFAULT false;
-- Set when a run's sent message left news for the next one, to how that run reports it. A column of its own, so an older Orbit still reads the saved report.
ALTER TABLE "brick_item_runs" ADD COLUMN "delivered_more" VARCHAR(10);
-- The try of a run that was checked against its owner's usage for Universe AI, so another try is checked for itself.
ALTER TABLE "brick_item_runs" ADD COLUMN "universe_attempt" INTEGER;
RESET lock_timeout;
