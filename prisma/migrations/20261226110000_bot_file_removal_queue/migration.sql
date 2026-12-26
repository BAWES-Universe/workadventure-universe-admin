-- Removals that may have to wait live apart from "bot_file_removals": the release before hands out every row of that table
-- CreateTable
CREATE TABLE "bot_file_removal_queue" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "bucket" VARCHAR(255) NOT NULL,
    "file_id" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "asked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "waits_for_lists" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "bot_file_removal_queue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bot_file_removal_queue_created_at_idx" ON "bot_file_removal_queue"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "bot_file_removal_queue_bucket_file_id_key" ON "bot_file_removal_queue"("bucket", "file_id");


-- A test database that ran an earlier draft of this change marked such rows in "bot_file_removals". Move them over.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'bot_file_removals' AND column_name = 'waits_for_lists') THEN
    INSERT INTO "bot_file_removal_queue" ("id", "bot_id", "bucket", "file_id", "created_at", "asked_at", "waits_for_lists")
      SELECT "id", "bot_id", "bucket", "file_id", "created_at", "created_at", true FROM "bot_file_removals" WHERE "waits_for_lists"
      ON CONFLICT DO NOTHING;
    DELETE FROM "bot_file_removals" WHERE "waits_for_lists";
  END IF;
END $$;
