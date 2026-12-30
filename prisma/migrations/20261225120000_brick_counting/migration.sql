-- Counting the use of a Brick that does the work itself (slice 6). Two columns with a constant default or none: no table is rewritten.
SET lock_timeout = '5s';

-- A job the Brick does itself that waits for its person's answer: that time is not counted.
ALTER TABLE "computer_jobs" ADD COLUMN "answer_wait_since" TIMESTAMP(3);

-- A model call that is part of answering and not a reply itself.
ALTER TABLE "bots_ai_usage" ADD COLUMN "not_reply" BOOLEAN NOT NULL DEFAULT false;

RESET lock_timeout;
