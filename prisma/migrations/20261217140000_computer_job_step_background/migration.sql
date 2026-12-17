-- Whether the step a computer job is on has no browser page to show (game #2170: Watch shows "Background activity" and the last step instead of a blank page).
-- One nullable column, no default, no rewrite: an older Orbit ignores it (and never writes it), an older runner never sends it, and null means "not said", which keeps Watch as it was.
-- `ALTER TABLE` takes a brief lock on computer_jobs: a lock timeout undoes the migration (`prisma migrate resolve --rolled-back 20261217140000_computer_job_step_background`, then deploy again).
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" ADD COLUMN "step_background" BOOLEAN;

RESET lock_timeout;
