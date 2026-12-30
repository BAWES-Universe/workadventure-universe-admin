-- Undo 20261228110000_tool_does_fingerprint, ONLY for rolling Orbit's code back past that migration.
-- Run this BEFORE the old code starts. It also takes the migration out of Prisma's history.
-- The old code keeps only the one fingerprint, which is unchanged: nothing else needs setting back.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "bot_mcp_tools" DROP COLUMN "does_fingerprint";
ALTER TABLE "bot_mcp_tools" DROP COLUMN "input_names";
ALTER TABLE "bot_mcp_tools" DROP COLUMN "reopen_heading";
ALTER TABLE "bot_mcp_tools" DROP COLUMN "reopen_note";
ALTER TABLE "bot_mcp_tools" DROP COLUMN "reopen_by_id";
-- A later deploy applies the migration again. `prisma migrate resolve --rolled-back` refuses one that was applied, so this does it
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261228110000_tool_does_fingerprint';
COMMIT;
RESET lock_timeout;
