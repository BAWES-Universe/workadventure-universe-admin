-- How an everyday Block or its lifting is ordered against the others. New columns, and one new table for the lifts: kept
-- out of "player_blocks", which an older Orbit reads as Blocks row by row.
ALTER TABLE "player_blocks" ADD COLUMN "device" TEXT, ADD COLUMN "counts" JSONB NOT NULL DEFAULT '{}', ADD COLUMN "written_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "player_block_lifts" (
    "blocker_id" TEXT NOT NULL,
    "blocked_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "device" TEXT,
    "counts" JSONB NOT NULL DEFAULT '{}',
    "written_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "player_block_lifts_pkey" PRIMARY KEY ("blocker_id","blocked_id")
);
CREATE INDEX "player_block_lifts_blocked_id_idx" ON "player_block_lifts"("blocked_id");
ALTER TABLE "player_block_lifts" ADD CONSTRAINT "player_block_lifts_blocker_id_fkey" FOREIGN KEY ("blocker_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "player_block_lifts" ADD CONSTRAINT "player_block_lifts_blocked_id_fkey" FOREIGN KEY ("blocked_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
