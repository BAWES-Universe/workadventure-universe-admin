-- Every signed-in account has a maker page, and a person's name, bio and links are written once, in their profile: the page reads them.
-- A bio saved on a page that is on moves into a profile that has none; where the profile has one, it stays. Words on a page that is off are not copied.
SET lock_timeout = '5s';
INSERT INTO "visit_cards" ("id", "user_id", "bio", "links", "updated_at")
  SELECT gen_random_uuid()::text, m."user_id", m."bio", '[]'::jsonb, CURRENT_TIMESTAMP FROM "discover_makers" m JOIN "users" u ON u."id" = m."user_id"
  WHERE m."enabled" AND btrim(m."bio") <> ''
  ON CONFLICT ("user_id") DO UPDATE SET "bio" = EXCLUDED."bio", "updated_at" = EXCLUDED."updated_at"
  WHERE "visit_cards"."bio" IS NULL OR btrim("visit_cards"."bio") = '';
-- A saved name that is the account's own is not a pen name: that page follows the account from now on
UPDATE "discover_makers" m SET "enabled" = false FROM "users" u
  WHERE u."id" = m."user_id" AND m."enabled" AND m."name" = btrim(left(btrim(u."name"), 100));
RESET lock_timeout;
