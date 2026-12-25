-- What the removal of a Library copy by Universe needs beside the mark on the copy (20261225120000_library_platform_removals,
-- which some databases had already run when this was added):
--  * a record of each removal and who put it back, with the fingerprints of the removed pages so they are not added again;
--  * a rule the database keeps itself, that a copy Universe removed stays withdrawn, so an Orbit from before this cannot
--    put one back. NOT VALID checks every write from now on without reading the rows already there.
--
-- Run inside a 5 s lock limit, set first and cleared last: the constraint takes an ACCESS EXCLUSIVE lock on `library_items`
-- for the moment it is added. When the lock cannot be had, nothing is left half done:
-- `prisma migrate resolve --rolled-back 20261225150000_library_removal_record`, then deploy again.
SET lock_timeout = '5s';

-- CreateTable
-- No link to the copy, the universe or the people, so the record outlasts them
CREATE TABLE "library_platform_removals" (
    "number" SERIAL NOT NULL,
    "item_id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "content_hashes" TEXT[],
    "removed_at" TIMESTAMP(3) NOT NULL,
    "removed_by" TEXT NOT NULL,
    "put_back_at" TIMESTAMP(3),
    "put_back_by" TEXT,

    CONSTRAINT "library_platform_removals_pkey" PRIMARY KEY ("number")
);

-- CreateIndex
CREATE INDEX "library_platform_removals_universe_id_put_back_at_idx" ON "library_platform_removals"("universe_id", "put_back_at");

-- CreateIndex
CREATE INDEX "library_platform_removals_item_id_idx" ON "library_platform_removals"("item_id");

-- AddConstraint
ALTER TABLE "library_items" ADD CONSTRAINT "library_items_removed_stays_withdrawn" CHECK ("platform_removed_at" IS NULL OR "withdrawn_at" IS NOT NULL) NOT VALID;

RESET lock_timeout;
