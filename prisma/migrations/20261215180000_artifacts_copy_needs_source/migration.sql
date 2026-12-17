-- A copy of a page that is gone (15 Dec 2026). Additive only: one insert trigger on `artifacts` that fills nothing and changes no row.
--
-- Rolling deploy: an older Orbit that is still running copies pages without a list of ancestors and does not lock the page it copies from. It may
-- have read the page just before another writer deleted it, and then insert the copy AFTER the delete trigger of the Discover migration
-- (20261211100000_discover_listing_core) has looked for copies: that copy would have an empty list and point at a page that is gone, so a hold on an
-- earlier page could never reach it. A copy that arrives with no list therefore locks the page it was copied from (shared, so a delete of that page
-- waits until the copy is saved and then finds it) and is refused when that page is gone. A copy made by this release always arrives with its list
-- (and has locked the page itself), so it is never touched. This is a migration of its own, not an edit of the Discover one, because that one has
-- been deployed to the development database already.
--
-- Creating the trigger takes a lock on `artifacts`: it gives up after 5 seconds instead of queueing behind a long transaction of an older Orbit
-- that is still serving (and everything after it behind us). The file is one transaction, so a timeout undoes everything and nothing is left half
-- done: `prisma migrate resolve --rolled-back 20261215180000_artifacts_copy_needs_source` and deploy again (docs/PRISMA-DEPLOYMENT.md).
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION "artifacts_copy_needs_source"() RETURNS trigger AS $$
BEGIN
  IF NEW."copied_from_id" IS NOT NULL AND cardinality(NEW."copy_ancestors") = 0 THEN
    PERFORM 1 FROM "artifacts" WHERE "id" = NEW."copied_from_id" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The page % was copied from is gone', NEW."copied_from_id" USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "artifacts_copy_needs_source_trigger" ON "artifacts";
CREATE TRIGGER "artifacts_copy_needs_source_trigger"
BEFORE INSERT ON "artifacts"
FOR EACH ROW EXECUTE FUNCTION "artifacts_copy_needs_source"();

RESET lock_timeout;
