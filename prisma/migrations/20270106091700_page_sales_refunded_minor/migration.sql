-- For a database that ran the numbering migration before it gained this column.
SET lock_timeout = '5s';
ALTER TABLE "app_page_orders" ADD COLUMN IF NOT EXISTS "refunded_minor" INTEGER;
RESET lock_timeout;
