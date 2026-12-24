-- VALIDATE CONSTRAINT scans the table under SHARE UPDATE EXCLUSIVE: reads and writes continue while it runs.
-- It is alone in its migration so that no lock from another statement is held for the length of the scan.
SET lock_timeout = '5s';

ALTER TABLE "artifact_facts" VALIDATE CONSTRAINT "artifact_facts_action";

RESET lock_timeout;
