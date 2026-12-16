-- Cold storage, the first-return rule at the database (CodeRabbit on #1104, architecture finding A).
--
-- Until a computer has come back from cold storage on its newest copy and been made ready, cold storage may remove only a deleted Brick's computer, and
-- one at a time (lib/computer-cold.ts, claim). That rule lived in the 0.5.8 packer alone: a 0.5.7 packer running beside it, or after a rollback, takes the
-- same claim step (the move of the computer's row to `packing`) and would pack and remove idle computers before any return is proved.
--
-- This guard sits on that step, so every packer meets it. It lets the move through when the proof exists (the row 'cold-first-proof' in app_settings, written
-- by the system, with the return it belongs to in `returnedAt`); before that only for a deleted Brick, and only while no other computer is packing, cold or
-- restoring. Otherwise it answers 0 rows (NULL): the caller's own "not claimed" answer, no error. The check of the count takes the same advisory lock the
-- 0.5.8 claim takes (hashtextextended('cold-first-proof', 0)), so two claims in two transactions are counted one after the other.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "brick_computers_first_return_guard"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "app_settings" WHERE "key" = 'cold-first-proof' AND "value" ? 'returnedAt') THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cold-first-proof', 0));
  IF EXISTS (SELECT 1 FROM "app_settings" WHERE "key" = 'cold-first-proof' AND "value" ? 'returnedAt') THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "bots" WHERE "id" = NEW."bot_id" AND "deleted_at" IS NOT NULL) THEN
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
