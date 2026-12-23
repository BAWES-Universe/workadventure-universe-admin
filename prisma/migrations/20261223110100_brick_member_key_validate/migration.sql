-- VALIDATE CONSTRAINT scans the table under SHARE UPDATE EXCLUSIVE: reads and writes continue while it runs.
-- It is alone in its migration so that no lock from another statement is held for the length of the scan.
SET lock_timeout = '5s';

ALTER TABLE "bots_ai_usage" VALIDATE CONSTRAINT "bots_ai_usage_provider_id_fkey";

RESET lock_timeout;
