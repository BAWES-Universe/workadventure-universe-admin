-- How an App watch is paced, what it searches for and what the search left out. Only adds columns.
ALTER TABLE "brick_wakes"
  ADD COLUMN "pace_minutes" INTEGER,
  ADD COLUMN "polled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "search" VARCHAR(500),
  ADD COLUMN "looks_for" VARCHAR(300),
  ADD COLUMN "days" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "left_out_at" TIMESTAMP(3),
  ADD COLUMN "left_out" INTEGER;
