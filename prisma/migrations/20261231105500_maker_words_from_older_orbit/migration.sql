-- An Orbit from before one profile can still save a maker page while this one starts, or after a rollback. It is in place before the copy
-- in the next migration, so that no save falls between the two.
SET lock_timeout = '5s';

-- Only the older Orbit writes discover_makers.bio. A changed line there is the person's latest word, so it goes into their profile, where
-- the page reads it. Words of a page that is off stay off the profile, unless the profile already says what the page said.
CREATE FUNCTION "carry_older_maker_bio"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was text := '';
BEGIN
  IF TG_OP = 'UPDATE' THEN was := btrim(OLD."bio"); END IF;
  IF btrim(NEW."bio") = was THEN RETURN NULL; END IF;
  IF btrim(NEW."bio") = '' THEN
    -- Cleared on the page: the profile is cleared only where its line is the page's own
    UPDATE "visit_cards" SET "bio" = NULL, "updated_at" = CURRENT_TIMESTAMP WHERE "user_id" = NEW."user_id" AND btrim("bio") = was;
  ELSIF NEW."enabled" OR (was <> '' AND EXISTS (SELECT 1 FROM "visit_cards" WHERE "user_id" = NEW."user_id" AND btrim("bio") = was)) THEN
    INSERT INTO "visit_cards" ("id", "user_id", "bio", "links", "updated_at")
      VALUES (gen_random_uuid()::text, NEW."user_id", NEW."bio", '[]'::jsonb, CURRENT_TIMESTAMP)
      ON CONFLICT ("user_id") DO UPDATE SET "bio" = EXCLUDED."bio", "updated_at" = EXCLUDED."updated_at";
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "discover_makers_older_bio" AFTER INSERT OR UPDATE OF "bio" ON "discover_makers"
  FOR EACH ROW EXECUTE FUNCTION "carry_older_maker_bio"();

-- A page name that is the account's own is not a pen name, so a rename, by either Orbit, takes the page with it.
CREATE FUNCTION "maker_page_follows_rename"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "discover_makers" SET "enabled" = false WHERE "user_id" = NEW."id" AND "enabled" AND "name" = btrim(left(btrim(OLD."name"), 100));
  RETURN NULL;
END $$;
CREATE TRIGGER "users_rename_moves_maker_page" AFTER UPDATE OF "name" ON "users"
  FOR EACH ROW WHEN (OLD."name" IS DISTINCT FROM NEW."name") EXECUTE FUNCTION "maker_page_follows_rename"();

RESET lock_timeout;
