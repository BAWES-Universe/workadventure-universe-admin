-- Discover listing core (10 Dec 2026): the "On Discover" setting of an item, a listing per published version, shelves and a log.
-- Additive only: no existing column changes (two indexes, one column with a constant default, one delete trigger that only fills that new column and one insert trigger that only refuses a copy of a page that is gone are added to `artifacts`), so an older Orbit running beside this one never meets any of it.

-- Every statement that needs a lock on `artifacts` or another table that is in use (the foreign keys, the indexes, the column, the trigger) gives up
-- after 5 seconds instead of queueing behind a long transaction of an older Orbit that is still serving (and everything after it behind us): the
-- migration fails cleanly, `prisma migrate resolve --rolled-back 20261211100000_discover_listing_core` and deploy again (docs/PRISMA-DEPLOYMENT.md).
-- The whole file is one transaction, so a statement that gives up undoes everything before it and nothing is left half done. The backfill is outside
-- the limit: a wait on a row it updates is not a reason to fail. The limit is cleared after the last foreign key at the end of the file.
SET lock_timeout = '5s';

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

RESET lock_timeout;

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
SET lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS "artifacts_copy_ancestors_idx" ON "artifacts" USING GIN ("copy_ancestors");

-- Rolling deploy: an older Orbit that is still running copies and deletes pages without knowing about the column. When pages are deleted (by any
-- writer, any path), the copies made from them that have no list yet take the whole chain of the deleted page plus the page first, so a hold on an
-- earlier page still reaches them. One statement for all the rows of a delete (AFTER it, so a delete that cascades from a person or a Brick, which
-- removes copies in the same statement, is never in its way), and the pages deleted by the same statement are read from the statement's own
-- rows, so two copies in a row that go together lose nothing. A copy that already has a list is left alone. At most 101 entries are kept, nearest
-- last (101 means "too deep").
-- enable_seqscan is off inside the function: every statement of it has an index path (primary key or copied_from_id), and a plan cached while the
-- table was empty (after a bulk load in the same session) would otherwise stay a sequential scan for every copy (Opus L25)
CREATE OR REPLACE FUNCTION "artifacts_keep_copy_ancestors"() RETURNS trigger SET enable_seqscan = off AS $$
DECLARE
  deleted_ids TEXT[];
  deleted JSONB;
  seen JSONB := '{}'::JSONB;
  seen_count INT := 0;
  walked JSONB := '{}'::JSONB;
  walked_count INT := 0;
  start_id TEXT;
  lists JSONB;
  hit JSONB;
  live RECORD;
  chunk RECORD;
  heir_ids TEXT[];
  has_heirs BOOLEAN;
  all_heirs TEXT[];
  all_starts TEXT[];
  pos INT;
  chains TEXT[];
  stops TEXT[];
  chain TEXT[];
  anc TEXT[];
  cur TEXT;
  nxt TEXT;
  stop_id TEXT;
  steps INT;
  n INT;
  i INT;
BEGIN
  -- The deleted rows of this statement as an array of ids (one index probe each, whatever the planner thinks of the statement's own rows)
  SELECT array_agg(o."id") INTO deleted_ids FROM old_rows o;
  -- The two statements that take the whole array of deleted ids run as one-shot statements too (see the round query below): a plan cached after
  -- a few runs, while the table is small, treats the array as unknown and does not use the index on copied_from_id for it
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM "artifacts" c WHERE c."copied_from_id" = ANY($1) AND cardinality(c."copy_ancestors") = 0)' INTO has_heirs USING deleted_ids;
  IF NOT has_heirs THEN
    RETURN NULL;
  END IF;
  -- ...and as a small map in memory (id -> where it was copied from, and whether it has a list of its own), so a page deleted by this same
  -- statement is found without any query. The lists themselves are never all in memory: see below. No temporary table, no plan that depends on
  -- statistics: the rest is single-row lookups and updates by primary key.
  SELECT jsonb_object_agg(o."id", jsonb_build_object('f', o."copied_from_id", 'n', cardinality(o."copy_ancestors") > 0)) INTO deleted FROM old_rows o;
  -- The copies that need a list, found ONCE (their ids and where each was copied from: a few megabytes even for 100,000 of them), then handled
  -- 2,000 at a time. Looking for them again after each round would probe every deleted id again each time.
  EXECUTE 'SELECT array_agg(c."id"), array_agg(c."copied_from_id") FROM "artifacts" c WHERE c."copied_from_id" = ANY($1) AND cardinality(c."copy_ancestors") = 0' INTO all_heirs, all_starts USING deleted_ids;
  FOR pos IN 1..COALESCE(cardinality(all_heirs), 0) BY 2000 LOOP
    heir_ids := all_heirs[pos : pos + 1999];
    stops := all_starts[pos : pos + 1999];
    n := cardinality(heir_ids);
    -- stops[i] first holds where the walk of copy i starts; it ends up as the deleted page whose list the copy takes (or null)
    chains := ARRAY[]::TEXT[];
    FOR i IN 1..n LOOP
      -- Made by an older Orbit: follow copied_from_id through the pages that exist and the ones this statement deleted (the first one is kept even
      -- if it is gone), nearest last, and stop at the first page that has a list of its own (that list already holds everything above it), at a
      -- page that is gone, at a page that copies nothing, or after 101 pages
      chain := ARRAY[]::TEXT[];
      stop_id := NULL;
      cur := stops[i];
      start_id := cur;
      steps := 0;
      -- Copies of the same page walk the same way: the result for a page is remembered (a few hundred at most) and taken as it is
      hit := walked -> start_id;
      IF hit IS NOT NULL THEN
        chains := chains || (hit ->> 'c');
        stops[i] := hit ->> 's';
        CONTINUE;
      END IF;
      WHILE cur IS NOT NULL AND steps < 101 LOOP
        steps := steps + 1;
        chain := ARRAY[cur] || chain;
        hit := deleted -> cur;
        IF hit IS NOT NULL THEN
          IF (hit ->> 'n')::BOOLEAN THEN
            stop_id := cur;
            EXIT;
          END IF;
          nxt := hit ->> 'f';
        ELSE
          hit := seen -> cur;
          IF hit IS NULL THEN
            SELECT a."copied_from_id", a."copy_ancestors" INTO live FROM "artifacts" a WHERE a."id" = cur;
            IF NOT FOUND THEN EXIT; END IF;
            hit := jsonb_build_object('f', live."copied_from_id", 'a', to_jsonb(live."copy_ancestors"));
            -- Pages walked before are remembered (a few hundred at most), so many copies under the same pages cost one lookup per page
            IF seen_count < 500 THEN
              seen := seen || jsonb_build_object(cur, hit);
              seen_count := seen_count + 1;
            END IF;
          END IF;
          anc := ARRAY(SELECT t."e" FROM jsonb_array_elements_text(hit -> 'a') WITH ORDINALITY AS t("e", "ord") ORDER BY t."ord");
          IF cardinality(anc) > 0 THEN
            chain := anc || chain;
            EXIT;
          END IF;
          nxt := hit ->> 'f';
        END IF;
        cur := nxt;
      END LOOP;
      -- The chain of this copy, as text (joined by the unit separator, which no id contains), and the deleted page whose list goes in front of it
      chains := chains || array_to_string(chain, chr(31));
      IF walked_count < 500 THEN
        walked := walked || jsonb_build_object(start_id, jsonb_build_object('c', array_to_string(chain, chr(31)), 's', stop_id));
        walked_count := walked_count + 1;
      END IF;
      stops[i] := stop_id;
    END LOOP;
    -- The lists of the deleted pages the walks stopped at: only these, so memory holds at most 2,000 lists at a time
    -- Run as a one-shot statement: a plan cached after a few runs treats the array as unknown and checks every row against all 2,000 ids one by one
    -- (200 s instead of 20 s for 110,000 copies); here the array is a constant, so it is hashed (PostgreSQL 14 or later)
    EXECUTE 'SELECT jsonb_object_agg(o."id", to_jsonb(o."copy_ancestors")) FROM old_rows o WHERE o."id" = ANY($1)' INTO lists USING stops;
    FOR i IN 1..n LOOP
      chain := string_to_array(chains[i], chr(31));
      IF stops[i] IS NOT NULL THEN
        chain := ARRAY(SELECT t."e" FROM jsonb_array_elements_text(lists -> stops[i]) WITH ORDINALITY AS t("e", "ord") ORDER BY t."ord") || chain;
      END IF;
      IF cardinality(chain) > 101 THEN
        chain := chain[cardinality(chain) - 100 : cardinality(chain)];
      END IF;
      UPDATE "artifacts" c SET "copy_ancestors" = chain WHERE c."id" = heir_ids[i] AND cardinality(c."copy_ancestors") = 0;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "artifacts_keep_copy_ancestors_trigger" ON "artifacts";
CREATE TRIGGER "artifacts_keep_copy_ancestors_trigger"
AFTER DELETE ON "artifacts"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "artifacts_keep_copy_ancestors"();

-- Rolling deploy, the other half: an older Orbit that copies a page does not lock the page it copies from. It may have read the page just before
-- another writer deleted it, and then insert the copy AFTER the delete trigger above has looked for copies: that copy would have an empty list and
-- point at a page that is gone, so a hold on an earlier page could never reach it. A copy that arrives with no list therefore locks the page it was
-- copied from (shared, so a delete of that page waits until the copy is saved and then finds it) and is refused when that page is gone. A copy made
-- by this release always arrives with its list (and has locked the page itself), so it is never touched.
CREATE OR REPLACE FUNCTION "artifacts_copy_needs_source"() RETURNS trigger AS $$
BEGIN
  IF NEW."copied_from_id" IS NOT NULL AND cardinality(NEW."copy_ancestors") = 0 THEN
    PERFORM 1 FROM "artifacts" WHERE "id" = NEW."copied_from_id" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The page % was copied from is gone', NEW."copied_from_id" USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "artifacts_copy_needs_source_trigger" ON "artifacts";
CREATE TRIGGER "artifacts_copy_needs_source_trigger"
BEFORE INSERT ON "artifacts"
FOR EACH ROW EXECUTE FUNCTION "artifacts_copy_needs_source"();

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
-- The limit ends after the last foreign key (the ones above lock `artifacts`, `brick_templates` and `users`)
RESET lock_timeout;

-- The two shelves the first catalogue has: Games (playable games only, never templates for making games) and Other
INSERT INTO "discover_shelves" ("id", "slug", "label_en", "label_ar", "aliases", "order", "artifacts_only", "updated_at") VALUES
  (gen_random_uuid()::text, 'games', 'Games', 'ألعاب', ARRAY['game', 'play', 'العاب', 'لعبة']::TEXT[], 0, true, (now() AT TIME ZONE 'UTC')),
  (gen_random_uuid()::text, 'other', 'Other', 'أخرى', ARRAY['misc', 'اخرى']::TEXT[], 1, false, (now() AT TIME ZONE 'UTC'));
