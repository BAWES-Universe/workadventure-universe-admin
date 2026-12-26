-- A held friend request keeps the sender's words, as a waiting one does. Adds one empty column; no row changes.
ALTER TABLE "held_friend_requests" ADD COLUMN "reason" VARCHAR(300);
