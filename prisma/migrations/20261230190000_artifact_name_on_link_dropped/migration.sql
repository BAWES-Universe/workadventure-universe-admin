-- The per-page "Show my name" choice (20261229150000) gave way to one setting per person, "Show my name on pages I share"
-- (a row of user_preferences), before it was ever released. Nothing reads the column.
SET lock_timeout = '5s';

ALTER TABLE "artifacts" DROP COLUMN "name_on_link";

RESET lock_timeout;
