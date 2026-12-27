-- An older Orbit (0.5.7 and before, during a rolling deploy or after a rollback) ends and restores publications without knowing about Discover
-- (CodeRabbit architecture finding 7 on #1104): it unpublishes and publishes the same version, narrows a page to a chat or to its maker and back,
-- stops and shares a template again, deletes a Brick and undoes it. Nothing it writes tells Discover, so an approval given before the
-- interruption would be shown again as if nothing had happened.
--
-- Every such end moves a counter that Discover reads, and each listing remembers the counter it was asked or approved at (discover_listings.gate_gen):
-- an approval whose counter differs is treated like an Off listing (held back, or asked again with a new epoch). The counter is moved by triggers
-- on the three tables, so it holds whatever code runs, a rolled-back Orbit included.
--
--  * discover_gates: one row per subject (artifact, brick_template or bot) that ever had a publication end; a missing row reads as 0.
--  * the three triggers are row-level AFTER UPDATE ... WHEN: the function runs only for an update that ends or changes a publication, so everyday
--    writes pay nothing. Each writes only its own subject's gate row (a primary key upsert after the writer holds the subject's row), so no lock
--    cycle appears in old or new code.
--  * discover_listings.gate_gen: 0 for every listing that exists now, and a missing gate reads as 0, so today's approvals stay valid.
--
-- No column of artifacts, brick_templates or bots changes and nothing is backfilled. CREATE TRIGGER waits for writers of its table for a moment
-- (SHARE ROW EXCLUSIVE: reads go on), inside the 5 s window: on a timeout the file is undone as a whole, then
-- `prisma migrate resolve --rolled-back 20261216110000_discover_gates` and deploy again.
SET lock_timeout = '5s';

CREATE TABLE "discover_gates" (
    "kind" VARCHAR(20) NOT NULL,
    "subject_id" TEXT NOT NULL,
    "gen" INTEGER NOT NULL,

    CONSTRAINT "discover_gates_pkey" PRIMARY KEY ("kind", "subject_id")
);

CREATE OR REPLACE FUNCTION "discover_gate_bump"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "discover_gates" ("kind", "subject_id", "gen") VALUES (TG_ARGV[0], NEW."id", 1)
  ON CONFLICT ("kind", "subject_id") DO UPDATE SET "gen" = "discover_gates"."gen" + 1;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "artifacts_discover_gate" ON "artifacts";
CREATE TRIGGER "artifacts_discover_gate"
AFTER UPDATE OF "published_version", "published_title", "open_scope", "owner_id" ON "artifacts"
FOR EACH ROW
WHEN (OLD."published_version" IS NOT NULL AND (
  NEW."published_version" IS DISTINCT FROM OLD."published_version"
  OR NEW."published_title" IS DISTINCT FROM OLD."published_title"
  OR (OLD."open_scope" IN ('link', 'public') AND NEW."open_scope" NOT IN ('link', 'public'))
  OR NEW."owner_id" IS NULL))
EXECUTE FUNCTION "discover_gate_bump"('artifact');

DROP TRIGGER IF EXISTS "brick_templates_discover_gate" ON "brick_templates";
CREATE TRIGGER "brick_templates_discover_gate"
AFTER UPDATE OF "stopped_at", "audience", "current_version" ON "brick_templates"
FOR EACH ROW
WHEN (OLD."stopped_at" IS NULL AND OLD."audience" = 'everyone' AND (
  NEW."stopped_at" IS NOT NULL OR NEW."audience" <> 'everyone' OR NEW."current_version" <> OLD."current_version"))
EXECUTE FUNCTION "discover_gate_bump"('brick_template');

DROP TRIGGER IF EXISTS "bots_discover_gate" ON "bots";
CREATE TRIGGER "bots_discover_gate"
AFTER UPDATE OF "deleted_at" ON "bots"
FOR EACH ROW
WHEN (OLD."deleted_at" IS NULL AND NEW."deleted_at" IS NOT NULL)
EXECUTE FUNCTION "discover_gate_bump"('bot');

ALTER TABLE "discover_listings" ADD COLUMN "gate_gen" INTEGER NOT NULL DEFAULT 0;

RESET lock_timeout;
