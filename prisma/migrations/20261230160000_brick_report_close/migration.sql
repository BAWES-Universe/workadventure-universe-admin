SET lock_timeout = '5s';
BEGIN;
-- How a problem is closed, who is on it, a level set by hand, and grouping one problem into another. All new columns are empty on an
-- older Orbit's writes, so both run on this database during a rollout.
ALTER TABLE "brick_report_problems"
    ADD COLUMN "same_as_id" TEXT,
    ADD COLUMN "level_by_hand" VARCHAR(10),
    ADD COLUMN "level_by_hand_id" TEXT,
    ADD COLUMN "on_it_id" TEXT,
    ADD COLUMN "on_it_since" TIMESTAMP(3),
    ADD COLUMN "closed_by_id" TEXT,
    ADD COLUMN "closed_at" TIMESTAMP(3),
    ADD COLUMN "fix_kind" VARCHAR(10),
    ADD COLUMN "done" VARCHAR(200),
    ADD COLUMN "ignored_level" VARCHAR(10),
    ADD COLUMN "high_told_at" TIMESTAMP(3),
    ADD COLUMN "back_told_at" TIMESTAMP(3);
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_same_as_id_fkey"
    FOREIGN KEY ("same_as_id") REFERENCES "brick_report_problems"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_not_same_as_itself" CHECK ("same_as_id" <> "id");
CREATE INDEX "brick_report_problems_same_as_id_idx" ON "brick_report_problems" ("same_as_id");
-- What can't wait, for one person: unsaved | lost | private | charged | unasked
ALTER TABLE "brick_report_notes" ADD COLUMN "fact" VARCHAR(10);
-- Every "Group them" and "Not the same" is kept and counted; a "Not the same" is not asked again
CREATE TABLE "brick_report_pairs" (
    "id" TEXT PRIMARY KEY,
    "problem_id" TEXT NOT NULL REFERENCES "brick_report_problems"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "other_id" TEXT NOT NULL REFERENCES "brick_report_problems"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "same" BOOLEAN NOT NULL,
    "by_id" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "brick_report_pairs_problem_id_idx" ON "brick_report_pairs" ("problem_id");
CREATE INDEX "brick_report_pairs_other_id_idx" ON "brick_report_pairs" ("other_id");
-- The game release that last asked for notices ('live'): what "live" means when an admin marks a game fix. And when each
-- release first asked ('first:<release>'), which cannot be worked out later
CREATE TABLE "brick_report_game" (
    "id" VARCHAR(48) PRIMARY KEY,
    "release" TEXT NOT NULL,
    "seen_at" TIMESTAMP(3) NOT NULL
);
-- Today's fixes were fixes of a game release; a closed problem keeps the date it closed
UPDATE "brick_report_problems" SET "fix_kind" = 'game' WHERE "state" = 'fixed' AND "release" IS NOT NULL;
UPDATE "brick_report_problems" SET "closed_at" = COALESCE("state_at", "last_seen_at") WHERE "state" IN ('fixed', 'not_a_problem');
-- Working on still needs its issue. Fixed needs a release, or says a setting fixed it
ALTER TABLE "brick_report_problems" DROP CONSTRAINT "brick_report_problems_fixed_needs_evidence";
ALTER TABLE "brick_report_problems" ADD CONSTRAINT "brick_report_problems_fixed_needs_evidence"
    CHECK ("code" = '' OR (("state" <> 'working' OR "issue" IS NOT NULL) AND ("state" <> 'fixed' OR "release" IS NOT NULL OR COALESCE("fix_kind", '') = 'setting')));
-- A move to Fixed by this Orbit always writes a new closed_at, with or without Working on first. An older Orbit writes none, so its move
-- from anywhere but Working on, which would keep an old fix as evidence, is still refused.
CREATE OR REPLACE FUNCTION "brick_report_case_needs_new_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."state" = 'working' THEN
    NEW."release" := NULL;
    NEW."live_at" := NULL;
    NEW."fix_kind" := NULL;
  ELSIF OLD."state" <> 'working' AND NEW."closed_at" IS NOT DISTINCT FROM OLD."closed_at" AND (OLD."state" <> 'new' OR NOT OLD."reopened_by_note"
        OR EXISTS (SELECT 1 FROM "brick_report_notes" WHERE "problem_id" = NEW."id" AND "reopened" AND "taken_back_at" IS NULL)) THEN
    RAISE EXCEPTION 'A coded case is Fixed only after Working on';
  END IF;
  RETURN NEW;
END $$;
-- Whether a report from this game version can be one from after the fix: any, unless a named game release fixed it and the version is older.
-- A release with no kind is one an older Orbit marked, which is the game's
CREATE FUNCTION "brick_report_has_fix"(fix_kind TEXT, release TEXT, version TEXT) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN COALESCE(fix_kind, 'game') = 'game' AND version ~ '^v?[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$' AND release ~ '^v?[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$'
              THEN string_to_array(ltrim(version, 'v'), '.')::int[] >= string_to_array(ltrim(release, 'v'), '.')::int[]
              ELSE TRUE END
$$;
-- A report that arrives after a fix brings its problem back only once that fix is out: a fix still waiting for its release is not
-- undone by the version people still run. A report grouped into another problem counts there. A problem closed for being quiet is New
-- again. A fix from before this change with no release brings it back as it always did.
CREATE OR REPLACE FUNCTION "brick_report_late_delivery"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  arrived RECORD;
  held RECORD;
BEGIN
  FOR arrived IN
    SELECT COALESCE(p."same_as_id", p."id") AS case_id, array_agg(n."id") AS notes, max(n."created_at") AS latest,
           array_agg(n."context"->>'gameVersion') AS versions
      FROM newer n JOIN older o ON o."id" = n."id" JOIN "brick_report_problems" p ON p."id" = n."problem_id"
     WHERE o."delivered_at" IS NULL AND n."delivered_at" IS NOT NULL AND n."taken_back_at" IS NULL
     GROUP BY 1 ORDER BY 1
  LOOP
    SELECT "state", "reopened_by_note", "fix_kind", "release", "live_at" INTO held FROM "brick_report_problems" WHERE "id" = arrived.case_id FOR NO KEY UPDATE;
    IF held."state" = 'fixed' AND ((held."fix_kind" IS NULL AND held."release" IS NULL) OR held."fix_kind" = 'setting' OR (held."live_at" IS NOT NULL AND EXISTS (
          SELECT 1 FROM unnest(arrived.versions) AS v(version) WHERE "brick_report_has_fix"(held."fix_kind", held."release", v.version)))) THEN
      UPDATE "brick_report_problems"
         SET "state" = 'new', "came_back" = true, "reopened_by_note" = true, "state_at" = (now() AT TIME ZONE 'utc'), "last_seen_at" = arrived.latest, "live_at" = NULL
       WHERE "id" = arrived.case_id;
      UPDATE "brick_report_notes" SET "reopened" = true
       WHERE "id" = ANY(arrived.notes) AND NOT "reopened" AND "brick_report_has_fix"(held."fix_kind", held."release", "context"->>'gameVersion');
    ELSIF held."state" = 'quiet' THEN
      UPDATE "brick_report_problems" SET "state" = 'new', "state_at" = (now() AT TIME ZONE 'utc'), "last_seen_at" = arrived.latest WHERE "id" = arrived.case_id;
    ELSIF held."reopened_by_note" AND held."state" <> 'fixed' THEN
      -- A report from before the fix never holds the problem open: taking back the ones from after it makes it Fixed again
      UPDATE "brick_report_notes" SET "reopened" = true
       WHERE "id" = ANY(arrived.notes) AND NOT "reopened" AND "brick_report_has_fix"(held."fix_kind", held."release", "context"->>'gameVersion');
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
-- Two writes of an older Orbit still running during a rollout. It writes New itself after the rule above held a fix that is not out:
-- that write then changes only when the problem was last seen
CREATE FUNCTION "brick_report_unreleased_fix_holds"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."state" := OLD."state";
  NEW."came_back" := OLD."came_back";
  NEW."reopened_by_note" := OLD."reopened_by_note";
  NEW."state_at" := OLD."state_at";
  UPDATE "brick_report_notes" SET "reopened" = false WHERE "problem_id" = NEW."id" AND "reopened";
  RETURN NEW;
END $$;
CREATE TRIGGER "brick_report_unreleased_fix_holds" BEFORE UPDATE OF "state" ON "brick_report_problems"
    FOR EACH ROW WHEN (OLD."state" = 'fixed' AND NEW."state" = 'new' AND NEW."came_back" AND OLD."live_at" IS NULL
        AND (OLD."fix_kind" IN ('game', 'orbit') OR (OLD."fix_kind" IS NULL AND OLD."release" IS NOT NULL)) AND NEW."closed_at" IS NOT DISTINCT FROM OLD."closed_at")
    EXECUTE FUNCTION "brick_report_unreleased_fix_holds"();
-- It counts only a problem's own reports before putting it back to Fixed: a report grouped into it may still hold it New. The
-- withdrawal itself goes through
CREATE FUNCTION "brick_report_grouped_report_holds"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "brick_report_problems" m JOIN "brick_report_notes" n ON n."problem_id" = m."id"
             WHERE m."same_as_id" = OLD."id" AND n."reopened" AND n."taken_back_at" IS NULL) THEN
    NEW."state" := OLD."state";
    NEW."came_back" := OLD."came_back";
    NEW."reopened_by_note" := OLD."reopened_by_note";
    NEW."state_at" := OLD."state_at";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "brick_report_grouped_report_holds" BEFORE UPDATE OF "state" ON "brick_report_problems"
    FOR EACH ROW WHEN (OLD."state" = 'new' AND OLD."reopened_by_note" AND NEW."state" = 'fixed' AND NEW."closed_at" IS NOT DISTINCT FROM OLD."closed_at")
    EXECUTE FUNCTION "brick_report_grouped_report_holds"();
-- And it counts only a problem's own reports before deleting it: one that others are grouped into stays while they have reports
CREATE FUNCTION "brick_report_grouped_root_stays"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "brick_report_problems" m JOIN "brick_report_notes" n ON n."problem_id" = m."id"
             WHERE m."same_as_id" = OLD."id" AND n."taken_back_at" IS NULL) THEN
    RETURN NULL;
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER "brick_report_grouped_root_stays" BEFORE DELETE ON "brick_report_problems"
    FOR EACH ROW EXECUTE FUNCTION "brick_report_grouped_root_stays"();
COMMIT;
RESET lock_timeout;
