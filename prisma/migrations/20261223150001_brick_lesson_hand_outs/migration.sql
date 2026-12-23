-- Brick schools: who asked for a lesson (its owner, or the Brick set to learn by itself), and the name of the hand-out of its test.
SET lock_timeout = '5s';

ALTER TABLE "brick_lessons" ADD COLUMN IF NOT EXISTS "asked_by" VARCHAR(8),
    ADD COLUMN IF NOT EXISTS "lease" VARCHAR(36);

RESET lock_timeout;
