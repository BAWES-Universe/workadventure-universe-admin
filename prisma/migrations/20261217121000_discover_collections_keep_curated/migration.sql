-- A curated shelf belongs to Universe, not to the account that made it: deleting that account must not remove it. Migration 252 made the
-- trigger on users delete every collection whose owner_id is the deleted account, curated ones included. This keeps the shelves (their
-- owner_id stays as the record of who made them, so an Orbit from before this migration reads every row exactly as it did) and still
-- removes the account's own collections. Replacing a function changes no table and takes no lock on one; running it again changes nothing.
CREATE OR REPLACE FUNCTION "remove_discover_galleries"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "discover_makers" WHERE "user_id" = OLD."id";
    DELETE FROM "discover_collections" WHERE "owner_id" = OLD."id" AND NOT "curated";
    RETURN OLD;
END;
$$;
