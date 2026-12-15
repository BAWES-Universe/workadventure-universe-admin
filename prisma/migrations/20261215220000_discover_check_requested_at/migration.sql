-- When a Discover check was ASKED FOR, apart from when it is due (15 Dec 2026). Additive only: one nullable column on `discover_listings`, a table
-- of the Discover migration (20261211100000_discover_listing_core) that no older Orbit knows about.
--
-- A version that keeps coming back waits before the check engine may be asked (check_queued_at = asked + a growing delay). Whether a check
-- that was open when a hold was released is out of date depends on when it was asked, not on when it is due: the new column carries that time.
-- Rows made before it have none, and read as their due time (what they were judged by until now).
--
-- The statement gives up on a lock after 5 seconds instead of queueing behind another transaction; the file is one transaction, so a timeout
-- undoes everything: `prisma migrate resolve --rolled-back 20261215220000_discover_check_requested_at` and deploy again.
SET lock_timeout = '5s';

ALTER TABLE "discover_listings" ADD COLUMN "check_requested_at" TIMESTAMP(3);

RESET lock_timeout;
