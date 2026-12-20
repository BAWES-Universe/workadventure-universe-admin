-- Nullable additions keep personal taps and Bricks created before this release working as before.
SET lock_timeout = '5s';

ALTER TABLE "bots" ADD COLUMN "side_by_side_told_at" TIMESTAMP(3);
ALTER TABLE "meter_requests" ADD COLUMN "asked_by_brick_id" TEXT;

RESET lock_timeout;
