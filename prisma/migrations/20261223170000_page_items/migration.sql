-- A few items on one page (item 46): what a page sells, and what an order was for. Null for a page with one price.
-- Orders first, then jobs: the order a checkout takes them in.
SET lock_timeout = '5s';

ALTER TABLE "app_page_orders" ADD COLUMN "items" JSONB;
ALTER TABLE "app_page_jobs" ADD COLUMN "items" JSONB;

RESET lock_timeout;
