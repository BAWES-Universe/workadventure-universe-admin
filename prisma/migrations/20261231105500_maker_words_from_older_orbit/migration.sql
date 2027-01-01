-- An Orbit from before one profile can still save a maker page while this one starts, or after a rollback. It is in place before the copy
-- in the next migration, so that no save falls between the two.
SET lock_timeout = '5s';

-- A write of discover_makers.bio is the person's latest word, and the page now reads the profile. The older Orbit writes only that column;
-- this one writes the profile first, so what the trigger does then changes nothing. A page
-- that was never named, or shows the account's own name, reads as off there whether or not its owner meant it: its words still fill a
-- profile that says nothing, and a new name typed on it stands as a pen name. Other words of a page that is off stay off the profile.
CREATE FUNCTION "carry_older_maker_words"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was text := '';
  named text := '';
  was_on boolean := false;
  own text;
  followed boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    was := btrim(OLD."bio");
    named := OLD."name";
    was_on := OLD."enabled";
  END IF;
  SELECT COALESCE(btrim(left(btrim("name"), 100)), '') INTO own FROM "users" WHERE "id" = NEW."user_id";
  IF TG_OP = 'UPDATE' THEN followed := named = '' OR named = own; END IF;
  IF followed AND NOT NEW."enabled" AND NEW."name" <> '' AND NEW."name" <> own THEN
    UPDATE "discover_makers" SET "enabled" = true WHERE "user_id" = NEW."user_id";
  END IF;
  IF btrim(NEW."bio") = '' THEN
    -- Cleared on the page: the profile is cleared only where its line is the page's own
    IF was <> '' THEN
      UPDATE "visit_cards" SET "bio" = NULL, "updated_at" = CURRENT_TIMESTAMP WHERE "user_id" = NEW."user_id" AND btrim("bio") = was;
    END IF;
  ELSIF btrim(NEW."bio") <> was AND (NEW."enabled" OR (was <> '' AND EXISTS (SELECT 1 FROM "visit_cards" WHERE "user_id" = NEW."user_id" AND btrim("bio") = was))) THEN
    INSERT INTO "visit_cards" ("id", "user_id", "bio", "links", "updated_at")
      VALUES (gen_random_uuid()::text, NEW."user_id", NEW."bio", '[]'::jsonb, CURRENT_TIMESTAMP)
      ON CONFLICT ("user_id") DO UPDATE SET "bio" = EXCLUDED."bio", "updated_at" = EXCLUDED."updated_at";
  -- A page turned on with the line it already held, or one that reads as off only because it shows the account's name
  ELSIF (NEW."enabled" AND NOT was_on) OR (btrim(NEW."bio") <> was AND (followed OR NEW."name" = own)) THEN
    INSERT INTO "visit_cards" ("id", "user_id", "bio", "links", "updated_at")
      VALUES (gen_random_uuid()::text, NEW."user_id", NEW."bio", '[]'::jsonb, CURRENT_TIMESTAMP)
      ON CONFLICT ("user_id") DO UPDATE SET "bio" = EXCLUDED."bio", "updated_at" = EXCLUDED."updated_at"
      WHERE "visit_cards"."bio" IS NULL OR btrim("visit_cards"."bio") = '';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "discover_makers_older_words" AFTER INSERT OR UPDATE OF "bio" ON "discover_makers"
  FOR EACH ROW EXECUTE FUNCTION "carry_older_maker_words"();

-- A page name that is the account's own is not a pen name, so it follows a rename, by either Orbit. The page stays on; only a name that may
-- not be shown turns it off.
CREATE FUNCTION "maker_page_follows_rename"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  next text := COALESCE(btrim(left(btrim(NEW."name"), 100)), '');
BEGIN
  UPDATE "discover_makers"
    SET "name" = CASE WHEN next <> '' AND next !~ '\S@\S+\.\S' THEN next ELSE "name" END,
        "enabled" = next <> '' AND next !~ '\S@\S+\.\S'
    WHERE "user_id" = NEW."id" AND "enabled" AND "name" = btrim(left(btrim(OLD."name"), 100));
  RETURN NULL;
END $$;
CREATE TRIGGER "users_rename_moves_maker_page" AFTER UPDATE OF "name" ON "users"
  FOR EACH ROW WHEN (OLD."name" IS DISTINCT FROM NEW."name") EXECUTE FUNCTION "maker_page_follows_rename"();

RESET lock_timeout;
