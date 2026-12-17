-- A released Discover hold keeps its row (15 Dec 2026). Additive only: one nullable column and one index on `discover_holds`, a table of the
-- Discover migration (20261211100000_discover_listing_core) that no older Orbit knows about.
--
-- Until now releasing a hold deleted its rows, so what the hold had reached (a copy of a held page, a Brick with the same content as a held one)
-- could go back to an approval it had before the hold if the step that brings it in line failed or ran late. A released row now says when it was
-- released: an approval older than that is asked again, one given after it stands, and the sweep finds the ones that were missed.
--
-- The statements give up on a lock after 5 seconds instead of queueing behind another transaction; the file is one transaction, so a timeout
-- undoes everything: `prisma migrate resolve --rolled-back 20261215200000_discover_holds_released_at` and deploy again.
SET lock_timeout = '5s';

ALTER TABLE "discover_holds" ADD COLUMN "released_at" TIMESTAMP(3);

CREATE INDEX "discover_holds_released_at_idx" ON "discover_holds"("released_at");

RESET lock_timeout;
