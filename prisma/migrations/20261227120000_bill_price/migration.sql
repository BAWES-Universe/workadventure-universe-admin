-- The price the admin typed for extra usage or credit to be billed, in US cents. Empty for gifts and for bills saved before this.
ALTER TABLE "meter_grants" ADD COLUMN "price_cents" INTEGER;
ALTER TABLE "grant_rules" ADD COLUMN "price_cents" INTEGER;
ALTER TABLE "credit_lots" ADD COLUMN "price_cents" INTEGER;
-- Credit billed to one person says its price, which is what was agreed; a note stays needed where there is no price
ALTER TABLE "grant_rules" DROP CONSTRAINT "grant_rules_agreement_check";
ALTER TABLE "grant_rules" ADD CONSTRAINT "grant_rules_agreement_check" CHECK ("settlement" <> 'to_bill' OR "agreement_note" IS NOT NULL OR "price_cents" IS NOT NULL);
-- A bill said once in chat, for each price it had
CREATE TABLE "bill_notices" (
  "person_id" TEXT NOT NULL,
  "bill_key" VARCHAR(80) NOT NULL,
  "price_cents" INTEGER NOT NULL,
  "claimed_at" TIMESTAMP(3) NOT NULL,
  "told_at" TIMESTAMP(3),
  CONSTRAINT "bill_notices_pkey" PRIMARY KEY ("person_id", "bill_key", "price_cents"),
  CONSTRAINT "bill_notices_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
