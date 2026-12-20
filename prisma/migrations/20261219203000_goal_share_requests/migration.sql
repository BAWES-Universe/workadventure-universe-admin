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
    "retired_at" TIMESTAMP(3),
    "claimed_matrix_id" TEXT,
    "claim_expires_at" TIMESTAMP(3),
    CONSTRAINT "goal_share_requests_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "brick_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "goal_share_requests_item_id_held_since_key" ON "goal_share_requests" ("item_id", "held_since");
CREATE INDEX "goal_share_requests_answered_at_created_at_idx" ON "goal_share_requests" ("answered_at", "created_at");
CREATE INDEX "goal_share_requests_told_at_claimed_at_idx" ON "goal_share_requests" ("told_at", "claimed_at");
-- A nullable column with no default: a metadata-only change in Postgres 16 (no rewrite, no row touched). An older Orbit never names it.
-- Links saved before it get no value: Orbit cannot tell whether they belong to the person, so they count as unchecked until the game next vouches for them.
-- `matrix_chat_verified_id` is the Matrix id that check vouched for: a stamp counts only while it equals `matrix_chat_id`.
ALTER TABLE "users" ADD COLUMN "matrix_chat_verified_at" TIMESTAMP(3), ADD COLUMN "matrix_chat_verified_id" TEXT;
COMMIT;
