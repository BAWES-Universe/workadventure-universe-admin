-- Private saves, reports and measurements. Every DDL statement is bounded.
SET lock_timeout = '5s';

CREATE TABLE "artifact_stars" (
    "user_id" TEXT NOT NULL,
    "artifact_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "artifact_stars_pkey" PRIMARY KEY ("user_id", "artifact_id")
);
CREATE INDEX "artifact_stars_user_id_created_at_artifact_id_idx" ON "artifact_stars" ("user_id", "created_at", "artifact_id");
CREATE INDEX "artifact_stars_artifact_id_idx" ON "artifact_stars" ("artifact_id");

-- The insert takes key-share locks on the user and artifact until the statement
-- commits. A hard delete removes saves, while narrowing access just hides them.
CREATE FUNCTION "discover_forget_stars"() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    DELETE FROM "artifact_stars" WHERE "user_id" = OLD."id";
  ELSE
    DELETE FROM "artifact_stars" WHERE "artifact_id" = OLD."id";
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER "discover_delete_account_stars" AFTER DELETE ON "users"
  FOR EACH ROW EXECUTE FUNCTION "discover_forget_stars"();
CREATE TRIGGER "discover_delete_artifact_stars" AFTER DELETE ON "artifacts"
  FOR EACH ROW EXECUTE FUNCTION "discover_forget_stars"();

-- Private case history survives removal of the listing, like discover_events.
-- review is reserved for the owner of a hold that did not originate in a report.
CREATE TABLE "discover_cases" (
    "number" SERIAL PRIMARY KEY,
    "item_id" TEXT NOT NULL,
    "listing_id" TEXT NOT NULL,
    "reporter_id" TEXT,
    "reason" VARCHAR(20) NOT NULL,
    "text" VARCHAR(300),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "next_alert_at" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "held_at" TIMESTAMP(3),
    "review_at" TIMESTAMP(3),
    "acknowledged_at" TIMESTAMP(3),
    "handled_by" TEXT,
    "closed_at" TIMESTAMP(3),
    CONSTRAINT "discover_cases_reason_check" CHECK (
        ("reporter_id" IS NOT NULL AND "reason" IN ('scam', 'harassment', 'sexual_violent', 'copyright', 'other'))
        OR ("reporter_id" IS NULL AND "reason" = 'review' AND "text" IS NULL)
    )
);
CREATE INDEX "discover_cases_next_alert_at_number_idx" ON "discover_cases" ("next_alert_at", "number");
CREATE INDEX "discover_cases_item_id_held_at_idx" ON "discover_cases" ("item_id", "held_at");
CREATE INDEX "discover_cases_closed_at_number_idx" ON "discover_cases" ("closed_at", "number");

-- Extend the action vocabulary only. Existing rows already satisfy this superset.
ALTER TABLE "artifact_facts" DROP CONSTRAINT "artifact_facts_action",
    ADD CONSTRAINT "artifact_facts_action" CHECK ("action" IN
        ('open', 'share', 'publish', 'unpublish', 'copy', 'star', 'template_star', 'template_use',
         'impression', 'template_impression', 'discover_open', 'template_open')) NOT VALID;
ALTER TABLE "artifact_facts" VALIDATE CONSTRAINT "artifact_facts_action";

RESET lock_timeout;
