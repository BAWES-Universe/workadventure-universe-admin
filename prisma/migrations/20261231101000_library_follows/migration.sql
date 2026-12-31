-- A Library item may follow what its maker publishes (lib/library-follow.ts). Null for every item that exists today: none of them
-- changes by itself until its maker says so. A server from before this migration leaves the column alone and writes none.
ALTER TABLE "library_items" ADD COLUMN "follows_since" TIMESTAMP(3);
