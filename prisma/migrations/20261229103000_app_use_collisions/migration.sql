-- One row for each observation that found its provider receipt already used by another call.
-- One new table that points at nothing: no lock on any existing table is needed.
-- Roll forward only. To undo before anything is written: DROP TABLE "app_use_collisions".
CREATE TABLE "app_use_collisions" (
    "event_id" VARCHAR(255) NOT NULL,
    "provider" VARCHAR(10) NOT NULL,
    "other_event_ids" TEXT[],
    "held_again_event_ids" TEXT[],
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "alerted_at" TIMESTAMP(3),
    CONSTRAINT "app_use_collisions_pkey" PRIMARY KEY ("event_id")
);

CREATE INDEX "app_use_collisions_recorded_at_idx" ON "app_use_collisions"("recorded_at");
