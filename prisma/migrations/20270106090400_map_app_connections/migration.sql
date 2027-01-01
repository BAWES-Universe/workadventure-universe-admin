-- The account that last supplied a key is not necessarily the bot's creator or even known.
-- Keep every map connection private to that one bot, including when the same link appears twice.
SET lock_timeout = '5s';
BEGIN;
LOCK TABLE "bots", "bot_mcp_servers" IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE "app_connections"
  ADD COLUMN "map_bot_id" TEXT REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD COLUMN "open_to_visitors" BOOLEAN NOT NULL DEFAULT false,
  DROP CONSTRAINT "app_connections_owner_xor_universe",
  ADD CONSTRAINT "app_connections_owner_xor_universe_xor_map_bot" CHECK (num_nonnulls("owner_id", "universe_id", "map_bot_id") = 1),
  ADD CONSTRAINT "app_connections_map_source" CHECK (("map_bot_id" IS NOT NULL) = ("source" = 'map'));
CREATE UNIQUE INDEX "app_connections_map_bot_id_request_key_key" ON "app_connections" ("map_bot_id", "request_key");

-- Preserve the personal, team and lend rules. A map connection can only back its original bot.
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

-- Every row moved here could be used by any visitor of its room before (a per-bot row was open whoever asked), so it stays open:
-- `open_to_visitors` is true for exactly these rows. A map App added after this keeps the default (false): a human sign-in is then
-- for the person who signed in.
-- Keep grant IDs, checks, switches, tools, approvals, policy revisions and timestamps intact.
CREATE TEMP TABLE map_app_pairs ON COMMIT DROP AS
  SELECT s.id AS server_id, gen_random_uuid()::text AS connection_id
  FROM bot_mcp_servers s JOIN bots b ON b.id = s.bot_id
  WHERE b.room_id IS NOT NULL AND s.connection_id IS NULL;

INSERT INTO app_connections (
  id, source, map_bot_id, open_to_visitors, name, server_url, auth_type, auth_config, headers,
  sign_in_generation, sign_in_lost_at, sign_in_lost_status, no_answer_at, reconnected_at,
  notices_pending_at, connected_by_id, created_at, updated_at
)
SELECT p.connection_id, 'map', s.bot_id, true, s.name, s.server_url, s.auth_type, s.auth_config, s.headers,
  s.sign_in_generation, s.sign_in_lost_at, s.sign_in_lost_status, s.no_answer_at, s.reconnected_at,
  s.notices_pending_at, s.connected_by_id, s.created_at, s.updated_at
FROM bot_mcp_servers s JOIN map_app_pairs p ON p.server_id = s.id;

UPDATE bot_mcp_servers s SET
  connection_id = p.connection_id, server_url = '', auth_type = 'none', auth_config = NULL, headers = NULL,
  sign_in_generation = 0, sign_in_lost_at = NULL, sign_in_lost_status = NULL, no_answer_at = NULL,
  reconnected_at = NULL, notices_pending_at = NULL, connected_by_id = NULL
FROM map_app_pairs p WHERE s.id = p.server_id;
COMMIT;
RESET lock_timeout;
