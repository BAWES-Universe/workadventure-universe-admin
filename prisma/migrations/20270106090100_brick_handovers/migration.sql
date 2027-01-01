-- Handover notes a person saved before a Brick goes (universe-ux #145). No link to the Brick on purpose: the note outlives it.
CREATE TABLE "brick_handovers" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "character_texture_id" TEXT,
    "note" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_handovers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brick_handovers_owner_id_bot_id_key" ON "brick_handovers"("owner_id", "bot_id");

ALTER TABLE "brick_handovers" ADD CONSTRAINT "brick_handovers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A new Brick started from a note keeps a link to it, never its words
ALTER TABLE "bots" ADD COLUMN "start_handover_id" TEXT;

CREATE INDEX "bots_start_handover_id_idx" ON "bots"("start_handover_id");

ALTER TABLE "bots" ADD CONSTRAINT "bots_start_handover_id_fkey" FOREIGN KEY ("start_handover_id") REFERENCES "brick_handovers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
