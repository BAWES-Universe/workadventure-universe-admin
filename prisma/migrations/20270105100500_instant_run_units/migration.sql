-- How many priced units an Instant run could cost at most, so an action that cost too much is compared like with like.
ALTER TABLE "instant_runs" ADD COLUMN "units" INTEGER;
