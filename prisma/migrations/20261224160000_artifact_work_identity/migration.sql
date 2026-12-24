-- What the daily publishing record needs to tell new work from old (lib/daily-publishing):
-- work_id: the version row this work first appeared in, on a restore or a copy of one's own page. Null: this row itself.
--          The record keeps it too, so deleting a page does not make its work new again.
-- shown_before: people could already see this row's work before it: a link that showed every change.
ALTER TABLE "artifact_versions" ADD COLUMN "work_id" TEXT, ADD COLUMN "shown_before" BOOLEAN NOT NULL DEFAULT false;
-- Nothing has written the record before this release, so it has no rows to fill
ALTER TABLE "daily_publications" ADD COLUMN "work_id" TEXT;
-- The same identity on each team Library revision, so it outlives the page it came from
ALTER TABLE "library_item_versions" ADD COLUMN "work_id" TEXT;
CREATE INDEX "daily_publications_user_id_work_id_idx" ON "daily_publications"("user_id", "work_id");

-- Restores and copies of one's own page made before this column: their summary is the only record of where they came from
WITH RECURSIVE "came_from" AS (
  SELECT v."id", s."id" AS "from_id"
  FROM "artifact_versions" v
  JOIN "artifact_versions" s ON s."artifact_id" = v."artifact_id" AND s."number" < v."number"
    AND s."number" = substring(v."summary" from '^Restored version ([1-9][0-9]{0,8})$')::int
  WHERE v."summary" ~ '^Restored version [1-9][0-9]{0,8}$'
  UNION ALL
  SELECT v."id", s."id"
  FROM "artifact_versions" v
  JOIN "artifacts" c ON c."id" = v."artifact_id"
  JOIN "artifacts" o ON o."id" = c."copied_from_id" AND o."owner_id" = c."owner_id"
  JOIN "artifact_versions" s ON s."artifact_id" = o."id"
    AND s."number" = substring(v."summary" from '^Copy of version ([1-9][0-9]{0,8})$')::int
  WHERE v."number" = 1 AND v."summary" ~ '^Copy of version [1-9][0-9]{0,8}$'
), "walk" AS (
  SELECT "id", "from_id" FROM "came_from"
  UNION ALL
  SELECT w."id", f."from_id" FROM "walk" w JOIN "came_from" f ON f."id" = w."from_id"
)
UPDATE "artifact_versions" v SET "work_id" = w."from_id"
FROM "walk" w
WHERE w."id" = v."id" AND NOT EXISTS (SELECT 1 FROM "came_from" f WHERE f."id" = w."from_id");

UPDATE "library_item_versions" l SET "work_id" = COALESCE(s."work_id", s."id")
FROM "library_items" i, "artifact_versions" s
WHERE i."id" = l."item_id" AND s."artifact_id" = i."source_artifact_id" AND s."number" = l."source_version";

-- What people could already see at this release stays seen, for every row holding the same work: published, on a link that
-- still shows every change, or in a team Library. Marked on the rows, so deleting one page later does not make a copy new
UPDATE "artifact_versions" v SET "shown_before" = true
WHERE COALESCE(v."work_id", v."id") IN (
  SELECT COALESCE(s."work_id", s."id")
  FROM "artifact_versions" s
  JOIN "artifacts" a ON a."id" = s."artifact_id"
  WHERE s."published_at" IS NOT NULL
     OR (a."open_scope" = 'link' AND a."follows_latest" AND a."published_version" IS NULL)
  UNION
  SELECT "work_id" FROM "library_item_versions" WHERE "work_id" IS NOT NULL
);
