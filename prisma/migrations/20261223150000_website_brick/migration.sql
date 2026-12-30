-- A Brick on its owner's own website (item 73). Only new tables: nothing that exists is changed or filled.
-- CreateTable
CREATE TABLE "website_bricks" (
    "bot_id" VARCHAR(255) NOT NULL,
    "site_key" VARCHAR(40) NOT NULL,
    "sites" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "site_checks" JSONB NOT NULL DEFAULT '{}',
    "company_name" VARCHAR(100),
    "hello" VARCHAR(300),
    "questions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "link_label" VARCHAR(60),
    "link_url" VARCHAR(500),
    "instructions" TEXT,
    "notes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pages" JSONB NOT NULL DEFAULT '[]',
    "privacy_url" VARCHAR(500),
    "files_on" BOOLEAN NOT NULL DEFAULT false,
    "payer" VARCHAR(20),
    "key_id" VARCHAR(100),
    "per_visitor_replies" INTEGER NOT NULL DEFAULT 20,
    "per_visitor_seconds" INTEGER NOT NULL DEFAULT 240,
    "total_replies" INTEGER,
    "total_hours" INTEGER,
    "file_mb_per_visitor" INTEGER,
    "file_mb_total" INTEGER,
    "keep_months" INTEGER NOT NULL DEFAULT 12,
    "asked_request_id" VARCHAR(36),
    "asked_lang" VARCHAR(5),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "website_bricks_pkey" PRIMARY KEY ("bot_id")
);

-- CreateTable
CREATE TABLE "website_visitors" (
    "id" TEXT NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "site" VARCHAR(255) NOT NULL,
    "ip_hash" VARCHAR(64) NOT NULL,
    "lang" VARCHAR(5) NOT NULL DEFAULT 'en',
    "handled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_visitors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "website_messages" (
    "id" TEXT NOT NULL,
    "visitor_id" TEXT NOT NULL,
    "turn_id" VARCHAR(80),
    "sender" VARCHAR(10) NOT NULL,
    "text" TEXT NOT NULL,
    "files" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "website_replies" (
    "id" TEXT NOT NULL,
    "turn_id" VARCHAR(80) NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "visitor_id" VARCHAR(36) NOT NULL,
    "ip_hash" VARCHAR(64) NOT NULL,
    "owner_id" TEXT NOT NULL,
    "payer" VARCHAR(20) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "failed" BOOLEAN NOT NULL DEFAULT false,
    "given_back" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "website_replies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "website_counts" (
    "id" VARCHAR(100) NOT NULL,
    "bot_id" VARCHAR(255) NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "visitor_id" VARCHAR(36) NOT NULL,
    "ip_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_counts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "website_file_removals" (
    "file_id" TEXT NOT NULL,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "again_at" TIMESTAMP(3),

    CONSTRAINT "website_file_removals_pkey" PRIMARY KEY ("file_id")
);

-- CreateTable
CREATE TABLE "website_handoffs" (
    "request_id" VARCHAR(80) NOT NULL,
    "visitor_id" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "email" VARCHAR(254),
    "include_chat" BOOLEAN NOT NULL DEFAULT false,
    "file_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "state" VARCHAR(10) NOT NULL DEFAULT 'pending',
    "lease_until" TIMESTAMP(3),
    "event_id" VARCHAR(255),
    "missed" JSONB,
    "again_of" VARCHAR(80),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMP(3),

    CONSTRAINT "website_handoffs_pkey" PRIMARY KEY ("request_id")
);

-- CreateTable
CREATE TABLE "website_files" (
    "id" TEXT NOT NULL,
    "visitor_id" TEXT NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "type" VARCHAR(255) NOT NULL,
    "size" INTEGER NOT NULL,
    "stored" BOOLEAN NOT NULL DEFAULT false,
    "ip_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "website_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "website_bricks_site_key_key" ON "website_bricks"("site_key");

-- CreateIndex
CREATE UNIQUE INDEX "website_visitors_token_hash_key" ON "website_visitors"("token_hash");

-- CreateIndex
CREATE INDEX "website_visitors_bot_id_last_at_idx" ON "website_visitors"("bot_id", "last_at");

-- CreateIndex
CREATE INDEX "website_visitors_ip_hash_created_at_idx" ON "website_visitors"("ip_hash", "created_at");

-- CreateIndex
CREATE INDEX "website_messages_visitor_id_created_at_idx" ON "website_messages"("visitor_id", "created_at");

-- CreateIndex
CREATE INDEX "website_replies_turn_id_idx" ON "website_replies"("turn_id");

-- CreateIndex
CREATE INDEX "website_counts_bot_id_kind_created_at_idx" ON "website_counts"("bot_id", "kind", "created_at");

-- CreateIndex
CREATE INDEX "website_counts_created_at_idx" ON "website_counts"("created_at");

-- CreateIndex
CREATE INDEX "website_file_removals_queued_at_idx" ON "website_file_removals"("queued_at");

-- CreateIndex
CREATE INDEX "website_files_ip_hash_idx" ON "website_files"("ip_hash");

-- CreateIndex
CREATE INDEX "website_replies_bot_id_created_at_idx" ON "website_replies"("bot_id", "created_at");

-- CreateIndex
CREATE INDEX "website_replies_visitor_id_created_at_idx" ON "website_replies"("visitor_id", "created_at");

-- CreateIndex
CREATE INDEX "website_replies_ip_hash_created_at_idx" ON "website_replies"("ip_hash", "created_at");

-- CreateIndex
CREATE INDEX "website_replies_owner_id_finished_at_idx" ON "website_replies"("owner_id", "finished_at");

-- CreateIndex
CREATE INDEX "website_handoffs_visitor_id_created_at_idx" ON "website_handoffs"("visitor_id", "created_at");

-- CreateIndex
CREATE INDEX "website_handoffs_state_created_at_idx" ON "website_handoffs"("state", "created_at");

-- CreateIndex
CREATE INDEX "website_files_visitor_id_idx" ON "website_files"("visitor_id");

-- AddForeignKey
ALTER TABLE "website_bricks" ADD CONSTRAINT "website_bricks_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "website_visitors" ADD CONSTRAINT "website_visitors_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "website_bricks"("bot_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "website_messages" ADD CONSTRAINT "website_messages_visitor_id_fkey" FOREIGN KEY ("visitor_id") REFERENCES "website_visitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "website_handoffs" ADD CONSTRAINT "website_handoffs_visitor_id_fkey" FOREIGN KEY ("visitor_id") REFERENCES "website_visitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "website_files" ADD CONSTRAINT "website_files_visitor_id_fkey" FOREIGN KEY ("visitor_id") REFERENCES "website_visitors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A visitor file's row can go many ways (the chat is deleted, its months pass, the Brick is purged and everything under it
-- cascades). Each way queues the stored object in the same transaction, and Orbit removes queued objects until it succeeds.
CREATE FUNCTION "queue_website_file_removal"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    -- An upload that had not finished can still land after its row is gone: its object is removed once more an hour later, far
    -- longer than any upload takes. Times are UTC, as Orbit writes and reads them
    INSERT INTO "website_file_removals" ("file_id", "queued_at", "again_at")
    VALUES (OLD."id", now() AT TIME ZONE 'UTC', CASE WHEN OLD."stored" THEN NULL ELSE (now() AT TIME ZONE 'UTC') + interval '1 hour' END)
    ON CONFLICT ("file_id") DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE TRIGGER "website_files_queue_removal" AFTER DELETE ON "website_files"
    FOR EACH ROW EXECUTE FUNCTION "queue_website_file_removal"();
