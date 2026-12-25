-- The seller's screen: each seller's paid sales are numbered from 1001 (given when the sales are read), a buyer who was told the
-- seller sees their name has it kept, and the part of a payment given back is kept for the totals.
SET lock_timeout = '5s';
ALTER TABLE "app_page_orders" ADD COLUMN "number" INTEGER, ADD COLUMN "buyer_name" VARCHAR(80), ADD COLUMN "refunded_minor" INTEGER;
CREATE UNIQUE INDEX "app_page_orders_owner_id_number_key" ON "app_page_orders"("owner_id", "number");
RESET lock_timeout;
