-- How the owner of a Brick likes things done, kept by that Brick when they correct it (universe-ux #135), and whether it keeps any.
SET lock_timeout = '5s';

ALTER TABLE "bots" ADD COLUMN "learns_corrections" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "brick_corrections" (
    "id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "text" VARCHAR(200),
    "text_hash" VARCHAR(64) NOT NULL,
    "said_at" TIMESTAMP(3) NOT NULL,
    "also_said_at" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "gone_at" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_corrections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brick_corrections_bot_id_owner_id_text_hash_key" ON "brick_corrections"("bot_id", "owner_id", "text_hash");
CREATE INDEX "brick_corrections_bot_id_owner_id_updated_at_idx" ON "brick_corrections"("bot_id", "owner_id", "updated_at");

ALTER TABLE "brick_corrections" ADD CONSTRAINT "brick_corrections_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_corrections" ADD CONSTRAINT "brick_corrections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
