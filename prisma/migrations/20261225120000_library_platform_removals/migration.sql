-- The Universe team can remove a reported Library copy. The mark sits on the copy, apart from the universe's own removal,
-- so only Universe can clear it.
--
-- Run inside a 5 s lock limit, set first and cleared last. Three nullable columns with no default, so no row is rewritten.
-- An older Orbit ignores them. When the lock cannot be had, nothing is left half done:
-- `prisma migrate resolve --rolled-back 20261225120000_library_platform_removals`, then deploy again.
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "library_items" ADD COLUMN     "platform_removed_at" TIMESTAMP(3),
ADD COLUMN     "platform_removed_by" TEXT,
ADD COLUMN     "platform_removed_reason" VARCHAR(500);

RESET lock_timeout;
