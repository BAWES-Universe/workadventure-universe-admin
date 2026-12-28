-- What the daily publishing record needs to tell new work from old (lib/daily-publishing). Columns and one empty table, so the
-- tables are held for a moment: what belongs in them for rows made before is filled a person at a time by the running app
-- (lib/daily-publishing/reconcile.ts).
-- work_id: the version row this work first appeared in, on a restore or a copy of one's own page. Null: not looked at yet, or
--          this row itself. The record keeps it too, so deleting a page does not make its work new again.
-- personal_waits, team_waits: a publication whose credit waits until it can be told whether it repeats earlier work.
-- daily_work_ties: which work a deleted version was.
-- shown_before: people could already see this row's work before it: a link that showed every change.
--
-- One statement, all or nothing, and it never waits long for a lock: a wait holds up everyone behind it, so it gives up
-- after two seconds, lets them through and tries again.
DO $$
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      SET LOCAL lock_timeout = '2s';
      ALTER TABLE "artifact_versions" ADD COLUMN "work_id" TEXT, ADD COLUMN "shown_before" BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE "daily_publications" ADD COLUMN "work_id" TEXT,
        ADD COLUMN "personal_waits" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
        ADD COLUMN "team_waits" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
      -- The same identity on each team Library revision, so it outlives the page it came from
      ALTER TABLE "library_item_versions" ADD COLUMN "work_id" TEXT;
      CREATE TABLE "daily_work_ties" (
        "user_id" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "work_id" TEXT NOT NULL,
        CONSTRAINT "daily_work_ties_pkey" PRIMARY KEY ("user_id", "name"),
        CONSTRAINT "daily_work_ties_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "daily_publishers"("user_id") ON DELETE CASCADE ON UPDATE CASCADE
      );
      CREATE INDEX "daily_work_ties_user_id_work_id_idx" ON "daily_work_ties"("user_id", "work_id");
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      PERFORM pg_sleep(1);
    END;
  END LOOP;
  RAISE EXCEPTION 'the tables stayed busy: run the migrations again';
END $$;
