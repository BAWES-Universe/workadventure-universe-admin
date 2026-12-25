-- One seamless Brick, slice 1: the door for the Brick's own steps on its computer (lib/computer-hands).
-- New columns with a constant default and one new table: no row is rewritten. computer_jobs is locked for the moment it takes.
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" ADD COLUMN "hands" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_seq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_cut_to" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_cut_seq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_cut_tried" TIMESTAMP(3);

-- What a Stop, Pause, take over or ending has to end on the computer is decided by the very statement that makes it, so no path can
-- forget it and a cut that comes late never reaches what was started afterwards.
CREATE OR REPLACE FUNCTION "computer_jobs_hand_cut"() RETURNS trigger AS $$
BEGIN
  NEW."hand_cut_to" := NEW."hand_seq";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "computer_jobs_hand_cut" BEFORE UPDATE ON "computer_jobs" FOR EACH ROW
  WHEN (NEW."hands" AND (
    (NEW."status" IS DISTINCT FROM OLD."status" AND NEW."status" IN ('queued', 'done', 'stopped', 'failed'))
    OR (NEW."control" = 'person' AND OLD."control" IS DISTINCT FROM 'person')
  ))
  EXECUTE FUNCTION "computer_jobs_hand_cut"();

CREATE TABLE "computer_hand_steps" (
    "job_id" TEXT NOT NULL,
    "step_id" VARCHAR(64) NOT NULL,
    "person_id" TEXT NOT NULL,
    "purpose" VARCHAR(20) NOT NULL DEFAULT 'work',
    "kind" VARCHAR(10) NOT NULL,
    "args_hash" VARCHAR(64) NOT NULL,
    "seq" INTEGER NOT NULL,
    "owner_epoch" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL,
    "state" VARCHAR(10) NOT NULL DEFAULT 'running',
    "outcome" JSONB,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "computer_hand_steps_pkey" PRIMARY KEY ("job_id","step_id")
);

CREATE INDEX "computer_hand_steps_state_started_at_idx" ON "computer_hand_steps"("state", "started_at");

ALTER TABLE "computer_hand_steps" ADD CONSTRAINT "computer_hand_steps_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "computer_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "computer_hand_records" (
    "job_id" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "data" JSONB NOT NULL,

    CONSTRAINT "computer_hand_records_pkey" PRIMARY KEY ("job_id","n")
);

ALTER TABLE "computer_hand_records" ADD CONSTRAINT "computer_hand_records_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "computer_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The record holds the person's words: they go in the statement that ends the job, whichever path ends it. What stays is what is
-- not words, so a later job knows the next day what is on the computer: each file, where it came from, and its measurement
CREATE OR REPLACE FUNCTION "computer_jobs_hand_record_gone"() RETURNS trigger AS $$
BEGIN
  DELETE FROM "computer_hand_records" WHERE "job_id" = NEW."id" AND "kind" NOT IN ('file', 'measured');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "computer_jobs_hand_record_gone" AFTER UPDATE ON "computer_jobs" FOR EACH ROW
  WHEN (NEW."hands" AND NEW."status" IS DISTINCT FROM OLD."status" AND NEW."status" IN ('done', 'stopped', 'failed'))
  EXECUTE FUNCTION "computer_jobs_hand_record_gone"();

RESET lock_timeout;
