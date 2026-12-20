SET lock_timeout = '5s';

CREATE TABLE "discover_makers" (
    "user_id" TEXT PRIMARY KEY,
    "handle" VARCHAR(39) NOT NULL CHECK ("handle" COLLATE "C" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    "name" VARCHAR(100) NOT NULL,
    "bio" VARCHAR(280) NOT NULL DEFAULT '',
    "enabled" BOOLEAN NOT NULL DEFAULT FALSE
);

-- Canonical lowercase in storage makes this unique even for concurrent claims of different case.
CREATE UNIQUE INDEX "discover_makers_handle_key" ON "discover_makers" ("handle");

CREATE TABLE "discover_collections" (
    "id" TEXT PRIMARY KEY,
    -- A member's collection has an owner. A curated shelf belongs to Universe (no owner): deleting or banning the account that made it
    -- must not remove or hide it. "created_by" is attribution only, with no link to the account.
    "owner_id" TEXT,
    "created_by" TEXT,
    "title" VARCHAR(120) NOT NULL,
    "intro" VARCHAR(280) NOT NULL DEFAULT '',
    "state" VARCHAR(20) NOT NULL DEFAULT 'private' CHECK ("state" IN ('private', 'checking', 'public', 'needs_changes', 'cant_verify')),
    "curated" BOOLEAN NOT NULL DEFAULT FALSE,
    "pinned" BOOLEAN NOT NULL DEFAULT FALSE,
    "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "only_curated_pinned" CHECK (NOT "pinned" OR "curated"),
    CONSTRAINT "curated_has_no_owner" CHECK ("curated" = ("owner_id" IS NULL))
);

CREATE INDEX "discover_collections_owner_id_curated_idx" ON "discover_collections" ("owner_id", "curated");
CREATE INDEX "discover_collections_state_pinned_updated_at_idx" ON "discover_collections" ("state", "pinned", "updated_at");

CREATE TABLE "discover_collection_entries" (
    "collection_id" TEXT NOT NULL REFERENCES "discover_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "kind" VARCHAR(20) NOT NULL CHECK ("kind" IN ('artifact', 'brick_template')),
    "subject_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL CHECK ("position" >= 0 AND "position" < 100),
    "version" INTEGER NOT NULL CHECK ("version" > 0),
    "listing_id" TEXT,
    "epoch" INTEGER,
    PRIMARY KEY ("collection_id", "kind", "subject_id"),
    CONSTRAINT "selected_listing" CHECK (("listing_id" IS NULL) = ("epoch" IS NULL))
);

CREATE UNIQUE INDEX "discover_collection_entries_collection_id_position_key"
    ON "discover_collection_entries" ("collection_id", "position");

-- Keep the existing User model untouched. Creation locks the user FOR KEY SHARE,
-- so a concurrent deletion always includes the new rows in this cleanup.
CREATE FUNCTION "remove_discover_galleries"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM "discover_makers" WHERE "user_id" = OLD."id";
    DELETE FROM "discover_collections" WHERE "owner_id" = OLD."id";
    RETURN OLD;
END;
$$;
CREATE TRIGGER "user_discover_galleries" AFTER DELETE ON "users"
    FOR EACH ROW EXECUTE FUNCTION "remove_discover_galleries"();

RESET lock_timeout;
