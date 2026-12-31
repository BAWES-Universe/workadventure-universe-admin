-- Only new data. The same pair order and transaction lock are used by lib/friends.ts.
-- A closed connection releases its pair key but keeps its history, even after reconnect.
CREATE TABLE "brick_connections" (
    "id" TEXT PRIMARY KEY,
    "user1_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "user2_id" TEXT NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "requested_by_id" TEXT NOT NULL,
    "brick1_id" TEXT REFERENCES "bots" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "brick2_id" TEXT REFERENCES "bots" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "share1" TEXT NOT NULL DEFAULT 'ask' CHECK ("share1" IN ('ask', 'free', 'never')),
    "share2" TEXT NOT NULL DEFAULT 'ask' CHECK ("share2" IN ('ask', 'free', 'never')),
    -- Same column size as friendships.reason. See lib/friends.ts cleanReason.
    "first_question" VARCHAR(300) NOT NULL CHECK (length("first_question") > 0),
    "request_key" TEXT NOT NULL,
    "live_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "accepted_at" TIMESTAMP(3),
    "refused_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    CONSTRAINT "brick_connections_order" CHECK ("user1_id" COLLATE "C" < "user2_id" COLLATE "C"),
    CONSTRAINT "brick_connections_requester" CHECK (
      ("requested_by_id" = "user1_id" AND "brick1_id" IS NOT NULL) OR
      ("requested_by_id" = "user2_id" AND "brick2_id" IS NOT NULL)
    ),
    CONSTRAINT "brick_connections_consent" CHECK (
      "accepted_at" IS NULL OR
      ("refused_at" IS NULL AND "brick1_id" IS NOT NULL AND "brick2_id" IS NOT NULL)
    ),
    CONSTRAINT "brick_connections_pair" CHECK (
      ("ended_at" IS NULL AND "live_key" IS NOT NULL AND "live_key" = "user1_id" || ':' || "user2_id") OR
      ("ended_at" IS NOT NULL AND "live_key" IS NULL)
    )
);

CREATE UNIQUE INDEX "brick_connections_live_key_key" ON "brick_connections" ("live_key");
CREATE UNIQUE INDEX "brick_connections_requested_by_id_request_key_key" ON "brick_connections" ("requested_by_id", "request_key");
CREATE INDEX "brick_connections_user1_id_idx" ON "brick_connections" ("user1_id");
CREATE INDEX "brick_connections_user2_id_idx" ON "brick_connections" ("user2_id");
CREATE INDEX "brick_connections_brick1_id_idx" ON "brick_connections" ("brick1_id");
CREATE INDEX "brick_connections_brick2_id_idx" ON "brick_connections" ("brick2_id");

-- End in the very transaction that changes the friendship, including from older Orbit
-- workers. An everyday Block also ends the connection without changing friendship.
CREATE FUNCTION brick_connections_end_pair() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a TEXT;
  b TEXT;
BEGIN
  IF TG_TABLE_NAME = 'player_blocks' THEN
    a := NEW.blocker_id;
    b := NEW.blocked_id;
  ELSE
    a := OLD.user1_id;
    b := OLD.user2_id;
  END IF;
  UPDATE brick_connections
     SET ended_at = clock_timestamp() AT TIME ZONE 'UTC', live_key = NULL
   WHERE live_key IN (a || ':' || b, b || ':' || a);
  RETURN NULL;
END;
$$;

CREATE TRIGGER brick_connections_unfriend
AFTER DELETE ON "friendships"
FOR EACH ROW WHEN (OLD.status = 'accepted')
EXECUTE FUNCTION brick_connections_end_pair();

CREATE TRIGGER brick_connections_friendship_change
AFTER UPDATE OF status ON "friendships"
FOR EACH ROW WHEN (OLD.status = 'accepted' AND NEW.status <> 'accepted')
EXECUTE FUNCTION brick_connections_end_pair();

CREATE TRIGGER brick_connections_block
AFTER INSERT OR UPDATE ON "player_blocks"
FOR EACH ROW EXECUTE FUNCTION brick_connections_end_pair();
