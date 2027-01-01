-- A copy marked as removed by Universe but not withdrawn: only an Orbit from before the removal could leave one, by putting it
-- back where 20261225120000_library_platform_removals was applied and 20261225150000_library_removal_record was not. The rule
-- the second one adds refuses every later write to such a row (a rename, the deletion of its adder's account), so it is
-- withdrawn again here. Where there is none, as on any database that gets all three at once, nothing is written.
--
-- Run inside a 5 s lock limit, set first and cleared last. When the lock cannot be had, nothing is left half done:
-- `prisma migrate resolve --rolled-back 20261225170000_library_removed_stays_withdrawn_repair`, then deploy again.
SET lock_timeout = '5s';

UPDATE "library_items"
SET "withdrawn_at" = "platform_removed_at",
    "withdrawn_by_id" = (SELECT "id" FROM "users" WHERE "users"."id" = "library_items"."platform_removed_by")
WHERE "platform_removed_at" IS NOT NULL AND "withdrawn_at" IS NULL;

RESET lock_timeout;
