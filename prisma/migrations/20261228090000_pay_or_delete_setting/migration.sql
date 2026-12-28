-- "Pay or delete for good" gets its own choice, apart from "Send or post" (one App page). Tap (asksFirst) or Never (off); there is no
-- Right away. Null until someone picks one: each such tool then does what it did before, on a tap. No existing row changes.
ALTER TABLE "bot_mcp_servers" ADD COLUMN "pay_delete_setting" VARCHAR(20);
ALTER TABLE "bot_mcp_servers" ADD CONSTRAINT "bot_mcp_servers_pay_delete_setting" CHECK ("pay_delete_setting" IS NULL OR "pay_delete_setting" IN ('asksFirst', 'off'));
