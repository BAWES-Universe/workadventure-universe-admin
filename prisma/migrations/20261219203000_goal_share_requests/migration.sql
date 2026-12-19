BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE "goal_share_requests" (
    "id" TEXT PRIMARY KEY,
    "item_id" TEXT NOT NULL,
    "held_since" TIMESTAMP(3) NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answered_at" TIMESTAMP(3),
    "body" TEXT,
    "claimed_at" TIMESTAMP(3),
    "told_at" TIMESTAMP(3),
    "told_event_id" TEXT,
    CONSTRAINT "goal_share_requests_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "brick_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "goal_share_requests_item_id_held_since_key" ON "goal_share_requests" ("item_id", "held_since");
CREATE INDEX "goal_share_requests_answered_at_created_at_idx" ON "goal_share_requests" ("answered_at", "created_at");
CREATE INDEX "goal_share_requests_told_at_claimed_at_idx" ON "goal_share_requests" ("told_at", "claimed_at");
COMMIT;
