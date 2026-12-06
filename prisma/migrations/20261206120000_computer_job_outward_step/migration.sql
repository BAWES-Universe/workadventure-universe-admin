-- A computer job remembers that it waited for its person at a step where something goes out or is paid (details, upload, pay, submit), so
-- Brick's report only says "nothing was sent or paid" when sending or paying was part of the job. A constant default: no table rewrite.
ALTER TABLE "computer_jobs" ADD COLUMN "outward_step" BOOLEAN NOT NULL DEFAULT false;
