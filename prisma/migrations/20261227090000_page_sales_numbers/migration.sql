-- The seller's screen: each seller's sales are numbered from 1001, and a buyer who was told the seller sees their name has it kept.
SET lock_timeout = '5s';
ALTER TABLE "app_page_orders" ADD COLUMN "number" INTEGER, ADD COLUMN "buyer_name" VARCHAR(80);
UPDATE "app_page_orders" AS o SET "number" = counted."number"
FROM (SELECT "id", 1000 + row_number() OVER (PARTITION BY "owner_id" ORDER BY "created_at", "id") AS "number" FROM "app_page_orders") AS counted
WHERE o."id" = counted."id";
CREATE UNIQUE INDEX "app_page_orders_owner_id_number_key" ON "app_page_orders"("owner_id", "number");
RESET lock_timeout;
