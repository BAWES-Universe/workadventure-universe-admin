-- A sale's marks (item 46): sent by the seller, refunded as the payment service shows it, and what the buyer chose to tell the seller.
SET lock_timeout = '5s';

ALTER TABLE "app_page_orders" ADD COLUMN "sent_at" TIMESTAMP(3),
ADD COLUMN "refunded_at" TIMESTAMP(3),
ADD COLUMN "refund_checked_at" TIMESTAMP(3),
ADD COLUMN "refund_partial" BOOLEAN,
ADD COLUMN "note" VARCHAR(500),
ADD COLUMN "contact" VARCHAR(200);

RESET lock_timeout;
