-- Each problem a review found, with where it is (page or tab), so the finished card can link it there.
-- A constant default: no row is rewritten, and a row from before reads as "no problems listed" (its count stays in "findings").
ALTER TABLE "file_review_items" ADD COLUMN "problems" JSONB NOT NULL DEFAULT '[]';
