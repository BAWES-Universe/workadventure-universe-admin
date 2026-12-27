-- The index of the picked reminders (20261217080000), built on the existing records.
-- Alone in its migration and CONCURRENTLY: it cannot run inside a transaction, and it never blocks writes to the table while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "brick_check_records_remind_at_item_id_idx" ON "brick_check_records"("remind_at", "item_id");
