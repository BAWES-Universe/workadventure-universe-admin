-- Discover listing core (10 Dec 2026): the "On Discover" setting of an item, a listing per published version, shelves and a log.
-- Additive only: no existing column changes (two indexes, one column with a constant default and one delete trigger that only fills that new column are added to `artifacts`), so an older Orbit running beside this one never meets any of it.

CREATE TABLE "discover_shelves" (
    "id" TEXT NOT NULL,
    "slug" VARCHAR(60) NOT NULL,
    "label_en" VARCHAR(80) NOT NULL,
    "label_ar" VARCHAR(80) NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "order" INTEGER NOT NULL DEFAULT 0,
    "artifacts_only" BOOLEAN NOT NULL DEFAULT false,
    "retired_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discover_shelves_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "discover_shelves_slug_key" ON "discover_shelves"("slug");

CREATE TABLE "discover_items" (
    "id" TEXT NOT NULL,
    "artifact_id" TEXT,
    "brick_template_id" TEXT,
    "on_discover" BOOLEAN NOT NULL DEFAULT false,
    "shelf_auto_id" TEXT,
    "maker_shelf_state" VARCHAR(12) NOT NULL DEFAULT 'unanswered',
    "maker_shelf_id" TEXT,
    "universe_hold" VARCHAR(40),
    "lock_state" VARCHAR(12) NOT NULL DEFAULT 'unlocked',
    "lock_shelf_id" TEXT,
    "locked_by_id" TEXT,
    "locked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discover_items_pkey" PRIMARY KEY ("id"),
    -- An item is exactly one thing: an artifact or a template
    CONSTRAINT "discover_items_one_subject" CHECK (("artifact_id" IS NULL) <> ("brick_template_id" IS NULL)),
    -- A choice names a shelf exactly when it is "shelf"
    CONSTRAINT "discover_items_maker_choice" CHECK (
      "maker_shelf_state" IN ('unanswered', 'shelf', 'none') AND (("maker_shelf_state" = 'shelf') = ("maker_shelf_id" IS NOT NULL))
    ),
    CONSTRAINT "discover_items_universe_hold" CHECK ("universe_hold" IS NULL OR "universe_hold" IN ('policy', 'does_not_load', 'cover_mismatch', 'details_missing')),
    CONSTRAINT "discover_items_lock_choice" CHECK (
      "lock_state" IN ('unlocked', 'shelf', 'none') AND (("lock_state" = 'shelf') = ("lock_shelf_id" IS NOT NULL))
    )
);

-- Universe's hold, remembered beyond its item (see the model): copies and same-content Bricks are held, and deleting the original frees nothing
CREATE TABLE "discover_holds" (
    "kind" VARCHAR(10) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "source_id" TEXT NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discover_holds_pkey" PRIMARY KEY ("kind", "key", "source_id"),
    CONSTRAINT "discover_holds_kind" CHECK ("kind" IN ('artifact', 'content')),
    CONSTRAINT "discover_holds_reason" CHECK ("reason" IN ('policy', 'does_not_load', 'cover_mismatch', 'details_missing'))
);

CREATE INDEX "discover_holds_source_id_idx" ON "discover_holds"("source_id");

-- Looking for the copies of a page and the Bricks with the same content (the only indexes on existing tables; building them locks writes for a moment)
-- IF NOT EXISTS (indexes and column): safe to run again by hand if a release is stopped half way. Release note: the file runs as one transaction, so the column, the backfill and the index builds hold a lock on `artifacts` for a few seconds (about 1 to 6 s) during which reads of it wait too, not only writes: release in a quiet window.
CREATE INDEX IF NOT EXISTS "artifacts_copied_from_id_idx" ON "artifacts"("copied_from_id");
CREATE INDEX IF NOT EXISTS "brick_template_versions_content_hash_idx" ON "brick_template_versions"("content_hash");

-- Every page a copy descends from, so a hold on any of them still reaches it when a page in between is gone. A constant default: no table rewrite.
ALTER TABLE "artifacts" ADD COLUMN IF NOT EXISTS "copy_ancestors" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Backfill, once: copies made before this release get their ancestors too (oldest first, nearest last; at most 101 kept, and 101 means "too deep",
-- which Discover holds). Only copies are touched, and only their new column, and only while it is still empty: run again by hand it changes
-- nothing a release or a copy has already filled (so ancestors kept after a middle page was deleted are never lost). Copies whose middle page was
-- already deleted before this release cannot be linked again. A page that was copied from is not changed. It holds a lock on artifacts for a few
-- seconds (about 3 s for 60,000 copies); reads of `artifacts` wait for it too. Copies made by an older Orbit during a rolling deploy keep an empty list and are followed through copied_from_id.
-- backfill:start
WITH RECURSIVE chain("artifact_id", "ancestor_id", "depth") AS (
  SELECT "id", "copied_from_id", 1 FROM "artifacts" WHERE "copied_from_id" IS NOT NULL
  UNION ALL
  SELECT c."artifact_id", a."copied_from_id", c."depth" + 1 FROM chain c JOIN "artifacts" a ON a."id" = c."ancestor_id" WHERE a."copied_from_id" IS NOT NULL AND c."depth" < 101
)
UPDATE "artifacts" t SET "copy_ancestors" = s."list"
FROM (SELECT "artifact_id", array_agg("ancestor_id" ORDER BY "depth" DESC) AS "list" FROM chain GROUP BY "artifact_id") s
WHERE t."id" = s."artifact_id" AND cardinality(t."copy_ancestors") = 0;
-- backfill:end
CREATE INDEX IF NOT EXISTS "artifacts_copy_ancestors_idx" ON "artifacts" USING GIN ("copy_ancestors");

-- Rolling deploy: an older Orbit that is still running copies and deletes pages without knowing about the column. When pages are deleted (by any
-- writer, any path), the copies made from them that have no list yet take the whole chain of the deleted page plus the page first, so a hold on an
-- earlier page still reaches them. One statement for all the rows of a delete (AFTER it, so a delete that cascades from a person or a Brick, which
-- removes copies in the same statement, is never in its way), and the pages deleted by the same statement are read from the statement's own
-- rows, so two copies in a row that go together lose nothing. A copy that already has a list is left alone. At most 101 entries are kept, nearest
-- last (101 means "too deep").
CREATE OR REPLACE FUNCTION "artifacts_keep_copy_ancestors"() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "artifacts" c WHERE c."copied_from_id" IN (SELECT o."id" FROM old_rows o) AND cardinality(c."copy_ancestors") = 0) THEN
    RETURN NULL;
  END IF;
  -- The deleted rows are copied once into a temporary table with a primary key and statistics, so every step of the walk is an index lookup whatever
  -- the planner would have guessed about the statement's own rows (a transition table has neither index nor statistics). Dropped at the end of the
  -- statement; it only exists when there is a copy to repair.
  DROP TABLE IF EXISTS pg_temp."artifacts_deleted_rows";
  CREATE TEMP TABLE "artifacts_deleted_rows" ON COMMIT DROP AS SELECT o."id", o."copied_from_id", o."copy_ancestors" FROM old_rows o;
  ALTER TABLE pg_temp."artifacts_deleted_rows" ADD PRIMARY KEY ("id");
  ANALYZE pg_temp."artifacts_deleted_rows";
  -- One walk for all the copies at once: each copy follows copied_from_id through the pages that exist and the ones this statement deleted (the
  -- first one is kept even if it is gone), nearest last, and stops at the first page that has a list of its own (that list already holds everything
  -- above it), at a page that is gone, at a page that copies nothing, or after 101 pages
  WITH RECURSIVE heirs AS (
    SELECT c."id", c."copied_from_id" FROM "artifacts" c
    WHERE c."copied_from_id" IN (SELECT o."id" FROM pg_temp."artifacts_deleted_rows" o) AND cardinality(c."copy_ancestors") = 0
  ), walk("heir_id", "cur", "depth", "chain", "finished") AS (
    SELECT h."id", h."copied_from_id", 1, ARRAY[h."copied_from_id"], false FROM heirs h
    UNION ALL
    SELECT w."heir_id",
      CASE WHEN g."go" THEN p."next" ELSE w."cur" END,
      CASE WHEN g."go" THEN w."depth" + 1 ELSE w."depth" END,
      CASE WHEN p."id" IS NOT NULL AND cardinality(p."anc") > 0 THEN p."anc" || w."chain"
           WHEN g."go" THEN ARRAY[p."next"] || w."chain"
           ELSE w."chain" END,
      NOT g."go"
    FROM walk w
    LEFT JOIN pg_temp."artifacts_deleted_rows" o ON o."id" = w."cur"
    LEFT JOIN "artifacts" a ON a."id" = w."cur"
    CROSS JOIN LATERAL (SELECT COALESCE(o."id", a."id") AS "id", COALESCE(o."copied_from_id", a."copied_from_id") AS "next", COALESCE(o."copy_ancestors", a."copy_ancestors") AS "anc") p
    CROSS JOIN LATERAL (SELECT (p."id" IS NOT NULL AND cardinality(p."anc") = 0 AND p."next" IS NOT NULL AND w."depth" < 101) AS "go") g
    WHERE NOT w."finished"
  )
  UPDATE "artifacts" c SET "copy_ancestors" = CASE WHEN cardinality(r."chain") > 101 THEN r."chain"[cardinality(r."chain") - 100 : cardinality(r."chain")] ELSE r."chain" END
  FROM (SELECT "heir_id", "chain" FROM walk WHERE "finished") r
  WHERE c."id" = r."heir_id" AND cardinality(c."copy_ancestors") = 0;
  DROP TABLE pg_temp."artifacts_deleted_rows";
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "artifacts_keep_copy_ancestors_trigger" ON "artifacts";
CREATE TRIGGER "artifacts_keep_copy_ancestors_trigger"
AFTER DELETE ON "artifacts"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "artifacts_keep_copy_ancestors"();

CREATE UNIQUE INDEX "discover_items_artifact_id_key" ON "discover_items"("artifact_id");
CREATE UNIQUE INDEX "discover_items_brick_template_id_key" ON "discover_items"("brick_template_id");

CREATE TABLE "discover_listings" (
    "id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "state" VARCHAR(20) NOT NULL,
    "reason_code" VARCHAR(40),
    "epoch" INTEGER NOT NULL DEFAULT 1,
    "shown_title" VARCHAR(200) NOT NULL,
    "held_reason" VARCHAR(40),
    "check_queued_at" TIMESTAMP(3),
    "listed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discover_listings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "discover_listings_state" CHECK ("state" IN ('checking', 'on_discover', 'needs_changes', 'cant_verify', 'off')),
    -- The fixed reasons of lib/discover-reasons.ts and nothing else: no sentence can be written into a status. A new reason is a new migration.
    CONSTRAINT "discover_listings_reason" CHECK ("reason_code" IS NULL OR "reason_code" IN (
      'policy', 'does_not_load', 'cover_mismatch', 'details_missing',
      'check_unavailable', 'coverage_missing', 'too_large',
      'owner_off', 'unpublished', 'access_narrowed', 'new_version', 'unavailable')),
    CONSTRAINT "discover_listings_held_reason" CHECK ("held_reason" IS NULL OR "held_reason" IN ('policy', 'does_not_load', 'cover_mismatch', 'details_missing'))
);

CREATE UNIQUE INDEX "discover_listings_item_id_version_number_key" ON "discover_listings"("item_id", "version_number");
CREATE INDEX "discover_listings_state_listed_at_idx" ON "discover_listings"("state", "listed_at");
CREATE INDEX "discover_listings_state_check_queued_at_idx" ON "discover_listings"("state", "check_queued_at");

CREATE TABLE "discover_events" (
    "id" TEXT NOT NULL,
    "item_id" TEXT,
    "listing_id" TEXT,
    "kind" VARCHAR(20) NOT NULL,
    "actor_id" TEXT,
    "data" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "discover_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "discover_events_item_id_created_at_idx" ON "discover_events"("item_id", "created_at");

ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_artifact_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "artifacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_brick_template_id_fkey" FOREIGN KEY ("brick_template_id") REFERENCES "brick_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_shelf_auto_id_fkey" FOREIGN KEY ("shelf_auto_id") REFERENCES "discover_shelves"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_maker_shelf_id_fkey" FOREIGN KEY ("maker_shelf_id") REFERENCES "discover_shelves"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_lock_shelf_id_fkey" FOREIGN KEY ("lock_shelf_id") REFERENCES "discover_shelves"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "discover_items" ADD CONSTRAINT "discover_items_locked_by_id_fkey" FOREIGN KEY ("locked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "discover_listings" ADD CONSTRAINT "discover_listings_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "discover_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The two shelves the first catalogue has: Games (playable games only, never templates for making games) and Other
INSERT INTO "discover_shelves" ("id", "slug", "label_en", "label_ar", "aliases", "order", "artifacts_only", "updated_at") VALUES
  (gen_random_uuid()::text, 'games', 'Games', 'ألعاب', ARRAY['game', 'play', 'العاب', 'لعبة']::TEXT[], 0, true, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'other', 'Other', 'أخرى', ARRAY['misc', 'اخرى']::TEXT[], 1, false, (now() AT TIME ZONE 'UTC'));
