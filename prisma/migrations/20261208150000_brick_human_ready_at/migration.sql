-- When the person last got the screen for real (the take-over fence was proved). A screen the person never opened, or closed long ago, is how Orbit
-- tells a computer nobody is looking at from one whose screen is still opening: the sweep hands such a computer back after a short while.
ALTER TABLE "brick_computers" ADD COLUMN "human_ready_at" TIMESTAMP(3);

-- Two more things Brick says about a job, once each (computer_job_tellings): `screen_back` (the person's screen was gone, so Orbit handed the computer back) and `reminder` (halfway through a wait nobody answered)
ALTER TABLE "computer_job_tellings" DROP CONSTRAINT "computer_job_tellings_check";
ALTER TABLE "computer_job_tellings" ADD CONSTRAINT "computer_job_tellings_check" CHECK ("kind" IN ('paused', 'carried_on', 'can_carry_on', 'back_in_line', 'screen_back', 'reminder') AND ("why" IS NULL OR "why" IN ('allowance', 'rule')) AND "seq" >= 1);
