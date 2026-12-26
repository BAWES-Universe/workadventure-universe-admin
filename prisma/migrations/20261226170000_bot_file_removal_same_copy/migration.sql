-- A single file's delete also waits while any row opens the same stored copy, as it did before the queue
-- AlterTable
ALTER TABLE "bot_file_removal_queue" ADD COLUMN "same_copy_holds" BOOLEAN NOT NULL DEFAULT false;
