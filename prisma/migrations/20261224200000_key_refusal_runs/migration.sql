-- Calls a key's provider refused in a row, counted in the database so every copy of Orbit sees the same run.
-- Constant defaults: no row is rewritten. The lock is brief, and a lock that can't be had soon fails the deploy rather than queueing behind it.
SET lock_timeout = '5s';

ALTER TABLE "bots_ai_providers"
  ADD COLUMN "refused_in_a_row" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "check_claim" TEXT,
  ADD COLUMN "failed_run" TEXT;

ALTER TABLE "voice_providers"
  ADD COLUMN "refused_recognition" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refused_speech" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refused_recognition_at" TIMESTAMP(3),
  ADD COLUMN "refused_speech_at" TIMESTAMP(3),
  ADD COLUMN "down_each_since" TIMESTAMP(3),
  ADD COLUMN "down_reason_recognition" VARCHAR(20),
  ADD COLUMN "down_reason_speech" VARCHAR(20),
  ADD COLUMN "recovered_recognition" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "recovered_speech" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "check_claim" TEXT;

RESET lock_timeout;
