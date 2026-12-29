-- The address (email or handle) an App reports for the person's signed-in account, shown only to that person on a Brick's cards.
-- Both nullable: connections made before this are read at their next use, and the old server ignores the columns.
SET lock_timeout = '5s';

ALTER TABLE "app_connections" ADD COLUMN "account_address" VARCHAR(320);
ALTER TABLE "app_connections" ADD COLUMN "account_checked_at" TIMESTAMP(3);
