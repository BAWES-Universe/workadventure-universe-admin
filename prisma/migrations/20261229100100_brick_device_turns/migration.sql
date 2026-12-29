-- Turns spoken on a linked device. This migration and the next one each lock one of the two link tables, never both: a
-- press on a device holds the pairing and then the device, and a new link the other way round. Every statement is bounded.
SET lock_timeout = '5s';

-- What the owner was told when the link was made. 0: made before the screen said the device can talk, so it can't
ALTER TABLE "brick_devices" ADD COLUMN     "speech_version" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "voice_note_turns" ADD COLUMN     "device_id" VARCHAR(64);

-- CreateTable: no foreign keys. A turn whose sound is not in the books yet outlives its Brick, device and account.
CREATE TABLE "brick_device_turns" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "turn" VARCHAR(64) NOT NULL,
    "seat_id" VARCHAR(64) NOT NULL,
    "bot_id" TEXT NOT NULL,
    "link_number" INTEGER NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "seconds" INTEGER NOT NULL,
    "ticket_digest" VARCHAR(64),
    "ticket_expires_at" TIMESTAMP(3),
    "speech_at" TIMESTAMP(3),
    "speech_claim" VARCHAR(64),
    "speech_max_seconds" INTEGER,
    "speech_payer" VARCHAR(12),
    "spoken_seconds" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_device_turns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_turns_ticket_digest_key" ON "brick_device_turns"("ticket_digest");

-- CreateIndex
CREATE INDEX "brick_device_turns_created_at_idx" ON "brick_device_turns"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "brick_device_turns_device_id_turn_key" ON "brick_device_turns"("device_id", "turn");

-- A yes to talking ends with its link, whatever ends it. Kept in the database: an Orbit from before talking, run again
-- after a roll back, writes these rows without a word of the yes, and a later link on a silent screen must not find it
CREATE FUNCTION "brick_device_link_over"() RETURNS trigger AS $$
BEGIN
    NEW."speech_version" := 0;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "brick_device_link_over"
    BEFORE UPDATE ON "brick_devices"
    FOR EACH ROW WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
    EXECUTE FUNCTION "brick_device_link_over"();

RESET lock_timeout;
