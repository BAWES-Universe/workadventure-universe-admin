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
-- A case of this change (it has a code) is Working on only with its checked issue, and Fixed only with that and the release. Only the new
-- Orbit asks for them; an older Orbit still running on this database writes the state alone, and the database refuses its move instead of
-- letting it through.
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_fixed_needs_evidence"
    CHECK ("code" = '' OR (("state" NOT IN ('working', 'fixed') OR "issue" IS NOT NULL) AND ("state" <> 'fixed' OR "release" IS NOT NULL)));
-- An older Orbit finds a report's case without its code. A report with no code never joins a case that has one: that write is refused and
-- the Brick tries again, on the new Orbit.
CREATE FUNCTION "brick_report_note_keeps_its_case"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "brick_report_problems" WHERE "id" = NEW."problem_id" AND "code" <> '') THEN
    RAISE EXCEPTION 'A report with no code cannot join a coded case';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "brick_report_notes_keep_their_case" BEFORE INSERT ON "brick_report_notes"
    FOR EACH ROW WHEN (NEW."code" IS NULL) EXECUTE FUNCTION "brick_report_note_keeps_its_case"();
-- A report that arrives after its case was Fixed brings the case back, whichever Orbit confirms its receipt (an older one only stamps the
-- delivery). The row is locked, so a Mark fixed under way is seen once it is done.
CREATE FUNCTION "brick_report_late_delivery"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  held TEXT;
BEGIN
  SELECT "state" INTO held FROM "brick_report_problems" WHERE "id" = NEW."problem_id" FOR UPDATE;
  IF held = 'fixed' THEN
    UPDATE "brick_report_problems"
       SET "state" = 'new', "came_back" = true, "reopened_by_note" = true, "state_at" = (now() AT TIME ZONE 'utc'), "last_seen_at" = NEW."created_at"
     WHERE "id" = NEW."problem_id";
    NEW."reopened" := true;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "brick_report_notes_late_delivery" BEFORE UPDATE OF "delivered_at" ON "brick_report_notes"
    FOR EACH ROW WHEN (OLD."delivered_at" IS NULL AND NEW."delivered_at" IS NOT NULL AND NEW."taken_back_at" IS NULL)
    EXECUTE FUNCTION "brick_report_late_delivery"();
COMMIT;
RESET lock_timeout;
