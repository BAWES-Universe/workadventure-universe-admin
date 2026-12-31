-- Every signed-in account has a maker page. `own_name` says whether the page's name was written for it or follows the account name. A row the
-- Orbit before this one writes while both run was written by its person, so the default is true. Rows that only copied the account name follow it.
SET lock_timeout = '5s';
ALTER TABLE "discover_makers" ADD COLUMN "own_name" BOOLEAN NOT NULL DEFAULT true;
UPDATE "discover_makers" m SET "own_name" = false FROM "users" u WHERE u."id" = m."user_id" AND btrim(u."name") = m."name";
RESET lock_timeout;
