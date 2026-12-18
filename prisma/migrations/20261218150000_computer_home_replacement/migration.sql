SET lock_timeout = '5s';
BEGIN;

CREATE TABLE "computer_home_replacements" (
    "bot_id" TEXT PRIMARY KEY REFERENCES "brick_computers"("bot_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "owner_id" TEXT NOT NULL,
    "old_ref" VARCHAR(255) NOT NULL,
    "revision" INTEGER NOT NULL,
    "step" VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK ("step" IN ('pending','removing','creating')),
    "tried_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "computer_home_replacements_tried_at_idx" ON "computer_home_replacements"("tried_at");

ALTER TABLE "brick_computers"
  DROP CONSTRAINT "brick_computers_machine_check",
  ADD CONSTRAINT "brick_computers_machine_check" CHECK ("machine" IN ('none', 'waking', 'resting', 'working', 'cold', 'broken', 'restoring', 'stopped', 'stopping', 'packing', 'renewing')) NOT VALID;
ALTER TABLE "brick_computers" VALIDATE CONSTRAINT "brick_computers_machine_check";
COMMIT;
RESET lock_timeout;
