-- Additive. Old Orbit processes keep recording and erasing facts unchanged.
-- Same lock budget as 20261217010000_artifact_facts.
SET lock_timeout = '5s';

CREATE TABLE "artifact_open_reports" (
    "artifact_id" TEXT PRIMARY KEY REFERENCES "artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "zone" TEXT NOT NULL,
    "until_day" DATE NOT NULL,
    "report" JSONB NOT NULL
);

CREATE TABLE "artifact_open_days" (
    "artifact_id" TEXT NOT NULL REFERENCES "artifact_open_reports"("artifact_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "day" DATE NOT NULL,
    "game" INTEGER NOT NULL,
    "public" INTEGER NOT NULL,
    "capped" BOOLEAN NOT NULL,
    PRIMARY KEY ("artifact_id", "day")
);

-- Erasure must invalidate the report in the very transaction that erases the facts.
-- The matching sweep takes the same lock BEFORE reading. This also covers the first
-- backfill, when there's no report row to lock yet. Ordinary unrendered expiry is free.
CREATE FUNCTION invalidate_erased_open_reports() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE app TEXT;
BEGIN
    FOR app IN SELECT DISTINCT artifact_id FROM removed_facts
               WHERE action = 'open' AND verified_rendered_at IS NOT NULL ORDER BY artifact_id LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('open-report:' || app, 0));
        -- Preserve the fact that counting was capped, even after a raw minute expired.
        -- No stale number survives. A missing answer is rebuilt on the next sweep.
        UPDATE artifact_open_reports SET report = 'null'::jsonb, until_day = DATE '0001-01-01' WHERE artifact_id = app;
        DELETE FROM artifact_open_days WHERE artifact_id = app AND NOT capped;
        UPDATE artifact_open_days SET game = 0, public = 0 WHERE artifact_id = app AND capped;
    END LOOP;
    RETURN NULL;
END $$;

CREATE TRIGGER erased_open_reports AFTER DELETE ON artifact_facts
REFERENCING OLD TABLE AS removed_facts FOR EACH STATEMENT EXECUTE FUNCTION invalidate_erased_open_reports();

RESET lock_timeout;
