-- An ordered clock for what a hold's release makes out of date (16 Dec 2026). Tables and columns of the Discover migrations only
-- (20261211100000_discover_listing_core and the two after it), none of which an older Orbit knows about; nothing here is applied to a table in use.
--
-- Until now a release was told apart from an approval, or from a question being asked, by the TIME each was stamped with: two events in the same
-- millisecond could not be ordered, and a time taken before waiting for a lock is not the time a thing really happened. The release clock is one
-- counter that a release moves forward (under a lock it keeps until it commits) and that every approval and every question reads BEFORE it reads
-- anything else. A hold's release is "newer" than an approval exactly when the release's number is higher than the number the approval was given at.
--
--  * discover_clock: one row, the number of the last release (the first number is 1).
--  * discover_holds.released_gen: the number a hold was released at (with released_at, which stays for people to read).
--  * discover_listings.asked_gen: the number the listing's check was asked at, or its approval given at.
--  * discover_listings.check_requested_at (the request time of the previous migration) is not needed any more and goes.
--
-- A rolling deploy: dropping check_requested_at breaks any instance that still runs the code of the previous migration (develop at 236: Prisma
-- names every column of discover_listings in its queries) until that instance is replaced. On such a dev or staging environment deploy the code
-- together with this migration. Production goes from 232 to 237 in one step and never runs the earlier code.
--
-- The rows that exist now: a hold that was released is given number 1, and an approval or a question that is open is given 0, so one that a
-- released hold reaches is asked again once (never the other way round: nothing stays listed on an old approval).
--
-- The statements give up on a lock after 5 seconds instead of queueing behind another transaction; the file is one transaction, so a timeout
-- undoes everything: `prisma migrate resolve --rolled-back 20261216100000_discover_release_clock` and deploy again.
SET lock_timeout = '5s';

CREATE TABLE "discover_clock" (
    "id" TEXT NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "discover_clock_pkey" PRIMARY KEY ("id")
);

INSERT INTO "discover_clock" ("id", "value") VALUES ('release', 1);

ALTER TABLE "discover_holds" ADD COLUMN "released_gen" INTEGER;

ALTER TABLE "discover_listings" ADD COLUMN "asked_gen" INTEGER;

ALTER TABLE "discover_listings" DROP COLUMN "check_requested_at";

-- backfill:start
UPDATE "discover_holds" SET "released_gen" = 1 WHERE "released_at" IS NOT NULL;
UPDATE "discover_listings" SET "asked_gen" = 0 WHERE "state" IN ('checking', 'on_discover');
-- backfill:end

RESET lock_timeout;
