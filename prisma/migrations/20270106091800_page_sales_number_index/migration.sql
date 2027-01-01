-- One number per seller. Alone in its migration and CONCURRENTLY, so checkout and payment writes are never blocked while it builds
-- (IF NOT EXISTS: a database that ran the first form of 20261227090000 has it already).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "app_page_orders_owner_id_number_key" ON "app_page_orders"("owner_id", "number");
