-- A held request its recipient had said "Not now" to is sent after all as ignored, with no second notification.
ALTER TABLE "held_friend_requests" ADD COLUMN "ignored" BOOLEAN NOT NULL DEFAULT false;
