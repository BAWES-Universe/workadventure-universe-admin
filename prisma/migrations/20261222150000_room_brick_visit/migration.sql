SET lock_timeout = '5s';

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

-- A record goes with its home bot, room, world or universe by cascade, and may still be standing on a map as it does. In the
-- same transaction as that delete: take the lock a purge takes (lib/brick-purge-lock.ts, so a save that is under way finishes
-- first), leave the marker a purged Brick leaves (nothing a bot server holds for it is written back), and remove what was kept
-- under its id. A trigger, so no delete path can miss one, a record made during the delete included.
CREATE FUNCTION "room_brick_visit_gone"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('brick_purge:' || OLD."id"));
  INSERT INTO "brick_purges" ("bot_id", "done_at") VALUES (OLD."id", CURRENT_TIMESTAMP) ON CONFLICT ("bot_id") DO NOTHING;
  DELETE FROM "bots_conversations_recent" WHERE "bot_id" = OLD."id";
  DELETE FROM "bots_memory" WHERE "bot_id" = OLD."id";
  DELETE FROM "bot_memory_forgets" WHERE "bot_id" = OLD."id";
  DELETE FROM "bot_memory_item_forgets" WHERE "bot_id" = OLD."id";
  DELETE FROM "bots_metrics" WHERE "bot_id" = OLD."id";
  DELETE FROM "bots_test_results" WHERE "bot_id" = OLD."id";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "bots_visit_record_gone" AFTER DELETE ON "bots"
  FOR EACH ROW WHEN (OLD."visit_of_bot_id" IS NOT NULL) EXECUTE FUNCTION "room_brick_visit_gone"();

RESET lock_timeout;
