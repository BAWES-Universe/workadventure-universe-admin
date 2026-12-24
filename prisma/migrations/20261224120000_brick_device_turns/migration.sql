-- AlterTable
ALTER TABLE "voice_note_turns" ADD COLUMN     "device_id" VARCHAR(64);

-- CreateTable
CREATE TABLE "brick_device_turns" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "turn" VARCHAR(64) NOT NULL,
    "seat_id" VARCHAR(64) NOT NULL,
    "bot_id" TEXT NOT NULL,
    "link_number" INTEGER NOT NULL,
    "content_hash" VARCHAR(64) NOT NULL,
    "seconds" INTEGER NOT NULL,
    "ticket_digest" VARCHAR(64),
    "ticket_expires_at" TIMESTAMP(3),
    "speech_at" TIMESTAMP(3),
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

-- AddForeignKey
ALTER TABLE "brick_device_turns" ADD CONSTRAINT "brick_device_turns_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "brick_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- What the owner was told when the link was made. 0: made before the screen said the device can talk, so it can't
ALTER TABLE "brick_devices" ADD COLUMN     "speech_version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "brick_device_pairings" ADD COLUMN     "speech_version" INTEGER NOT NULL DEFAULT 0;

-- An approval still waiting for the press on the device was given on the earlier screen: it is asked again
UPDATE "brick_device_pairings" SET "state" = 'ended' WHERE "state" = 'approved';
