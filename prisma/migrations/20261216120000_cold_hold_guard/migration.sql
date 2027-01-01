-- A held cold copy cannot be taken for deletion by any Orbit, old or new (CodeRabbit architecture finding 6 on #1104).
-- Orbit 0.5.7 and older do not know about holds: their clean-up takes a copy with ONE statement,
-- `UPDATE computer_archives SET state = 'superseded' ... WHERE id = $1 AND state = $2`, and deletes the bucket object and the row only after it
-- answers 1 row. For a held copy this trigger makes that statement change nothing (0 rows, no error). Every other copy is taken as before.
-- The hold is read under lockColdHold's per-Brick lock, taken with TRY (0.5.8's clean-up already holds it; a hold being written right now makes the
-- try fail and the copy waits for the next clean-up): the trigger never waits. Deleting rows (a purge) is not touched.
-- Additive only. The file is one transaction; a lock timeout undoes it: `prisma migrate resolve --rolled-back 20261216120000_cold_hold_guard` and
-- deploy again. If a later version renames the hold key (coldHoldKey) or moves it, this trigger must move with it.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "computer_archives_keep_held"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  held jsonb;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('cold-hold:' || OLD."bot_id", 0)) THEN
    RETURN NULL; -- a hold for this Brick is being written right now: leave the copy for the next clean-up
  END IF;
  SELECT "value" -> 'ids' INTO held FROM "app_settings" WHERE "key" = 'cold-hold:' || OLD."bot_id";
  IF held IS NOT NULL AND jsonb_typeof(held) = 'array' AND held ? OLD."id" THEN
    RETURN NULL; -- held: the row stays as it is and the statement answers 0 rows
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "computer_archives_keep_held" ON "computer_archives";
CREATE TRIGGER "computer_archives_keep_held"
  BEFORE UPDATE OF "state" ON "computer_archives"
  FOR EACH ROW
  WHEN (NEW."state" = 'superseded' AND OLD."state" IS DISTINCT FROM 'superseded')
  EXECUTE FUNCTION "computer_archives_keep_held"();

RESET lock_timeout;
