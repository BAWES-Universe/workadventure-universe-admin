-- An App can wake a Brick (approved item 44). Additive only: five new tables and one new nullable column; nothing existing changes.
-- A lock it cannot get in time fails the migration rather than holding every write behind it. The new table and its foreign
-- key on brick_items come before the column on brick_item_runs: items before their runs, the order the app takes them.
SET lock_timeout = '5s';

CREATE TABLE "brick_wakes" (
    "item_id" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "app_name" VARCHAR(255) NOT NULL,
    "event" VARCHAR(255),
    "event_name" VARCHAR(255),
    "max_per_day" INTEGER,
    "title" VARCHAR(80),
    "does" VARCHAR(160),
    "logo" VARCHAR(255),
    "no_room_since" TIMESTAMP(3),
    "trigger_id" VARCHAR(255),
    "account_id" VARCHAR(255),
    "ending" BOOLEAN NOT NULL DEFAULT false,
    "arrived_at" TIMESTAMP(3),
    "away_since" TIMESTAMP(3),
    "away_until" TIMESTAMP(3),
    "away_sign_in" BOOLEAN NOT NULL DEFAULT false,
    "resting_until" TIMESTAMP(3),
    "unheard" BOOLEAN NOT NULL DEFAULT false,
    "catch_up" BOOLEAN NOT NULL DEFAULT false,
    "window_until" TIMESTAMP(3),
    "window_step" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_wakes_pkey" PRIMARY KEY ("item_id")
);

CREATE INDEX "brick_wakes_trigger_id_idx" ON "brick_wakes"("trigger_id");
CREATE INDEX "brick_wakes_server_id_idx" ON "brick_wakes"("server_id");
ALTER TABLE "brick_wakes" ADD CONSTRAINT "brick_wakes_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "brick_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "app_event_receipts" (
    "id" VARCHAR(255) NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "item_id" TEXT,

    CONSTRAINT "app_event_receipts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "app_event_receipts_received_at_idx" ON "app_event_receipts"("received_at");
CREATE INDEX "app_event_receipts_item_id_received_at_idx" ON "app_event_receipts"("item_id", "received_at");

CREATE TABLE "app_account_calls" (
    "account_id" VARCHAR(255) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "item_id" TEXT,
    "token" VARCHAR(36) NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_account_calls_pkey" PRIMARY KEY ("account_id")
);

CREATE INDEX "app_account_calls_item_id_idx" ON "app_account_calls"("item_id");

CREATE TABLE "app_trigger_removals" (
    "trigger_id" VARCHAR(255) NOT NULL,
    "account_id" VARCHAR(255) NOT NULL,
    "tried_at" TIMESTAMP(3) NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "app_trigger_removals_pkey" PRIMARY KEY ("trigger_id")
);

-- The one line a month that says App use is used up and watches stopped hearing: one for each owner, whatever becomes of the
-- watches meanwhile
CREATE TABLE "brick_wake_pauses" (
    "owner_id" TEXT NOT NULL,
    "month_start" TIMESTAMP(3) NOT NULL,
    "notice_at" TIMESTAMP(3) NOT NULL,
    "told_at" TIMESTAMP(3),

    CONSTRAINT "brick_wake_pauses_pkey" PRIMARY KEY ("owner_id")
);

ALTER TABLE "brick_wake_pauses" ADD CONSTRAINT "brick_wake_pauses_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "brick_item_runs" ADD COLUMN "wake" JSONB;

RESET lock_timeout;
