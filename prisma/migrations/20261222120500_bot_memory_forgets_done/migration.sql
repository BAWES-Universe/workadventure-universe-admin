-- Whole Forgets a bot server has reported, kept a while so a save made from what was held before the Forget is not written:
-- one that arrived before the report, or one from a second bot server that never heard of it.
-- A new empty table: nothing else is locked or changed.
CREATE TABLE "bot_memory_forgets_done" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "user_uuid" VARCHAR(255),
    "done_at" TIMESTAMP(3) NOT NULL,
    "asked_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bot_memory_forgets_done_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bot_memory_forgets_done_bot_id_done_at_idx" ON "bot_memory_forgets_done"("bot_id", "done_at");

-- The note is written by the database, when a waiting Forget's row goes, so that one reported through an Orbit from before
-- this migration (still serving while the new one comes up) leaves it too. The id is the one a person is saved under, never
-- their email (lib/player-id.ts storedPlayerId). Making the trigger holds writes to the waiting Forgets for an instant.
CREATE FUNCTION "bot_memory_forget_note"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- A Brick's purge takes its notes too, so none is left behind for one that is gone
  IF EXISTS (SELECT 1 FROM "brick_purges" WHERE "bot_id" = OLD."bot_id") THEN
    RETURN OLD;
  END IF;
  INSERT INTO "bot_memory_forgets_done" ("id", "bot_id", "user_uuid", "done_at", "asked_at")
  VALUES (
    gen_random_uuid()::text,
    OLD."bot_id",
    CASE WHEN OLD."user_uuid" ~ '^[^@[:space:]]+@[^@[:space:]]+$'
      THEN 'unverified-' || left(encode(sha256(convert_to(OLD."user_uuid", 'UTF8')), 'hex'), 32)
      ELSE OLD."user_uuid" END,
    clock_timestamp() AT TIME ZONE 'UTC',
    OLD."created_at"
  );
  RETURN OLD;
END;
$$;

CREATE TRIGGER "bot_memory_forgets_noted" AFTER DELETE ON "bot_memory_forgets"
  FOR EACH ROW EXECUTE FUNCTION "bot_memory_forget_note"();
