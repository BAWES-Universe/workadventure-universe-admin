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
-- A report that arrives after its case was Fixed brings the case back, and one that arrives while such a report holds it open holds it too,
-- whichever Orbit confirms its receipt (an older one only stamps the delivery). Runs once the whole statement has its notes, then takes the
-- cases in order of id, so confirmations never wait on each other in a circle. The row lock lets a Mark fixed under way finish first.
CREATE FUNCTION "brick_report_late_delivery"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  arrived RECORD;
  held RECORD;
BEGIN
  FOR arrived IN
    SELECT n."problem_id" AS case_id, array_agg(n."id") AS notes, max(n."created_at") AS latest
      FROM newer n JOIN older o ON o."id" = n."id"
     WHERE o."delivered_at" IS NULL AND n."delivered_at" IS NOT NULL AND n."taken_back_at" IS NULL AND n."problem_id" IS NOT NULL
     GROUP BY n."problem_id" ORDER BY n."problem_id"
  LOOP
    SELECT "state", "reopened_by_note" INTO held FROM "brick_report_problems" WHERE "id" = arrived.case_id FOR NO KEY UPDATE;
    IF held."state" = 'fixed' THEN
      UPDATE "brick_report_problems"
         SET "state" = 'new', "came_back" = true, "reopened_by_note" = true, "state_at" = (now() AT TIME ZONE 'utc'), "last_seen_at" = arrived.latest, "live_at" = NULL
       WHERE "id" = arrived.case_id;
    END IF;
    IF held."state" = 'fixed' OR held."reopened_by_note" THEN
      UPDATE "brick_report_notes" SET "reopened" = true WHERE "id" = ANY(arrived.notes) AND NOT "reopened";
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER "brick_report_notes_late_delivery" AFTER UPDATE ON "brick_report_notes"
    REFERENCING OLD TABLE AS older NEW TABLE AS newer FOR EACH STATEMENT EXECUTE FUNCTION "brick_report_late_delivery"();
-- A case that came back keeps the issue and release of the fix that did not hold, which the check above would accept again. Working on
-- therefore starts with no release. Fixed without Working on is only the case going back by itself: it is New because a report came back, and
-- no such report is left (the last one was taken back). A person's move there, which would keep the old fix as evidence, is refused.
CREATE FUNCTION "brick_report_case_needs_new_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."state" = 'working' THEN
    NEW."release" := NULL;
    NEW."live_at" := NULL;
  ELSIF OLD."state" <> 'working' AND (OLD."state" <> 'new' OR NOT OLD."reopened_by_note"
        OR EXISTS (SELECT 1 FROM "brick_report_notes" WHERE "problem_id" = NEW."id" AND "reopened" AND "taken_back_at" IS NULL)) THEN
    RAISE EXCEPTION 'A coded case is Fixed only after Working on';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "brick_report_case_needs_new_evidence" BEFORE UPDATE OF "state" ON "brick_report_problems"
    FOR EACH ROW WHEN (NEW."code" <> '' AND OLD."state" <> NEW."state" AND NEW."state" IN ('working', 'fixed'))
    EXECUTE FUNCTION "brick_report_case_needs_new_evidence"();
COMMIT;
RESET lock_timeout;
