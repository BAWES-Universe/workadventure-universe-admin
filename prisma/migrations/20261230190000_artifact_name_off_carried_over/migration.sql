-- 0.5.11 let an owner switch their name off page by page (artifacts.name_on_link = false). One setting per person replaces
-- that, "Show my name on pages I share", so whoever switched a page off starts with the setting off: their name is never
-- shown against that choice, and they can turn it on on the Sharing page. 0.5.11 also stored false when a page shared
-- without a name was closed; the two cannot be told apart, so those owners start with it off too.
--
-- The trigger does the same for a page switched off later by an Orbit still on 0.5.11: one serving while this release is
-- deployed, or after a rollback. Nothing newer writes the column, so drop the trigger with it.
SET lock_timeout = '5s';

CREATE FUNCTION "artifacts_name_off_to_setting"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "user_preferences" ("id", "user_id", "key", "value", "created_at", "updated_at")
  VALUES (gen_random_uuid()::text, NEW."owner_id", 'sharing.nameOnPages', 'false'::jsonb, now(), now())
  ON CONFLICT ("user_id", "key") DO UPDATE SET "value" = 'false'::jsonb, "updated_at" = now();
  RETURN NULL;
END $$;

CREATE TRIGGER "artifacts_name_off_to_setting"
AFTER UPDATE OF "name_on_link" ON "artifacts"
FOR EACH ROW
WHEN (NEW."name_on_link" = false AND OLD."name_on_link" IS DISTINCT FROM false AND NEW."owner_id" IS NOT NULL)
EXECUTE FUNCTION "artifacts_name_off_to_setting"();

INSERT INTO "user_preferences" ("id", "user_id", "key", "value", "created_at", "updated_at")
SELECT gen_random_uuid()::text, "off"."owner_id", 'sharing.nameOnPages', 'false'::jsonb, now(), now()
FROM (SELECT DISTINCT "owner_id" FROM "artifacts" WHERE "name_on_link" = false AND "owner_id" IS NOT NULL) AS "off"
ON CONFLICT ("user_id", "key") DO NOTHING;

RESET lock_timeout;
