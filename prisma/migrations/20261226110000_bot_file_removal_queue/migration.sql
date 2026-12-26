-- Removals that may have to wait live apart from "bot_file_removals": the release before hands out every row of that table
-- Another change creates this table too and may run first: each step here works either way
-- CreateTable
CREATE TABLE IF NOT EXISTS "bot_file_removal_queue" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "bucket" VARCHAR(255) NOT NULL,
    "file_id" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lists_hold_until" TIMESTAMP(3),

    CONSTRAINT "bot_file_removal_queue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_created_at_idx" ON "bot_file_removal_queue"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "bot_file_removal_queue_bucket_file_id_key" ON "bot_file_removal_queue"("bucket", "file_id");

-- AlterTable
ALTER TABLE "bot_file_removal_queue" ADD COLUMN IF NOT EXISTS "lists_hold_until" TIMESTAMP(3);
