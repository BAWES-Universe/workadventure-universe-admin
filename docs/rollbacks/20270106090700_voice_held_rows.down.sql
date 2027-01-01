-- Undo 20270106090700_voice_held_rows, ONLY for rolling Orbit's code back past that migration.
-- Run this BEFORE the old code starts. It also takes the migration out of Prisma's history.
-- The old code cannot hold a row back from voice, so a held row that runs Right away is set to Asks first: voice never gains it.
SET lock_timeout = '5s';
BEGIN;
UPDATE "bot_mcp_servers" SET "change_setting" = 'asksFirst', "policy_revision" = "policy_revision" + 1 WHERE 'changesThings' = ANY("voice_held_rows") AND "change_setting" = 'rightAway';
UPDATE "bot_mcp_servers" SET "delete_send_setting" = 'asksFirst', "policy_revision" = "policy_revision" + 1 WHERE 'sendOrPost' = ANY("voice_held_rows") AND "delete_send_setting" = 'rightAway';
ALTER TABLE "bot_mcp_servers" DROP COLUMN "voice_held_rows";
-- A later deploy applies the migration again. `prisma migrate resolve --rolled-back` refuses one that was applied, so this does it
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270106090700_voice_held_rows';
COMMIT;
RESET lock_timeout;
