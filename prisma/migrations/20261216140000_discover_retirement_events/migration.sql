-- The log of what Discover did keeps the end of a listing and of an item whichever Orbit deleted the page (CodeRabbit architecture finding on #1104, review 6377349956).
-- 0.5.8 retires an item before it deletes it (retireDiscoverOf: every listing that was not off goes off, "unavailable", and the setting's own end is written to
-- discover_events). An older Orbit running beside it (a rolling deploy, a rollback) deletes the page without knowing Discover, and the database cascades the item and its
-- listings away: nothing was logged, and rolling forward cannot rebuild it from rows that are gone. These two statement-level triggers write what the 0.5.8 step would have
-- written for what a delete takes: an "off, unavailable" line for each listing that was not off, and the "setting deleted" line for an item that has none yet.
-- Nothing is written twice: retireDiscoverOf now sets a listing off BEFORE the delete (so the listing trigger finds nothing to say) and writes the item's line first (so the item trigger finds it).
-- No row changes. Additive only. The file is one transaction; a lock timeout undoes it: `prisma migrate resolve --rolled-back 20261216140000_discover_retirement_events` and deploy again.
-- The items trigger is created BEFORE the listings one: a 0.5.8 step that writes an item and then a listing during the few milliseconds this runs finds the triggers in the order it takes its own locks.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "discover_items_log_retirement"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "discover_events" ("id", "item_id", "listing_id", "kind", "actor_id", "data", "created_at")
  SELECT gen_random_uuid()::text, o."id", NULL, 'setting', NULL, jsonb_build_object('deleted', true, 'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), now()
  FROM old_items o
  WHERE NOT EXISTS (SELECT 1 FROM "discover_events" e WHERE e."item_id" = o."id" AND e."kind" = 'setting' AND e."data" ->> 'deleted' = 'true');
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "discover_items_log_retirement" ON "discover_items";
CREATE TRIGGER "discover_items_log_retirement"
  AFTER DELETE ON "discover_items"
  REFERENCING OLD TABLE AS old_items
  FOR EACH STATEMENT
  EXECUTE FUNCTION "discover_items_log_retirement"();

CREATE OR REPLACE FUNCTION "discover_listings_log_retirement"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "discover_events" ("id", "item_id", "listing_id", "kind", "actor_id", "data", "created_at")
  SELECT gen_random_uuid()::text, o."item_id", o."id", 'listing', NULL,
         jsonb_build_object('version', o."version_number", 'epoch', o."epoch", 'from', o."state", 'to', 'off', 'reason', 'unavailable'),
         now()
  FROM old_listings o
  WHERE o."state" <> 'off';
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "discover_listings_log_retirement" ON "discover_listings";
CREATE TRIGGER "discover_listings_log_retirement"
  AFTER DELETE ON "discover_listings"
  REFERENCING OLD TABLE AS old_listings
  FOR EACH STATEMENT
  EXECUTE FUNCTION "discover_listings_log_retirement"();

RESET lock_timeout;
