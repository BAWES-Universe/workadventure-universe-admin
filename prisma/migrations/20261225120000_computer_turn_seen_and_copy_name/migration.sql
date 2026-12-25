-- A job's turn was seen on the agent (kept for good), and the name each of its files is copied under
ALTER TABLE "computer_jobs" ADD COLUMN "turn_seen_at" TIMESTAMP(3);
ALTER TABLE "computer_job_inputs" ADD COLUMN "copy_name" VARCHAR(300);
