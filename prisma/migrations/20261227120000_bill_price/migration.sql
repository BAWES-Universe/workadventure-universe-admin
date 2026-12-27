-- The price the admin typed for extra usage or credit to be billed, in US cents. Empty for gifts and for bills saved before this.
ALTER TABLE "meter_grants" ADD COLUMN "price_cents" INTEGER;
ALTER TABLE "grant_rules" ADD COLUMN "price_cents" INTEGER;
ALTER TABLE "credit_lots" ADD COLUMN "price_cents" INTEGER;
-- Credit billed to one person says its price, which is what was agreed; a note stays needed where there is no price
ALTER TABLE "grant_rules" DROP CONSTRAINT "grant_rules_agreement_check";
ALTER TABLE "grant_rules" ADD CONSTRAINT "grant_rules_agreement_check" CHECK ("settlement" <> 'to_bill' OR "agreement_note" IS NOT NULL OR "price_cents" IS NOT NULL);
