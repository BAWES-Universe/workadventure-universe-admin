-- Whether a waiting goal or task waits because its owner has no Universe AI usage at all, so no screen or message names a time it carries on.
ALTER TABLE "brick_items" ADD COLUMN "held_no_usage" BOOLEAN NOT NULL DEFAULT false;
