-- A map Brick's owner can let it use a person's connected App and say who may (approved 24 Dec 2026): `audience` is set
-- only on such a grant, so no other row changes and nothing a map Brick can use today is affected.
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "bot_mcp_servers"
  ADD COLUMN "audience" VARCHAR(10),
  ADD COLUMN "audience_roles" JSONB,
  ADD CONSTRAINT "bot_mcp_servers_audience" CHECK ("audience" IS NULL OR ("audience" IN ('everyone', 'roles', 'onlyMe') AND "connection_id" IS NOT NULL));

-- Who asked, when a card goes to the App's owner and not to the person talking. All null on every other card.
ALTER TABLE "bot_action_requests"
  ADD COLUMN "asked_by_key" VARCHAR(400),
  ADD COLUMN "asked_by_label" VARCHAR(200),
  ADD COLUMN "asked_place" VARCHAR(255),
  ADD COLUMN "asked_in" VARCHAR(400);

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
    -- A person's own connection on a map Brick, with its audience chosen
    OR (NEW."audience" IS NOT NULL AND EXISTS (
      SELECT 1 FROM "bots" b JOIN "app_connections" c ON c."id" = NEW."connection_id"
      WHERE b."id" = NEW."bot_id" AND b."room_id" IS NOT NULL AND c."owner_id" IS NOT NULL
    ))
  ) THEN
    RAISE EXCEPTION 'A connection can only be used by its own map bot, its owner''s own Bricks, a map bot its owner shared it with, bots of the universe that owns it, or bots of a universe it is lent to' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER "bot_mcp_servers_grant_is_owners_trigger" ON "bot_mcp_servers";
CREATE TRIGGER "bot_mcp_servers_grant_is_owners_trigger"
BEFORE INSERT OR UPDATE OF "bot_id", "connection_id", "audience" ON "bot_mcp_servers"
FOR EACH ROW EXECUTE FUNCTION "bot_mcp_servers_grant_is_owners"();
COMMIT;
RESET lock_timeout;
