-- What the daily publishing record needs to tell new work from old (lib/daily-publishing):
-- restored_from: the version a restore copied, so both count as one piece of work.
-- shown_before: people could already see this work before this row: a link that showed every change, or a copy of one's own page that had.
ALTER TABLE "artifact_versions" ADD COLUMN "restored_from" INTEGER, ADD COLUMN "shown_before" BOOLEAN NOT NULL DEFAULT false;

-- Restores made before this column: their summary is the only record of where they came from
UPDATE "artifact_versions" SET "restored_from" = substring("summary" from '^Restored version ([1-9][0-9]{0,8})$')::int
WHERE "summary" ~ '^Restored version [1-9][0-9]{0,8}$';
