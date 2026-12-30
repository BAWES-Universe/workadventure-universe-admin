-- One more reason a computer job can end: `updated`. A job an agent was working when the Brick began to do its work itself is stopped and the person told.
SET lock_timeout = '5s';

ALTER TABLE "computer_jobs" DROP CONSTRAINT "computer_jobs_ended_by_check";
ALTER TABLE "computer_jobs" ADD CONSTRAINT "computer_jobs_ended_by_check" CHECK ("ended_by" IS NULL OR "ended_by" IN ('person', 'allowance', 'pool', 'off', 'deleted', 'error', 'unanswered', 'rule', 'updated'));

RESET lock_timeout;
