-- A few items on one page (item 46): what a page sells, and what an order was for. Null for a page with one price.
ALTER TABLE "app_page_jobs" ADD COLUMN "items" JSONB;
ALTER TABLE "app_page_orders" ADD COLUMN "items" JSONB;
