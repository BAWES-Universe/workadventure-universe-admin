-- A member of a reviewed file is told apart by the hash of its name as the Brick listed it (two names that read alike once cleaned, such as "a  b.txt" and "a b.txt", are two members). Rows that exist already take the hash of their stored name.
ALTER TABLE "file_review_items" ADD COLUMN "key" VARCHAR(64);
UPDATE "file_review_items" SET "key" = encode(sha256(convert_to("name", 'UTF8')), 'hex');
ALTER TABLE "file_review_items" ALTER COLUMN "key" SET NOT NULL;
CREATE UNIQUE INDEX "file_review_items_review_id_key_key" ON "file_review_items"("review_id", "key");
