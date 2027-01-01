-- Undo 20270106090400_map_app_connections, ONLY for rolling Orbit's code back past that migration.
-- Old code refuses every custom map App (it reads a connection with no owner and no universe as a lend that does not exist) and
-- hides its address, so run this BEFORE the old code starts. It also takes the migration out of Prisma's history.
-- First stop every Orbit running the new code from taking requests, and let it finish: a sign-in being renewed while this copies would
-- come back with a refresh token the App has already replaced, and that App would have to be connected again.
-- Each map App goes back into its own grant row (same id, tools, confirmations, switches, policy revisions, encrypted access).
-- Apps added after the migration come back the same way. What `open_to_visitors` said is lost: old code opens every map App to visitors.
-- So a sign-in that was only for the person who signed in comes back switched off, for its owner to switch on again if they want that.
SET lock_timeout = '5s';
BEGIN;
LOCK TABLE "bots", "bot_mcp_servers", "app_connections" IN SHARE ROW EXCLUSIVE MODE;

UPDATE "bot_mcp_servers" s SET "enabled" = false FROM "app_connections" c
WHERE s."connection_id" = c."id" AND c."map_bot_id" IS NOT NULL AND c."auth_type" = 'oauth' AND NOT c."open_to_visitors";

UPDATE "bot_mcp_servers" s SET
  "connection_id" = NULL, "name" = c."name", "server_url" = c."server_url", "auth_type" = c."auth_type",
  "auth_config" = c."auth_config", "headers" = c."headers", "sign_in_generation" = c."sign_in_generation",
  "sign_in_lost_at" = c."sign_in_lost_at", "sign_in_lost_status" = c."sign_in_lost_status", "no_answer_at" = c."no_answer_at",
  "reconnected_at" = c."reconnected_at", "notices_pending_at" = c."notices_pending_at", "connected_by_id" = c."connected_by_id",
  "created_at" = c."created_at", "updated_at" = c."updated_at"
FROM "app_connections" c WHERE s."connection_id" = c."id" AND c."map_bot_id" IS NOT NULL;

DELETE FROM "app_connections" WHERE "map_bot_id" IS NOT NULL;

DROP INDEX "app_connections_map_bot_id_request_key_key";
ALTER TABLE "app_connections"
  DROP CONSTRAINT "app_connections_map_source",
  DROP CONSTRAINT "app_connections_owner_xor_universe_xor_map_bot",
  DROP COLUMN "open_to_visitors",
  DROP COLUMN "map_bot_id",
  ADD CONSTRAINT "app_connections_owner_xor_universe" CHECK (("owner_id" IS NOT NULL) <> ("universe_id" IS NOT NULL));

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
  ) THEN
    RAISE EXCEPTION 'A connection can only be used by its owner''s own Bricks, bots of the universe that owns it, or bots of a universe it is lent to' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- A later deploy applies the migration again. `prisma migrate resolve --rolled-back` refuses one that was applied, so this does it
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270106090400_map_app_connections';
COMMIT;
RESET lock_timeout;
