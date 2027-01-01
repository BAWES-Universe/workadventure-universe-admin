-- Undo 20270106090600_pay_or_delete_setting, ONLY for rolling Orbit's code back past that migration.
-- Run this BEFORE the old code starts. It also takes the migration out of Prisma's history.
-- The old code has one choice for sending and deleting. A Never on paying or deleting turns that one choice to Never, so nothing that
-- was refused starts running again (sending is turned off with it: the owner can turn it back on). A tool set to its own choice keeps it.
SET lock_timeout = '5s';
BEGIN;
UPDATE "bot_mcp_servers" SET "delete_send_setting" = 'off', "policy_revision" = "policy_revision" + 1 WHERE "pay_delete_setting" = 'off' AND "delete_send_setting" <> 'off';
ALTER TABLE "bot_mcp_servers" DROP CONSTRAINT "bot_mcp_servers_pay_delete_setting";
ALTER TABLE "bot_mcp_servers" DROP COLUMN "pay_delete_setting";
-- A later deploy applies the migration again. `prisma migrate resolve --rolled-back` refuses one that was applied, so this does it
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270106090600_pay_or_delete_setting';
COMMIT;
RESET lock_timeout;
