-- Extend the action vocabulary only. Existing rows already satisfy this superset, and NOT VALID makes the
-- change a catalog update that checks new rows without scanning artifact_facts under the table lock.
-- The next migration validates the rows that were already there, in a transaction that blocks no writer.
SET lock_timeout = '5s';

ALTER TABLE "artifact_facts" DROP CONSTRAINT "artifact_facts_action",
    ADD CONSTRAINT "artifact_facts_action" CHECK ("action" IN
        ('open', 'share', 'publish', 'unpublish', 'copy', 'star', 'template_star', 'template_use',
         'impression', 'template_impression', 'discover_open', 'template_open')) NOT VALID;

RESET lock_timeout;
