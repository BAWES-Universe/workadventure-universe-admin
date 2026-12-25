-- One receipt per Connect tap. Pending rows consume a check ticket before registration.
-- Credentials stay only on the encrypted connection. A recheck never rebinds another App.
--
-- The foreign keys lock `users`, `app_connections` and `bot_mcp_servers` against writes while they are added. Without a limit a long
-- transaction there makes the deploy wait with no end while new writes queue behind it. When the lock is not got in 5 s nothing is
-- changed: `prisma migrate resolve --rolled-back 20261219110000_app_address_approvals`, then deploy again in a quieter moment.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "app_address_approvals" (
  "id" text PRIMARY KEY,
  "approved_by" text REFERENCES "users"("id") ON DELETE SET NULL,
  "connection_id" text REFERENCES "app_connections"("id") ON DELETE CASCADE,
  "server_id" text REFERENCES "bot_mcp_servers"("id") ON DELETE CASCADE,
  "approval" jsonb,
  "approved_at" timestamptz,
  CHECK (("approval" IS NULL AND "approved_at" IS NULL AND num_nonnulls("connection_id", "server_id") = 0)
      OR ("approval" IS NOT NULL AND "approved_at" IS NOT NULL AND num_nonnulls("connection_id", "server_id") = 1))
);
CREATE INDEX "app_address_approvals_connection" ON "app_address_approvals" ("connection_id", "approved_at" DESC);
CREATE INDEX "app_address_approvals_server" ON "app_address_approvals" ("server_id", "approved_at" DESC);

-- Apps connected before this release keep working as they did: the same address, the same settings, and their sign-in keeps renewing.
-- One marker each, bound to the address they have now. A new sign-in or another address needs the person's approval, like a new App.
INSERT INTO "app_address_approvals" ("id", "connection_id", "approval", "approved_at")
SELECT 'before:' || "id", "id", jsonb_build_object('legacy', true, 'id', 'before', 'resource', "server_url", 'authType', "auth_type", 'lookOnly', false), now()
FROM "app_connections" WHERE "kind" = 'mcp' AND "source" IN ('listed', 'link');
INSERT INTO "app_address_approvals" ("id", "server_id", "approval", "approved_at")
SELECT 'before:' || "id", "id", jsonb_build_object('legacy', true, 'id', 'before', 'resource', "server_url", 'authType', "auth_type", 'lookOnly', false), now()
FROM "bot_mcp_servers" WHERE "connection_id" IS NULL;

COMMIT;
