-- A job's turn was seen on the agent (kept for good).
-- (The name says "copy_name" too: that column was taken out before release, a file's name on the job being its name on the computer. The folder keeps its name so a database that applied it is not asked to add the column again.)
ALTER TABLE "computer_jobs" ADD COLUMN "turn_seen_at" TIMESTAMP(3);
