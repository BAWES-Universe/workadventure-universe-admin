-- A reply holds its place in the usage limits while it is being made, and counts in the window it was asked in
-- The columns take a short lock on the tables they are added to: give up after 5 s rather than queue writers behind a slow one
SET lock_timeout = '5s';

ALTER TABLE "bots_ai_usage" ADD COLUMN "reply_id" VARCHAR(200),
ADD COLUMN "counted_at" TIMESTAMP(3),
ADD COLUMN "again" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "bots_ai_usage_bot_id_reply_id_idx" ON "bots_ai_usage"("bot_id", "reply_id");

CREATE TABLE "reply_places" (
    "bot_id" VARCHAR(255) NOT NULL,
    "reply_id" VARCHAR(200) NOT NULL,
    "person_key" VARCHAR(300) NOT NULL,
    "guest" BOOLEAN NOT NULL,
    "source" VARCHAR(20) NOT NULL,
    "asked_at" TIMESTAMP(3) NOT NULL,
    "renewed_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "reply_places_pkey" PRIMARY KEY ("bot_id","reply_id")
);

CREATE INDEX "reply_places_person_key_idx" ON "reply_places"("person_key");
CREATE INDEX "reply_places_bot_id_guest_idx" ON "reply_places"("bot_id", "guest");
CREATE INDEX "reply_places_renewed_at_idx" ON "reply_places"("renewed_at");

ALTER TABLE "brick_item_runs" ADD COLUMN "counted_at" TIMESTAMP(3),
ADD COLUMN "checked_attempt" INTEGER;

RESET lock_timeout;
