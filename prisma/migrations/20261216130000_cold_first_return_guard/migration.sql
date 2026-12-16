-- Cold storage, the first-return rule at the database (CodeRabbit on #1104, architecture finding A).
--
-- Until a computer has come back from cold storage on its newest copy and been made ready, cold storage may remove only a deleted Brick's computer, and
-- one at a time (lib/computer-cold.ts, claim). That rule lived in the 0.5.8 packer alone: a 0.5.7 packer running beside it, or after a rollback, takes the
-- same claim step (the move of the computer's row to `packing`) and would pack and remove idle computers before any return is proved.
--
-- This guard sits on that step, so every packer meets it. It lets the move through when the proof exists (the row 'cold-first-proof' in app_settings, written
-- by the system, with the return it belongs to in `returnedAt`); before that only for a deleted Brick, and only while no other computer is packing, cold or
-- restoring. Otherwise it answers 0 rows (NULL): the caller's own "not claimed" answer, no error. The check of the count takes the same advisory lock the
-- 0.5.8 claim takes (hashtextextended('cold-first-proof', 0)), so two claims in two transactions are counted one after the other. The guard only TRIES that lock:
-- the 0.5.8 claim takes the lock first and then updates the row, and this runs after the update holds the row, so waiting for it could be a circle. Inside the 0.5.8 claim's own
-- transaction the lock is already held (the try succeeds); an older packer that finds it taken gets 0 rows and tries again on its next tick.
-- A proof counts when its `returnedAt` is a moment (the code writes an ISO time): a row with the key and no moment, or a word, proves nothing here or in the code.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "cold_first_return_proved"() RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  moment text;
BEGIN
  SELECT "value"->>'returnedAt' INTO moment FROM "app_settings" WHERE "key" = 'cold-first-proof';
  IF moment IS NULL THEN
    RETURN false;
  END IF;
  PERFORM moment::timestamptz;
  RETURN true;
EXCEPTION WHEN others THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION "brick_computers_first_return_guard"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF "cold_first_return_proved"() THEN
    RETURN NEW;
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('cold-first-proof', 0)) THEN
    RETURN NULL;
  END IF;
  IF "cold_first_return_proved"() THEN
    RETURN NEW;
  END IF;
  -- A deleted Brick whose Undo days still run (the same test as the 0.5.8 claim)
  IF NOT EXISTS (SELECT 1 FROM "bots" WHERE "id" = NEW."bot_id" AND "deleted_at" IS NOT NULL AND "gone_at" > now()) THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM "brick_computers" WHERE "bot_id" <> NEW."bot_id" AND "machine" IN ('packing', 'cold', 'restoring')) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "brick_computers_first_return_guard" ON "brick_computers";
CREATE TRIGGER "brick_computers_first_return_guard"
  BEFORE UPDATE OF "machine" ON "brick_computers"
  FOR EACH ROW
  WHEN (NEW."machine" = 'packing' AND OLD."machine" IS DISTINCT FROM 'packing')
  EXECUTE FUNCTION "brick_computers_first_return_guard"();

RESET lock_timeout;
