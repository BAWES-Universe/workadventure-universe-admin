-- Disconnecting an App removes its stored sign-in at the App company and the words on its approval cards. Three new tables, two
-- new nullable columns and two triggers. No row is changed. Give up after 5 s rather than queue work behind a long transaction. Nothing
-- is applied then, but Prisma records the migration as failed and the server will not start until it is cleared with
-- `prisma migrate resolve --rolled-back 20261223150000_disconnect_deletes`; then deploy again. Deploy at a quiet moment.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "app_account_removals" (
    "provider_account_id" VARCHAR(255) NOT NULL,
    "made_by" VARCHAR(255),
    "owner_id" TEXT,
    "toolkit" VARCHAR(255),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(200),
    "stopped" VARCHAR(20),
    "reported_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_account_removals_pkey" PRIMARY KEY ("provider_account_id")
);

-- CreateIndex
CREATE INDEX "app_account_removals_next_try_at_idx" ON "app_account_removals"("next_try_at");

-- CreateTable
CREATE TABLE "app_account_searches" (
    "owner_id" TEXT NOT NULL,
    "toolkit" VARCHAR(255) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_try_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" VARCHAR(200),
    "stopped" VARCHAR(20),
    "reported_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_account_searches_pkey" PRIMARY KEY ("owner_id", "toolkit")
);

-- CreateIndex
CREATE INDEX "app_account_searches_next_try_at_idx" ON "app_account_searches"("next_try_at");

-- CreateTable
CREATE TABLE "app_chat_sign_ins" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "toolkit" VARCHAR(255) NOT NULL,
    "made_by" VARCHAR(255) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_chat_sign_ins_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "app_chat_sign_ins_owner_id_toolkit_idx" ON "app_chat_sign_ins"("owner_id", "toolkit");

-- AlterTable
ALTER TABLE "app_connections" ADD COLUMN "account_made_by" VARCHAR(255);

-- AlterTable
ALTER TABLE "bot_action_requests" ADD COLUMN "app_connection_id" TEXT;

-- CreateIndex
CREATE INDEX "bot_action_requests_app_connection_id_idx" ON "bot_action_requests"("app_connection_id");

-- An account no connection row names any more is written down in the same step that lets go of it, however that happens
-- (disconnect, a new sign-in in its place, a person or a universe deleted), with the server that made it, and removed at the App
-- company until it is gone. A connection that goes also leaves a note to look for other sign-ins of that person at that App.
CREATE FUNCTION "queue_app_account_removal"() RETURNS trigger AS $$
BEGIN
    IF OLD."provider_account_id" IS NOT NULL AND (TG_OP = 'DELETE' OR NEW."provider_account_id" IS DISTINCT FROM OLD."provider_account_id") THEN
        INSERT INTO "app_account_removals" ("provider_account_id", "made_by", "owner_id", "toolkit", "next_try_at", "created_at")
        VALUES (OLD."provider_account_id", OLD."account_made_by", OLD."owner_id", OLD."provider_toolkit", timezone('UTC', clock_timestamp()), timezone('UTC', clock_timestamp()))
        ON CONFLICT ("provider_account_id") DO UPDATE SET "made_by" = EXCLUDED."made_by", "owner_id" = EXCLUDED."owner_id", "toolkit" = EXCLUDED."toolkit", "next_try_at" = EXCLUDED."next_try_at", "stopped" = NULL;
    END IF;
    IF TG_OP = 'DELETE' AND OLD."source" = 'ready_made' AND OLD."provider_toolkit" IS NOT NULL THEN
        INSERT INTO "app_account_searches" ("owner_id", "toolkit", "next_try_at", "created_at")
        VALUES (OLD."owner_id", OLD."provider_toolkit", timezone('UTC', clock_timestamp()), timezone('UTC', clock_timestamp()))
        -- "created_at" is the last disconnect: the search looks at what was there up to then
        ON CONFLICT ("owner_id", "toolkit") DO UPDATE SET "next_try_at" = EXCLUDED."next_try_at", "created_at" = EXCLUDED."created_at", "stopped" = NULL;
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
