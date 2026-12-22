-- A room's Brick visits another place: the visiting record is a bot row of its own (see schema.prisma, Bot.visitOfBotId).
ALTER TABLE "bots" ADD COLUMN "visit_of_bot_id" TEXT, ADD COLUMN "visit_universe_id" TEXT;

CREATE UNIQUE INDEX "bots_visit_of_bot_id_visit_universe_id_key" ON "bots"("visit_of_bot_id", "visit_universe_id");
CREATE INDEX "bots_visit_universe_id_idx" ON "bots"("visit_universe_id");

ALTER TABLE "bots" ADD CONSTRAINT "bots_visit_of_bot_id_fkey" FOREIGN KEY ("visit_of_bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bots" ADD CONSTRAINT "bots_visit_universe_id_fkey" FOREIGN KEY ("visit_universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Both or neither, and a visiting record never lives in a room.
ALTER TABLE "bots" ADD CONSTRAINT "bots_visit_record" CHECK (
  ("visit_of_bot_id" IS NULL AND "visit_universe_id" IS NULL)
  OR ("visit_of_bot_id" IS NOT NULL AND "visit_universe_id" IS NOT NULL AND "room_id" IS NULL AND "owner_id" IS NOT NULL)
);
