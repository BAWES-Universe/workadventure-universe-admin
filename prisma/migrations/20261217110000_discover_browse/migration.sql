-- Private saves, reports and measurements. Every DDL statement is bounded.
-- The artifact_facts action list changes in the next two migrations, so no lock taken here is held through a table scan.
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
    -- When an alert for this case was last sent: a listing sends one alert for all its open cases in an escalation interval.
    "alerted_at" TIMESTAMP(3),
    "held_at" TIMESTAMP(3),
    -- Which hold the case is about (see holdRevision in lib/discover.ts): a number that only goes up for the item's own hold, or "via:" and the
    -- sources (all of them: no length limit, the whole revision is compared) for a hold that reaches it. A case of a hold that was lifted or replaced is not about the hold there is now.
    "held_rev" TEXT,
    -- The listing an appeal (a request for a review) is about, when it is not the listing the case was opened for: a new version has another listing,
    -- and the appeal reopens the old case. listing_id stays the original report's listing; Hold and Release, and the audit lines they write, use
    -- COALESCE(review_listing_id, listing_id). Null for a case that was never reopened by an appeal.
    "review_listing_id" TEXT,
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
CREATE INDEX "discover_cases_listing_id_idx" ON "discover_cases" ("listing_id");
-- One open report per person and listing, whatever the application does. A closed case frees the slot.
CREATE UNIQUE INDEX "discover_cases_open_reporter_listing_key" ON "discover_cases" ("reporter_id", "listing_id")
    WHERE "closed_at" IS NULL AND "reporter_id" IS NOT NULL;
-- The per-person daily limit counts a reporter's recent cases.
CREATE INDEX "discover_cases_reporter_id_created_at_idx" ON "discover_cases" ("reporter_id", "created_at");

RESET lock_timeout;
