-- "Ask to meet": a friend request can carry the requester's own words. Adds one empty column; no row changes.
ALTER TABLE "friendships" ADD COLUMN "reason" VARCHAR(300);
