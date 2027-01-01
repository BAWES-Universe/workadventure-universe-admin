-- A chat file added to a job that already exists (with what the person told it), not one it was started with: when such a copy fails the job goes on and is told, where a failed copy of a file the job was started with ends it
ALTER TABLE "computer_job_inputs" ADD COLUMN IF NOT EXISTS "added" BOOLEAN NOT NULL DEFAULT false;
