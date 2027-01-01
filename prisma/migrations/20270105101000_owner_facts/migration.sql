-- Facts a person saved for all their Bricks (universe-ux #135)
CREATE TABLE "owner_facts" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "offer_id" VARCHAR(64),
    "state" VARCHAR(10) NOT NULL,
    "text" VARCHAR(200),
    "text_hash" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "owner_facts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "owner_facts_state_text" CHECK (("state" = 'saved' AND "text" IS NOT NULL) OR ("state" = 'declined' AND "text" IS NULL))
);

CREATE UNIQUE INDEX "owner_facts_owner_id_text_hash_key" ON "owner_facts"("owner_id", "text_hash");
CREATE INDEX "owner_facts_owner_id_state_created_at_idx" ON "owner_facts"("owner_id", "state", "created_at");

ALTER TABLE "owner_facts" ADD CONSTRAINT "owner_facts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
