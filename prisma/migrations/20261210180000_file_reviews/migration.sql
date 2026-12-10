-- Long reviews of one chat file (file reading, step 8): found / read / reviewed per file, short notes kept as it goes, so a stopped review carries on without reading again.
-- Both tables go with the file (Forget, removing the file) and with the Brick.
CREATE TABLE "file_reviews" (
    "id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "person_id" TEXT NOT NULL,
    "bot_file_id" TEXT NOT NULL,
    "file_name" VARCHAR(255) NOT NULL,
    "file_bytes" INTEGER NOT NULL,
    "file_sig" VARCHAR(64) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'running',
    "stop_reason" VARCHAR(20),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "file_reviews_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "file_review_items" (
    "id" TEXT NOT NULL,
    "review_id" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "state" VARCHAR(10) NOT NULL DEFAULT 'pending',
    "reason" VARCHAR(12),
    "note" VARCHAR(600),
    "findings" INTEGER NOT NULL DEFAULT 0,
    "reviewed_at" TIMESTAMP(3),

    CONSTRAINT "file_review_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "file_reviews_bot_id_person_id_status_idx" ON "file_reviews"("bot_id", "person_id", "status");
CREATE INDEX "file_reviews_bot_file_id_idx" ON "file_reviews"("bot_file_id");
CREATE UNIQUE INDEX "file_review_items_review_id_ordinal_key" ON "file_review_items"("review_id", "ordinal");
CREATE INDEX "file_review_items_review_id_idx" ON "file_review_items"("review_id");

ALTER TABLE "file_reviews" ADD CONSTRAINT "file_reviews_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "file_reviews" ADD CONSTRAINT "file_reviews_bot_file_id_fkey" FOREIGN KEY ("bot_file_id") REFERENCES "bot_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "file_review_items" ADD CONSTRAINT "file_review_items_review_id_fkey" FOREIGN KEY ("review_id") REFERENCES "file_reviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;
