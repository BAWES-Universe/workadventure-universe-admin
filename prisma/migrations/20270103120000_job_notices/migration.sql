-- A committed change and the order of its push are one write, including on a second Orbit process.
-- No historical completions. Nothing about the person or job contents is copied from either source.
CREATE TABLE "job_notices" (
  "source" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL DEFAULT 1,
  "changed_at" TIMESTAMP(3) NOT NULL,
  "due_at" TIMESTAMP(3),
  "claim" TEXT,
  "lease_until" TIMESTAMP(3),
  "retry_only" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "accepted_by" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  CONSTRAINT "job_notices_pkey" PRIMARY KEY ("source", "id")
);
CREATE INDEX "job_notices_due_at_idx" ON "job_notices" ("due_at");

-- Never depend on a process surviving the job commit to call the sender. The sender reads only the latest job.
-- A new change overtaking a send leaves its claim in place, so two versions never start sending side by side.
CREATE FUNCTION "remember_job_notice"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed TIMESTAMP(3) := clock_timestamp() AT TIME ZONE 'UTC';
  due TIMESTAMP(3) := changed;
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM "job_notices" WHERE "source" = TG_TABLE_NAME AND "id" = OLD.id;
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'computer_jobs' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.status IN ('done', 'failed', 'stopped') THEN RETURN NULL; END IF;
      IF OLD.status = NEW.status AND
         (NEW.status <> 'running' OR (OLD.step_done, OLD.step_total) IS NOT DISTINCT FROM (NEW.step_done, NEW.step_total))
      THEN RETURN NULL; END IF;
    END IF;
    -- Invalidate queued work on a pause, cancellation, or return of control. No progress over a handover.
    IF NEW.status NOT IN ('running', 'waiting', 'done') OR NEW.started_at IS NULL
       OR (NEW.status = 'running' AND NEW.handover_seq > 0)
    THEN
      UPDATE "job_notices" SET "sequence" = "sequence" + 1, "due_at" = NULL, "retry_only" = '{}', "accepted_by" = '{}'
        WHERE "source" = TG_TABLE_NAME AND "id" = NEW.id AND "due_at" IS NOT NULL;
      RETURN NULL;
    END IF;
  ELSE
    -- A finished run may mean "waiting", never "the goal is done". Recheck its kind, revision
    -- and latest run after the enclosing transaction commits. Reminders cannot notify here.
    IF NEW.state <> 'done' OR NEW.outcome IS DISTINCT FROM 'waiting' OR NEW.item_reminder THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND OLD.state = 'done' THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT FROM brick_items WHERE id = NEW.item_id AND kind = 'goal') THEN RETURN NULL; END IF;
  END IF;

  INSERT INTO "job_notices" ("source", "id", "changed_at", "due_at")
    VALUES (TG_TABLE_NAME, NEW.id, changed, due)
    ON CONFLICT ("source", "id") DO UPDATE
      SET "sequence" = "job_notices"."sequence" + 1, "changed_at" = changed, "due_at" = due, "retry_only" = '{}', "accepted_by" = '{}';
  RETURN NULL;
END;
$$;

CREATE TRIGGER "computer_job_notice" AFTER INSERT OR DELETE OR UPDATE OF status, step_done, step_total
  ON "computer_jobs" FOR EACH ROW EXECUTE FUNCTION "remember_job_notice"();
CREATE TRIGGER "goal_run_notice" AFTER INSERT OR DELETE OR UPDATE OF state, outcome
  ON "brick_item_runs" FOR EACH ROW EXECUTE FUNCTION "remember_job_notice"();
