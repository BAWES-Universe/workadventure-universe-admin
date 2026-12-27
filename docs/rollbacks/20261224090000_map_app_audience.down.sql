-- Undo 20261224090000_map_app_audience, ONLY for rolling Orbit's code back past that migration.
-- Run this BEFORE the old code starts and before any other rollback script. It also takes the migration out of Prisma's history.
-- Apps that map Brick owners let their Bricks use are taken off those Bricks (old code could not serve them). The people's own
-- connections stay, so the owners can add them again after the next upgrade.
SET lock_timeout = '5s';
BEGIN;
LOCK TABLE "bots", "bot_mcp_servers", "app_connections", "bot_action_requests" IN SHARE ROW EXCLUSIVE MODE;

DELETE FROM "bot_mcp_servers" WHERE "audience" IS NOT NULL;

DROP TRIGGER "bot_mcp_servers_grant_is_owners_trigger" ON "bot_mcp_servers";
CREATE OR REPLACE FUNCTION "bot_mcp_servers_grant_is_owners"() RETURNS trigger AS $$
BEGIN
  IF NEW."connection_id" IS NOT NULL AND NOT (
    EXISTS (
      SELECT 1 FROM "bots" b JOIN "app_connections" c ON c."id" = NEW."connection_id"
      WHERE b."id" = NEW."bot_id" AND b."room_id" IS NULL AND c."owner_id" IS NOT NULL AND b."owner_id" = c."owner_id"
    )
    OR EXISTS (
      SELECT 1 FROM "bots" b
      JOIN "rooms" r ON r."id" = b."room_id"
      JOIN "worlds" w ON w."id" = r."world_id"
      JOIN "app_connections" c ON c."id" = NEW."connection_id"
      WHERE b."id" = NEW."bot_id" AND c."universe_id" IS NOT NULL AND w."universe_id" = c."universe_id"
    )
    OR EXISTS (
      SELECT 1 FROM "bots" b
      JOIN "rooms" r ON r."id" = b."room_id"
      JOIN "worlds" w ON w."id" = r."world_id"
      JOIN "app_lends" l ON l."connection_id" = NEW."connection_id" AND l."universe_id" = w."universe_id"
      WHERE b."id" = NEW."bot_id"
    )
    OR EXISTS (
      SELECT 1 FROM "bots" b JOIN "app_connections" c ON c."map_bot_id" = b."id"
      WHERE b."room_id" IS NOT NULL AND b."id" = NEW."bot_id" AND c."id" = NEW."connection_id"
    )
  ) THEN
    RAISE EXCEPTION 'A connection can only be used by its own map bot, its owner''s own Bricks, bots of the universe that owns it, or bots of a universe it is lent to' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "bot_mcp_servers_grant_is_owners_trigger"
BEFORE INSERT OR UPDATE OF "bot_id", "connection_id" ON "bot_mcp_servers"
FOR EACH ROW EXECUTE FUNCTION "bot_mcp_servers_grant_is_owners"();

ALTER TABLE "bot_mcp_servers"
  DROP CONSTRAINT "bot_mcp_servers_audience",
  DROP COLUMN "audience",
  DROP COLUMN "audience_roles";

ALTER TABLE "bot_action_requests"
  DROP COLUMN "asked_by_key",
  DROP COLUMN "asked_by_label",
  DROP COLUMN "asked_place",
  DROP COLUMN "asked_in";
-- A later deploy applies the migration again. `prisma migrate resolve --rolled-back` refuses one that was applied, so this does it
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224090000_map_app_audience';
COMMIT;
RESET lock_timeout;
