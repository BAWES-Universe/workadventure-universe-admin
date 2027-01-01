-- Undo of "Same as": which problem each one was put into itself, and whether it was New or Working on
ALTER TABLE "brick_report_problems" ADD COLUMN "grouped_into" TEXT, ADD COLUMN "grouped_from" VARCHAR(10);
