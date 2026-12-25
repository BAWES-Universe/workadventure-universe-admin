-- Run ONCE, after every Orbit container from before the release has stopped. Apps connected on an old container after the migration
-- ran have no marker, so they would be held. This gives them the same marker the migration gave the others. Only rows made within an
-- hour of the migration, and only rows with no approval at all (the new Orbit records one before it saves a connection).
BEGIN;
SET LOCAL lock_timeout = '5s';

INSERT INTO "app_address_approvals" ("id", "connection_id", "approval", "approved_at")
SELECT 'before:' || c."id", c."id", jsonb_build_object('legacy', true, 'id', 'before', 'resource', c."server_url", 'authType', c."auth_type", 'lookOnly', false), now()
FROM "app_connections" c
WHERE c."kind" = 'mcp' AND c."source" IN ('listed', 'link')
  AND NOT EXISTS (SELECT 1 FROM "app_address_approvals" a WHERE a."connection_id" = c."id")
  AND c."created_at" <= (SELECT ("finished_at" AT TIME ZONE 'UTC') + interval '1 hour' FROM "_prisma_migrations"
    WHERE "migration_name" = '20261219110000_app_address_approvals' AND "finished_at" IS NOT NULL ORDER BY "finished_at" DESC LIMIT 1)
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "app_address_approvals" ("id", "server_id", "approval", "approved_at")
SELECT 'before:' || s."id", s."id", jsonb_build_object('legacy', true, 'id', 'before', 'resource', s."server_url", 'authType', s."auth_type", 'lookOnly', false), now()
FROM "bot_mcp_servers" s
WHERE s."connection_id" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "app_address_approvals" a WHERE a."server_id" = s."id")
  AND s."created_at" <= (SELECT ("finished_at" AT TIME ZONE 'UTC') + interval '1 hour' FROM "_prisma_migrations"
    WHERE "migration_name" = '20261219110000_app_address_approvals' AND "finished_at" IS NOT NULL ORDER BY "finished_at" DESC LIMIT 1)
ON CONFLICT ("id") DO NOTHING;

COMMIT;
