-- A member of a shared Brick may answer their own chats with it on an AI key of theirs. No relation on purpose: a removed
-- key must not silently move their chats onto someone else's key.
ALTER TABLE "brick_members" ADD COLUMN "ai_key_id" VARCHAR(50);
