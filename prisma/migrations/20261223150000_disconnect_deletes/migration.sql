-- Disconnecting an App removes its stored sign-in at the App company and the words on its approval cards. One new table, one new
-- nullable column and two triggers. No row is changed. Give up after 5 s rather than queue work behind a long transaction (nothing
-- is applied then; run the deploy again).
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "app_account_removals" (
    "provider_account_id" VARCHAR(255) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(200),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_account_removals_pkey" PRIMARY KEY ("provider_account_id")
);

-- CreateIndex
CREATE INDEX "app_account_removals_next_try_at_idx" ON "app_account_removals"("next_try_at");

-- AlterTable
ALTER TABLE "bot_action_requests" ADD COLUMN "app_connection_id" TEXT;

-- CreateIndex
CREATE INDEX "bot_action_requests_app_connection_id_idx" ON "bot_action_requests"("app_connection_id");

-- An account no connection row names any more is written down in the same step that lets go of it, however that happens
-- (disconnect, a new sign-in in its place, a person or a universe deleted), and removed at the App company until it is gone.
CREATE FUNCTION "queue_app_account_removal"() RETURNS trigger AS $$
BEGIN
    IF OLD."provider_account_id" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW."provider_account_id" IS DISTINCT FROM OLD."provider_account_id") THEN
        INSERT INTO "app_account_removals" ("provider_account_id", "next_try_at", "created_at")
        VALUES (OLD."provider_account_id", timezone('UTC', clock_timestamp()), timezone('UTC', clock_timestamp()))
        ON CONFLICT ("provider_account_id") DO UPDATE SET "next_try_at" = EXCLUDED."next_try_at";
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "app_connections_queue_account_removal"
    AFTER DELETE OR UPDATE OF "provider_account_id" ON "app_connections"
    FOR EACH ROW EXECUTE FUNCTION "queue_app_account_removal"();

-- A card names the Brick's row for the App. When that row goes (the Brick stops using the App), the card keeps which connection it
-- was for, so a later disconnect still finds it.
CREATE FUNCTION "keep_app_card_connection"() RETURNS trigger AS $$
BEGIN
    UPDATE "bot_action_requests" SET "app_connection_id" = OLD."connection_id"
    WHERE "bot_id" = OLD."bot_id" AND "connection_ref" = OLD."id";
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "bot_mcp_servers_keep_app_card_connection"
    AFTER DELETE ON "bot_mcp_servers"
    FOR EACH ROW WHEN (OLD."connection_id" IS NOT NULL) EXECUTE FUNCTION "keep_app_card_connection"();

SET lock_timeout = 0;
