-- Whole Forgets the bot server has reported, kept a short while so a save that arrived before the report is not written.
-- A new empty table: nothing else is locked or changed.
CREATE TABLE "bot_memory_forgets_done" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "user_uuid" VARCHAR(255),
    "done_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bot_memory_forgets_done_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bot_memory_forgets_done_bot_id_done_at_idx" ON "bot_memory_forgets_done"("bot_id", "done_at");
