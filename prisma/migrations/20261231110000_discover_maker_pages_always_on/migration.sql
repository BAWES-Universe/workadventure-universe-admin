-- Every signed-in account has a maker page. `copied_name` holds the account name a page's `name` was copied from: while the two are equal the page
-- follows the account name. A save by the Orbit before this one, while both run, changes `name` alone, so the new name counts as written.
SET lock_timeout = '5s';
ALTER TABLE "discover_makers" ADD COLUMN "copied_name" VARCHAR(100);
UPDATE "discover_makers" m SET "copied_name" = m."name" FROM "users" u WHERE u."id" = m."user_id" AND btrim(u."name") = m."name";
RESET lock_timeout;
