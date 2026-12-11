-- Rows that existed before a member was told apart by the hash of its name as the Brick listed it took the hash of their STORED (cleaned) name. They are marked, so that a review carried on after the change can still tell that "a  b.txt" listed again is the member it already holds (the hash of its cleaned name), while rows made since are matched by the name exactly as listed.
ALTER TABLE "file_review_items" ADD COLUMN "legacy_key" BOOLEAN NOT NULL DEFAULT false;
UPDATE "file_review_items" SET "legacy_key" = true;
