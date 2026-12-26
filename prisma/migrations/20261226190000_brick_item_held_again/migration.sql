-- A wait that goes on past the time it named is said once more, and after that only its card changes
ALTER TABLE "brick_items"
  ADD COLUMN "held_times" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "held_told_until" TIMESTAMP(3),
  ADD COLUMN "held_event_id" VARCHAR(255),
  ADD COLUMN "held_delivery" VARCHAR(64);
