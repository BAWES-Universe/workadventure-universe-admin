-- Each problem a review found, with where it is (page or tab), so the finished card can link it there.
-- A constant default: no row is rewritten, and a row from before reads as "no problems listed" (its count stays in "findings").
SET lock_timeout = '5s';
ALTER TABLE "file_review_items" ADD COLUMN "problems" JSONB NOT NULL DEFAULT '[]';
RESET lock_timeout;
