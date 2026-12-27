-- The Brick that made a Brick when its owner asked for it in their chat with it (the new Brick's hello and "Made by" line). Null for every other Brick.
ALTER TABLE "bots" ADD COLUMN "made_by_brick_id" TEXT;

CREATE INDEX "bots_made_by_brick_id_idx" ON "bots"("made_by_brick_id");

ALTER TABLE "bots" ADD CONSTRAINT "bots_made_by_brick_id_fkey" FOREIGN KEY ("made_by_brick_id") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE;
