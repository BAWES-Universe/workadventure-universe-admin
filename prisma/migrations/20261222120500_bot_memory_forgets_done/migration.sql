-- Every whole Forget gets a number, and a bot server says the highest it has heard: one another bot server heard and
-- reported still reaches it, and a save made without hearing of it is not written. No clock is compared.
-- Numbers of one Brick show in order: the lock is taken before the number and held until the row is committed, so whoever
-- sees one number sees every earlier one. An Orbit from before this migration inserts as before and the database numbers.
CREATE SEQUENCE "bot_memory_forgets_number_seq" AS INTEGER;

ALTER TABLE "bot_memory_forgets" ADD COLUMN "number" INTEGER;
UPDATE "bot_memory_forgets" SET "number" = nextval('bot_memory_forgets_number_seq');

CREATE FUNCTION "bot_memory_forget_number"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('bot_forgets:' || NEW."bot_id"));
  NEW."number" := nextval('bot_memory_forgets_number_seq');
  RETURN NEW;
END;
$$;

CREATE TRIGGER "bot_memory_forgets_numbered" BEFORE INSERT ON "bot_memory_forgets"
  FOR EACH ROW EXECUTE FUNCTION "bot_memory_forget_number"();

-- Whole Forgets a bot server has reported, kept a while so a save made from what was held before the Forget is not written:
-- one that arrived before the report, or one from a second bot server that never heard of it.
-- A new empty table: nothing else is locked or changed.
CREATE TABLE "bot_memory_forgets_done" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "user_uuid" VARCHAR(255),
    "done_at" TIMESTAMP(3) NOT NULL,
    "number" INTEGER NOT NULL,

    CONSTRAINT "bot_memory_forgets_done_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bot_memory_forgets_done_bot_id_done_at_idx" ON "bot_memory_forgets_done"("bot_id", "done_at");
CREATE INDEX "bot_memory_forgets_done_bot_id_number_idx" ON "bot_memory_forgets_done"("bot_id", "number");

-- The note is written by the database, when a waiting Forget's row goes, so that one reported through an Orbit from before
-- this migration (still serving while the new one comes up) leaves it too. The id is the one a person is saved under, never
-- their email (lib/player-id.ts storedPlayerId). Making the trigger holds writes to the waiting Forgets for an instant.
CREATE FUNCTION "bot_memory_forget_note"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- A Brick's purge takes its notes too, so none is left behind for one that is gone
  IF EXISTS (SELECT 1 FROM "brick_purges" WHERE "bot_id" = OLD."bot_id") THEN
    RETURN OLD;
  END IF;
  -- Under the Forget's own id and number, which the bot server already knows it by
  INSERT INTO "bot_memory_forgets_done" ("id", "bot_id", "user_uuid", "done_at", "number")
  VALUES (
    OLD."id",
    OLD."bot_id",
    -- An id with a space Postgres may not count is no email to the routes (as in 20261222120000): it is noted as it is
    CASE WHEN OLD."user_uuid" ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND OLD."user_uuid" !~ U&'[\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
      THEN 'unverified-' || left(encode(sha256(convert_to(OLD."user_uuid", 'UTF8')), 'hex'), 32)
      ELSE OLD."user_uuid" END,
    clock_timestamp() AT TIME ZONE 'UTC',
    OLD."number"
  );
  RETURN OLD;
END;
$$;

CREATE TRIGGER "bot_memory_forgets_noted" AFTER DELETE ON "bot_memory_forgets"
  FOR EACH ROW EXECUTE FUNCTION "bot_memory_forget_note"();
