-- 20261206120000_computer_job_outward_step added the flag with false for every row, so a job that was ALREADY waiting for its person at a step where something goes out or is
-- paid (details, upload, pay, submit) when that migration ran would end without it, and Brick's report could say "nothing was sent or paid" about a job that waited at such a step.
-- The rule is safe: only a row that records such a wait (the one it is in now, or the one it was in when it ended) is set, and the flag is never cleared. A job that waited at such
-- a step before that migration and has since moved on left no record of it, so it cannot be restored here and keeps false (its report still turns on an effect row, or a wait at its end).
-- The earlier migration is not edited: it has already run on the development database.
UPDATE "computer_jobs" SET "outward_step" = true
WHERE "outward_step" = false
  AND ("waiting_for" IN ('details', 'upload', 'pay', 'submit') OR "end_waiting_for" IN ('details', 'upload', 'pay', 'submit'));
