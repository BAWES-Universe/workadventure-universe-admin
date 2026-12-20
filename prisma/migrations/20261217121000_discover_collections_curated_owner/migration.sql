SET lock_timeout = '5s';

-- A curated shelf belongs to Universe, not to the account that made it: deleting or banning that account must not remove or hide it.
-- "owner_id" is now empty for a curated shelf; "created_by" only says who made it (attribution, no link to the account).
-- Written so that running it again changes nothing.
ALTER TABLE "discover_collections" ADD COLUMN IF NOT EXISTS "created_by" TEXT;
ALTER TABLE "discover_collections" ALTER COLUMN "owner_id" DROP NOT NULL;

-- Shelves made before this migration kept their maker as owner: hand them to Universe, remembering who made them.
UPDATE "discover_collections" SET "created_by" = COALESCE("created_by", "owner_id"), "owner_id" = NULL WHERE "curated" AND "owner_id" IS NOT NULL;

ALTER TABLE "discover_collections" DROP CONSTRAINT IF EXISTS "curated_has_no_owner";
ALTER TABLE "discover_collections" ADD CONSTRAINT "curated_has_no_owner" CHECK ("curated" = ("owner_id" IS NULL));

RESET lock_timeout;
