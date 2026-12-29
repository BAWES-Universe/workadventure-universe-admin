-- The removal handout looks at one batch at a time, the one that has waited longest for its turn, and asks only what names
-- those files (lib/brick-files.ts). "turn_at": when it was last looked at, or listed. The indexes on "bot_files" and
-- "nearby_shared_items" follow, each on its own; the queue is new in this release, so nothing writes to it yet.
SET lock_timeout = '5s';
ALTER TABLE "bot_file_removal_queue" ADD COLUMN IF NOT EXISTS "turn_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX IF NOT EXISTS "bot_file_removal_queue_removed_at_turn_at_idx" ON "bot_file_removal_queue"("removed_at", "turn_at");
RESET lock_timeout;
