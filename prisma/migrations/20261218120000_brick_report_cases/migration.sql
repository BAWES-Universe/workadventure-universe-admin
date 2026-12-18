SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "brick_report_problems" ADD COLUMN "code" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "issue" TEXT, ADD COLUMN "release" TEXT, ADD COLUMN "live_at" TIMESTAMP(3);
CREATE UNIQUE INDEX "brick_report_problems_kind_area_operation_failure_code_key"
    ON "brick_report_problems" ("kind", "area", "operation", "failure", "code");
DROP INDEX "brick_report_problems_kind_area_operation_failure_key";
ALTER TABLE "brick_report_notes" ADD COLUMN "code" TEXT, ADD COLUMN "event_key" TEXT,
    ADD COLUMN "event_lease" TIMESTAMP(3), ADD COLUMN "sentry_event_id" TEXT, ADD COLUMN "owner_hash" TEXT;
CREATE UNIQUE INDEX "brick_report_notes_event_key_key" ON "brick_report_notes" ("event_key");
CREATE UNIQUE INDEX "brick_report_notes_sentry_event_id_key" ON "brick_report_notes" ("sentry_event_id");
CREATE TABLE "brick_report_notices" (
  "key" TEXT PRIMARY KEY,
  "lease" TIMESTAMP(3) NOT NULL,
  "sent_at" TIMESTAMP(3)
);
-- A case of this change (it has a code) is Fixed only with the issue and the release that were checked. Only the new Orbit asks for that; an
-- older Orbit still running on this database writes the state alone, and the database refuses its move instead of letting it through.
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_fixed_needs_evidence"
    CHECK ("code" = '' OR "state" <> 'fixed' OR ("issue" IS NOT NULL AND "release" IS NOT NULL));
COMMIT;
RESET lock_timeout;
