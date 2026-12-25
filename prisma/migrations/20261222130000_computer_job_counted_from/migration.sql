-- When counting began for the running stretch (the readiness write), kept on each pause for the stretch before it, so a finished job's parts
-- are said from counted time and never from the claim (a wake takes minutes and none of it is the customer's). Null = not on record.
SET lock_timeout = '5s';
ALTER TABLE "computer_jobs" ADD COLUMN "counted_from" TIMESTAMP(3);
ALTER TABLE "computer_job_pauses" ADD COLUMN "counted_from" TIMESTAMP(3);
RESET lock_timeout;
