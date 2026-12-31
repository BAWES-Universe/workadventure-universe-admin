-- Universe AI's monthly total (approved 26 Dec 2026): the one line a Brick owes its owner when reaching it slows their watches and tasks
CREATE TABLE "universe_ai_slow_notices" (
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "month_start" TIMESTAMP(3) NOT NULL,
    "item_id" TEXT NOT NULL,
    "since" TIMESTAMP(3) NOT NULL,
    "notice_at" TIMESTAMP(3),
    "told_at" TIMESTAMP(3),
    "delivery" VARCHAR(64),

    CONSTRAINT "universe_ai_slow_notices_pkey" PRIMARY KEY ("owner_id", "bot_id", "month_start")
);

CREATE INDEX "universe_ai_slow_notices_item_id_idx" ON "universe_ai_slow_notices"("item_id");

ALTER TABLE "universe_ai_slow_notices" ADD CONSTRAINT "universe_ai_slow_notices_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "brick_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
