-- What a check has already raised with its person: one row per thing, by the source's own id (never a subject or words). Step 2 of "tell once".
ALTER TABLE "brick_item_runs" ADD COLUMN "complete" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "brick_check_records" (
    "id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "source" VARCHAR(40) NOT NULL,
    "ref" VARCHAR(200) NOT NULL,
    "state" VARCHAR(24) NOT NULL DEFAULT 'seen',
    "version" INTEGER NOT NULL DEFAULT 1,
    "told_state" VARCHAR(24),
    "told_at" TIMESTAMP(3),
    "told_run_id" TEXT,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_check_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "brick_check_records_item_id_source_ref_key" ON "brick_check_records"("item_id", "source", "ref");
CREATE INDEX "brick_check_records_item_id_last_seen_at_idx" ON "brick_check_records"("item_id", "last_seen_at");

ALTER TABLE "brick_check_records" ADD CONSTRAINT "brick_check_records_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "brick_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_check_records" ADD CONSTRAINT "brick_check_records_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "brick_check_records" ADD CONSTRAINT "brick_check_records_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
