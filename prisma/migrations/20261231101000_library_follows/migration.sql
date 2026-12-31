-- A Library item may follow what its maker publishes (lib/library-follow.ts). Null for every item that exists today: none of them
-- changes by itself until its maker says so. A server from before this migration leaves the column alone and writes none.
-- maker_removed_at marks an item its own maker took out (the time of that withdrawal), so that only they put it back, also once
-- their account is gone.
SET lock_timeout = '5s';

ALTER TABLE "library_items" ADD COLUMN "follows_since" TIMESTAMP(3), ADD COLUMN "maker_removed_at" TIMESTAMP(3);

RESET lock_timeout;
