-- A wait that goes on past the time it named is said once more, and after that only its card changes
SET lock_timeout = '5s';

ALTER TABLE "brick_items"
  ADD COLUMN "held_times" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "held_told_until" TIMESTAMP(3),
  ADD COLUMN "held_event_id" VARCHAR(255),
  ADD COLUMN "held_delivery" VARCHAR(64),
  -- The owner's own AI account this wait may end on: the one the Brick was set to and that is only resting, or the one they said go on for
  ADD COLUMN "held_go_on_ref" TEXT,
  -- The tap that last said "Go on", so that the same tap asked again is answered and starts nothing more
  ADD COLUMN "held_go_on_key" VARCHAR(64);

RESET lock_timeout;

-- A wait already said before these columns was said once: it is said once more when the time it named has passed
UPDATE "brick_items"
  SET "held_times" = 1, "held_told_until" = "next_due_at"
  WHERE "held_told_at" IS NOT NULL AND "held_since" IS NOT NULL AND "next_due_at" IS NOT NULL AND "held_no_usage" = false;

-- A wait that began with the Brick on its owner's own account still ends by itself, when nothing about the Brick has changed since it
-- began. Where that can't be known, the wait stays for the owner's "Go on"
UPDATE "brick_items" i
  SET "held_go_on_ref" = b."ai_provider_ref"
  FROM "bots" b
  JOIN "bots_ai_providers" p ON p."provider_id" = b."ai_provider_ref" AND p."owner_id" = b."owner_id"
  WHERE b."id" = i."bot_id" AND i."held_since" IS NOT NULL AND b."updated_at" <= i."held_since";
