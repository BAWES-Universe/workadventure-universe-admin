-- A file given to a job again keeps that it had arrived on the computer once
ALTER TABLE "computer_job_inputs" ADD COLUMN "arrived_before_at" TIMESTAMP(3);
