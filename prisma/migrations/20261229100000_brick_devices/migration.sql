-- Linking a small handheld device to a person's Bricks (device link contract v2.2, step 2): Orbit's records.
-- Nothing is read or changed in what is already there; every table is new. The foreign keys and the trigger lock
-- "users" and "bots" for a moment: a transaction that holds one of them stops the deploy after 5 s.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "brick_devices" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "public_key" VARCHAR(200) NOT NULL,
    "algorithm" VARCHAR(16) NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "firmware_version" VARCHAR(32) NOT NULL,
    "min_firmware_version" VARCHAR(32),
    "link_number" INTEGER NOT NULL DEFAULT 1,
    "secret_digest" VARCHAR(64) NOT NULL,
    "previous_secret_digest" VARCHAR(64),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),

    CONSTRAINT "brick_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_device_seats" (
    "seat_id" VARCHAR(64) NOT NULL,
    "device_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "place" INTEGER NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_device_seats_pkey" PRIMARY KEY ("seat_id")
);

-- CreateTable
CREATE TABLE "brick_device_pairings" (
    "id" TEXT NOT NULL,
    "secret_digest" VARCHAR(64) NOT NULL,
    "code_digest" VARCHAR(64) NOT NULL,
    "device_code_digest" VARCHAR(64) NOT NULL,
    "public_key" VARCHAR(200) NOT NULL,
    "algorithm" VARCHAR(16) NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "firmware_version" VARCHAR(32) NOT NULL,
    "wrong_tries" INTEGER NOT NULL DEFAULT 0,
    "state" VARCHAR(10) NOT NULL DEFAULT 'open',
    "claimed_by_id" TEXT,
    "bot_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "device_name" VARCHAR(40),
    "device_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_device_pairings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_device_tokens" (
    "digest" VARCHAR(64) NOT NULL,
    "device_id" TEXT NOT NULL,
    "link_number" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_device_tokens_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "brick_device_events" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "by_user_id" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_device_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "brick_device_challenges" (
    "digest" VARCHAR(64) NOT NULL,
    "public_key" VARCHAR(200) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_device_challenges_pkey" PRIMARY KEY ("digest")
);

-- CreateTable
CREATE TABLE "brick_device_limits" (
    "bucket" VARCHAR(80) NOT NULL,
    "window_start" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "brick_device_limits_pkey" PRIMARY KEY ("bucket")
);

-- CreateIndex
CREATE UNIQUE INDEX "brick_devices_public_key_key" ON "brick_devices"("public_key");

-- CreateIndex
CREATE INDEX "brick_devices_owner_id_idx" ON "brick_devices"("owner_id");

-- CreateIndex
CREATE INDEX "brick_device_seats_bot_id_idx" ON "brick_device_seats"("bot_id");

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_seats_device_id_bot_id_key" ON "brick_device_seats"("device_id", "bot_id");

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_pairings_secret_digest_key" ON "brick_device_pairings"("secret_digest");

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_pairings_device_code_digest_key" ON "brick_device_pairings"("device_code_digest");

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_pairings_public_key_key" ON "brick_device_pairings"("public_key");

-- CreateIndex
CREATE INDEX "brick_device_pairings_expires_at_idx" ON "brick_device_pairings"("expires_at");

-- CreateIndex
CREATE INDEX "brick_device_pairings_claimed_by_id_idx" ON "brick_device_pairings"("claimed_by_id");

-- CreateIndex
CREATE INDEX "brick_device_tokens_device_id_idx" ON "brick_device_tokens"("device_id");

-- CreateIndex
CREATE INDEX "brick_device_events_device_id_at_idx" ON "brick_device_events"("device_id", "at");

-- CreateIndex
CREATE INDEX "brick_device_challenges_expires_at_idx" ON "brick_device_challenges"("expires_at");

-- CreateIndex
CREATE INDEX "brick_device_limits_window_start_idx" ON "brick_device_limits"("window_start");

-- AddForeignKey
ALTER TABLE "brick_devices" ADD CONSTRAINT "brick_devices_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_device_seats" ADD CONSTRAINT "brick_device_seats_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_device_seats" ADD CONSTRAINT "brick_device_seats_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_device_pairings" ADD CONSTRAINT "brick_device_pairings_claimed_by_id_fkey" FOREIGN KEY ("claimed_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_device_tokens" ADD CONSTRAINT "brick_device_tokens_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "brick_device_events" ADD CONSTRAINT "brick_device_events_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A seat that goes away raises its device's link number in the same transaction, whatever took it away: the owner
-- switching the Brick off on the device, a disconnect, a Brick deleted (also while Undo waits) or handed over, or the
-- Brick removed for good. Every token made before carries the old number and is refused.
CREATE FUNCTION "brick_device_seat_gone"() RETURNS trigger AS $$
BEGIN
    UPDATE "brick_devices" SET "link_number" = "link_number" + 1 WHERE "id" = OLD."device_id";
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_seat_gone"
    AFTER DELETE ON "brick_device_seats"
    FOR EACH ROW EXECUTE FUNCTION "brick_device_seat_gone"();

-- A Brick that is deleted or gets another owner leaves every device in the same statement. Undo does not bring the
-- seat back: the owner switches the Brick on again for the device. Kept in the database so no path can forget it.
CREATE FUNCTION "brick_leaves_devices"() RETURNS trigger AS $$
BEGIN
    IF (NEW."deleted_at" IS NOT NULL AND OLD."deleted_at" IS NULL) OR NEW."owner_id" IS DISTINCT FROM OLD."owner_id" THEN
        DELETE FROM "brick_device_seats" WHERE "bot_id" = NEW."id";
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_leaves_devices"
    AFTER UPDATE OF "deleted_at", "owner_id" ON "bots"
    FOR EACH ROW EXECUTE FUNCTION "brick_leaves_devices"();

RESET lock_timeout;
