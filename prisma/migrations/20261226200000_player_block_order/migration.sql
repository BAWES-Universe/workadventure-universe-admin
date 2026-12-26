-- How an everyday Block or its lifting is ordered against the others. New columns only.
ALTER TABLE "player_blocks" ADD COLUMN "device" TEXT, ADD COLUMN "counts" JSONB NOT NULL DEFAULT '{}', ADD COLUMN "written_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
