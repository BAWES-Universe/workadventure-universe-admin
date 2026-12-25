-- One seamless Brick, slice 1: the door for the Brick's own steps on its computer (lib/computer-hands).
-- New columns with a constant default and one new table: no row is rewritten. computer_jobs is locked for the moment it takes.
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" ADD COLUMN "hands" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_seq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "computer_jobs" ADD COLUMN "hand_cut_seq" INTEGER NOT NULL DEFAULT 0;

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

RESET lock_timeout;
