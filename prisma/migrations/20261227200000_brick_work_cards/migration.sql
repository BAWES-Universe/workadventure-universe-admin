SET lock_timeout = '5s';
-- CreateTable
CREATE TABLE "brick_work_cards" (
    "id" TEXT NOT NULL,
    "job_key" TEXT NOT NULL,
    "pair_key" TEXT,
    "owner_id" TEXT NOT NULL,
    "from_id" TEXT NOT NULL,
    "to_id" TEXT NOT NULL,
    "to_name" TEXT NOT NULL,
    "room_id" TEXT NOT NULL,
    "matrix_user_id" TEXT NOT NULL,
    "ask" TEXT NOT NULL,
    "files" JSONB NOT NULL DEFAULT '[]',
    "from_route" JSONB,
    "answer" TEXT,
    "to_route" JSONB,
    "admitted" JSONB NOT NULL DEFAULT '{}',
    "effects" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" TEXT NOT NULL DEFAULT 'queued',
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "resumed_after" INTEGER NOT NULL DEFAULT 0,
    "claim" TEXT,
    "lease_until" TIMESTAMP(3),
    "held_until" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "delivered_event_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brick_work_cards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "brick_work_cards_job_key_key" ON "brick_work_cards"("job_key");

-- CreateIndex
CREATE UNIQUE INDEX "brick_work_cards_pair_key_key" ON "brick_work_cards"("pair_key");

-- CreateIndex
CREATE INDEX "brick_work_cards_owner_id_from_id_idx" ON "brick_work_cards"("owner_id", "from_id");

-- CreateIndex
CREATE INDEX "brick_work_cards_from_id_idx" ON "brick_work_cards"("from_id");

-- CreateIndex
CREATE INDEX "brick_work_cards_to_id_idx" ON "brick_work_cards"("to_id");

-- CreateIndex
CREATE INDEX "brick_work_cards_status_lease_until_updated_at_idx" ON "brick_work_cards"("status", "lease_until", "updated_at");

-- CreateIndex
CREATE INDEX "brick_work_cards_delivered_at_ended_at_idx" ON "brick_work_cards"("delivered_at", "ended_at");

-- A pair is occupied only while the job is open. An outcome still waiting
-- for its Matrix receipt holds a delivery lease, never another model run.
ALTER TABLE "brick_work_cards"
    ADD CONSTRAINT "work_different_peers" CHECK ("from_id" <> "to_id"),
    ADD CONSTRAINT "work_status" CHECK ("status" IN ('queued','claimed','waiting','answered','stopped','ended','deleted')),
    ADD CONSTRAINT "work_pair" CHECK (("status" IN ('queued','claimed','waiting')) = ("pair_key" IS NOT NULL)),
    ADD CONSTRAINT "work_lease" CHECK (("claim" IS NULL) = ("lease_until" IS NULL)),
    ADD CONSTRAINT "work_reply" CHECK (("status" = 'answered') = ("answer" IS NOT NULL));

-- An owner deletion cascades through their bots. A final purge of either
-- peer removes the record and its accounting references in that transaction.
-- Creation holds both bot rows until commit. Keep the Bot model unchanged.
-- A card another transaction holds is skipped, never waited for: that transaction
-- takes the Brick rows after the card, so waiting here would be a deadlock. The
-- Orbit claim poll removes a skipped card (sweepOrphans in lib/brick-work-cards.ts).
-- The skipped cards are written to a small queue so the poll never has to scan every
-- card for a missing Brick. The queue has no unique key, so two deletes never wait on each other.
CREATE TABLE "brick_work_card_leftovers" (
    "id" BIGSERIAL NOT NULL,
    "card_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "brick_work_card_leftovers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "brick_work_card_leftovers_card_id_idx" ON "brick_work_card_leftovers"("card_id");

CREATE FUNCTION "purge_brick_work_cards"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "brick_work_cards" WHERE "id" IN (
        SELECT "id" FROM "brick_work_cards" WHERE "from_id" = OLD."id" OR "to_id" = OLD."id"
        FOR UPDATE SKIP LOCKED);
    INSERT INTO "brick_work_card_leftovers" ("card_id")
        SELECT "id" FROM "brick_work_cards" WHERE "from_id" = OLD."id" OR "to_id" = OLD."id";
    RETURN OLD;
END;
$$;

CREATE TRIGGER "brick_work_card_purge"
    AFTER DELETE ON "bots"
    FOR EACH ROW WHEN (OLD."owner_id" IS NOT NULL)
    EXECUTE FUNCTION "purge_brick_work_cards"();

RESET lock_timeout;
