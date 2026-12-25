-- How long a job the Brick does itself waited for its person's answer, so Usage can say that time and that it was not counted.
-- Two columns with constant defaults: no row is rewritten.
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" ADD COLUMN "waited_seconds" INTEGER NOT NULL DEFAULT 0;
-- Only a wait that was the person's to end (a yes card, a hand over) is said to them as waiting
ALTER TABLE "computer_jobs" ADD COLUMN "answer_wait_asked" BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;

-- One more thing Brick says, once a month for each person: `month_low`, the warning that most of this month's computer time is used (the one seamless Brick).
ALTER TABLE "computer_job_tellings" DROP CONSTRAINT "computer_job_tellings_check";
ALTER TABLE "computer_job_tellings" ADD CONSTRAINT "computer_job_tellings_check" CHECK ("kind" IN ('paused', 'carried_on', 'can_carry_on', 'back_in_line', 'screen_back', 'reminder', 'month_low') AND ("why" IS NULL OR "why" IN ('allowance', 'rule')) AND "seq" >= 1);
