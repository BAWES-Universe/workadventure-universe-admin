SET lock_timeout = '5s';
-- Adds columns only; each is empty or false for what is already there, so nothing is rewritten.
ALTER TABLE "bot_mcp_servers"
  ADD COLUMN "sign_in_lost_on_call" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "last_worked_at" TIMESTAMP(3),
  ADD COLUMN "list_opened_at" TIMESTAMP(3),
  ADD COLUMN "key_header" VARCHAR(100);

ALTER TABLE "app_connections"
  ADD COLUMN "sign_in_lost_on_call" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "list_opened_at" TIMESTAMP(3);
