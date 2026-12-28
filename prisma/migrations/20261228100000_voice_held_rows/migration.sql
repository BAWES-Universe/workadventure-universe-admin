-- A first choice on a list nobody had checked keeps what ran in text as it was, and voice (which could not use that list) gains no
-- sending or changing by it: the rows held back from voice until someone chooses them. Empty on every existing row.
ALTER TABLE "bot_mcp_servers" ADD COLUMN "voice_held_rows" TEXT[] NOT NULL DEFAULT '{}';
