-- Existing rows start open, with the original first-seen timestamp as the display fallback.
-- Follow the existing release lock window. No text from a message is copied here.
-- The index on remind_at is built without blocking writes, alone, in 20261217113000: the columns added here take
-- ACCESS EXCLUSIVE locks, which must not be held while existing rows are read.
SET lock_timeout = '5s';

ALTER TABLE "brick_items" ADD COLUMN "records_cleared_at" TIMESTAMP(3);
ALTER TABLE "brick_item_runs" ADD COLUMN "item_reminder" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "brick_check_records"
    ADD COLUMN "settlement" VARCHAR(8) NOT NULL DEFAULT 'open',
    ADD COLUMN "settled_at" TIMESTAMP(3),
    ADD COLUMN "remind_at" TIMESTAMP(3),
    ADD COLUMN "told_index" INTEGER,
    ADD COLUMN "last_action_id" TEXT,
    ADD COLUMN "undo_id" TEXT;

CREATE TABLE "brick_check_actions" (
    "id" TEXT NOT NULL,
    "record_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "actor_id" TEXT NOT NULL,
    "via" VARCHAR(5) NOT NULL,
    "action" VARCHAR(8) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "remind_at" TIMESTAMP(3),
    "previous_id" TEXT,
    "previous" VARCHAR(8) NOT NULL,
    "previous_at" TIMESTAMP(3),
    "previous_remind_at" TIMESTAMP(3),
    "undone_at" TIMESTAMP(3),
    "run_id" TEXT,
    CONSTRAINT "brick_check_actions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "brick_check_actions_record_id_fkey" FOREIGN KEY ("record_id") REFERENCES "brick_check_records"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "brick_check_actions_record_id_version_idx" ON "brick_check_actions"("record_id", "version");

RESET lock_timeout;
