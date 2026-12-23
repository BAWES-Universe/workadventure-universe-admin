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

-- Whether a world lets a room's Brick visit it (see schema.prisma, RoomVisitPermit): it stands there only after a yes.
CREATE TABLE "room_visit_permits" (
  "bot_id" TEXT NOT NULL,
  "world_id" TEXT NOT NULL,
  "state" VARCHAR(5) NOT NULL,
  "asked_by_id" TEXT,
  "asked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "answered_by_id" TEXT,
  "answered_at" TIMESTAMP(3),
  CONSTRAINT "room_visit_permits_pkey" PRIMARY KEY ("bot_id", "world_id"),
  CONSTRAINT "room_visit_permits_state" CHECK ("state" IN ('asked', 'yes', 'no', 'home', 'gone'))
);
CREATE INDEX "room_visit_permits_world_id_state_idx" ON "room_visit_permits"("world_id", "state");
ALTER TABLE "room_visit_permits" ADD CONSTRAINT "room_visit_permits_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "room_visit_permits" ADD CONSTRAINT "room_visit_permits_world_id_fkey" FOREIGN KEY ("world_id") REFERENCES "worlds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "room_visit_permits" ADD CONSTRAINT "room_visit_permits_asked_by_id_fkey" FOREIGN KEY ("asked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "room_visit_permits" ADD CONSTRAINT "room_visit_permits_answered_by_id_fkey" FOREIGN KEY ("answered_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- One row for each ask sent to hosts, for the day's Limit (lib/room-brick-visit.ts countAsk); older ones are removed as
-- the person asks again.
CREATE TABLE "room_visit_asks" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "asked_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "room_visit_asks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "room_visit_asks_user_id_asked_at_idx" ON "room_visit_asks"("user_id", "asked_at");
ALTER TABLE "room_visit_asks" ADD CONSTRAINT "room_visit_asks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A visiting record's owner is the visited universe's owner: when the universe changes hands, by any path, so does it.
CREATE FUNCTION "room_brick_visit_owner"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "bots" SET "owner_id" = NEW."owner_id" WHERE "visit_universe_id" = NEW."id";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "universes_visit_record_owner" AFTER UPDATE OF "owner_id" ON "universes"
  FOR EACH ROW WHEN (OLD."owner_id" IS DISTINCT FROM NEW."owner_id") EXECUTE FUNCTION "room_brick_visit_owner"();

-- A record goes with its home bot, room, world or universe by cascade, and may still be standing on a map as it does. In the
-- same transaction as that delete: take the lock a purge takes (lib/brick-purge-lock.ts, so a save that is under way finishes
-- first), leave the marker a purged Brick leaves (nothing a bot server holds for it is written back), and remove what was kept
-- under its id. A trigger, so no delete path can miss one, a record made during the delete included.
-- Files sent to it are listed for the bot server to take out of the uploader before their rows cascade away (a BEFORE
-- trigger), unless another Brick's row still holds the same file.
CREATE FUNCTION "room_brick_visit_files"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "bot_file_removals" ("id", "bot_id", "bucket", "file_id")
    SELECT gen_random_uuid()::text, f."bot_id", f."bucket", f."file_id" FROM "bot_files" f
     WHERE f."bot_id" = OLD."id" AND f."source" = 'person' AND f."bucket" IS NOT NULL AND f."file_id" IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM "bot_files" other WHERE other."bot_id" <> OLD."id" AND other."bucket" = f."bucket" AND other."file_id" = f."file_id")
  ON CONFLICT ("bucket", "file_id") DO NOTHING;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "bots_visit_record_files" BEFORE DELETE ON "bots"
  FOR EACH ROW WHEN (OLD."visit_of_bot_id" IS NOT NULL) EXECUTE FUNCTION "room_brick_visit_files"();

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
  DELETE FROM "spend_rules" WHERE "bot_id" = OLD."id";
  -- A voice note keeps its seconds and cost; the words held for the device go (as a purge does)
  UPDATE "voice_note_turns" SET "buffer" = NULL, "buffer_until" = NULL, "provider_refs" = NULL WHERE "bot_id" = OLD."id";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "bots_visit_record_gone" AFTER DELETE ON "bots"
  FOR EACH ROW WHEN (OLD."visit_of_bot_id" IS NOT NULL) EXECUTE FUNCTION "room_brick_visit_gone"();

RESET lock_timeout;
