-- How long a job the Brick does itself waited for its person's answer, so Usage can say that time and that it was not counted.
-- One column with a constant default: no row is rewritten.
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" ADD COLUMN "waited_seconds" INTEGER NOT NULL DEFAULT 0;

RESET lock_timeout;
