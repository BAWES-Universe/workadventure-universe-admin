-- Goals and checks may use the computer (the owner agrees per goal), and the once-a-month "most of your computer time is used" line.
-- Additive: new columns with a constant default or none (no table rewrite), and one new table. Every lock wait is bounded.
SET lock_timeout = '5s';

-- The owner's yes for this one goal or task. False is how every goal ran before: without a computer.
ALTER TABLE "brick_items" ADD COLUMN "computer" BOOLEAN NOT NULL DEFAULT false;
-- Since when a due check waits because the owner has control of the computer; empty when it does not wait.
ALTER TABLE "brick_items" ADD COLUMN "computer_wait_since" TIMESTAMP(3);
-- This run waited for the owner to hand the computer back ("Waited while you had control").
ALTER TABLE "brick_item_runs" ADD COLUMN "waited_computer" BOOLEAN NOT NULL DEFAULT false;
-- What a job a check started answered with, for that check to read. Empty for every other job.
ALTER TABLE "computer_jobs" ADD COLUMN "run_answer" VARCHAR(4000);
-- When that check was given the answer. Empty until then.
ALTER TABLE "computer_jobs" ADD COLUMN "check_read_at" TIMESTAMP(3);

-- One warning a person a month, carried by one job's report until it is delivered.
CREATE TABLE "computer_time_warnings" (
    "person_id" TEXT NOT NULL,
    "month" VARCHAR(7) NOT NULL,
    "job_id" TEXT NOT NULL,
    "told_at" TIMESTAMP(3),
    CONSTRAINT "computer_time_warnings_pkey" PRIMARY KEY ("person_id", "month"),
    CONSTRAINT "computer_time_warnings_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
