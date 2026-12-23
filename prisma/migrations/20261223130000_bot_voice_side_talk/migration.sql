-- A Brick's one voice choice: answer everything (false, as before) or check who the speaker is talking to (true).
SET lock_timeout = '5s';
ALTER TABLE "bots" ADD COLUMN IF NOT EXISTS "voice_side_talk_check" BOOLEAN NOT NULL DEFAULT false;
RESET lock_timeout;
