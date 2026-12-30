-- 0.5.11 let an owner switch their name off page by page (artifacts.name_on_link = false). One setting per person replaces
-- that, "Show my name on pages I share", so whoever switched a page off starts with the setting off: their name is never
-- shown against that choice, and they can turn it on on the Sharing page. 0.5.11 also stored false when a page shared
-- without a name was closed; the two cannot be told apart, so those owners start with it off too.
INSERT INTO "user_preferences" ("id", "user_id", "key", "value", "created_at", "updated_at")
SELECT gen_random_uuid()::text, "off"."owner_id", 'sharing.nameOnPages', 'false'::jsonb, now(), now()
FROM (SELECT DISTINCT "owner_id" FROM "artifacts" WHERE "name_on_link" = false AND "owner_id" IS NOT NULL) AS "off"
ON CONFLICT ("user_id", "key") DO NOTHING;
