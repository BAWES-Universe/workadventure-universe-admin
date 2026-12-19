-- One receipt per Connect tap. Pending rows consume a check ticket before registration.
-- Credentials stay only on the encrypted connection. A recheck never rebinds another App.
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
