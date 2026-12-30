-- Apps a super admin adds on the Apps page: how people use each one, who makes it, Universe's own key (encrypted) and the price of
-- each action. Every column is empty for the entries that were there before.
ALTER TABLE "app_catalog_entries"
  ADD COLUMN "access" VARCHAR(12),
  ADD COLUMN "company" VARCHAR(120),
  ADD COLUMN "universe_key" TEXT,
  ADD COLUMN "actions" JSONB,
  ADD COLUMN "request_id" VARCHAR(64);

-- One row for each tap of Add: the same Add sent again is answered with the App it made, never with a second one.
CREATE UNIQUE INDEX "app_catalog_entries_request_id_key" ON "app_catalog_entries"("request_id");

-- One row for each use of an App Universe pays for: a call id runs once, and the credit held for it is charged or given back.
CREATE TABLE "added_app_uses" (
    "id" TEXT NOT NULL,
    "entry_key" VARCHAR(60) NOT NULL,
    "person_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "call_id" VARCHAR(200) NOT NULL,
    "tool" VARCHAR(255) NOT NULL,
    "price_micros" INTEGER NOT NULL,
    "task_key" VARCHAR(255) NOT NULL,
    "state" VARCHAR(12) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "added_app_uses_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "added_app_uses_bot_id_call_id_key" ON "added_app_uses"("bot_id", "call_id");
CREATE INDEX "added_app_uses_state_updated_at_idx" ON "added_app_uses"("state", "updated_at");
CREATE INDEX "added_app_uses_bot_id_task_key_idx" ON "added_app_uses"("bot_id", "task_key");

-- A Brick that was given an App with Universe's key. It is given once: taking it away is never undone by Universe.
CREATE TABLE "added_app_given" (
    "entry_key" VARCHAR(60) NOT NULL,
    "bot_id" TEXT NOT NULL,
    "person_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "added_app_given_pkey" PRIMARY KEY ("entry_key", "bot_id")
);

CREATE INDEX "added_app_given_entry_key_person_id_idx" ON "added_app_given"("entry_key", "person_id");

-- A card for a paid call keeps the task it was asked in, so a restart of the bot server does not start the task over. Empty for every
-- other card, and for the cards that were there before.
-- It also keeps the price the card showed, so the card says it again after a restart and the call never runs at a higher one.
ALTER TABLE "bot_action_requests"
  ADD COLUMN "task_key" VARCHAR(255),
  ADD COLUMN "price_micros" INTEGER;
