-- The Showcase: one public page per universe, of work its makers offered and an organiser added.
-- Every entry and collection stores who may see it from the start. This release writes only 'anyone'.
-- The words organisers write pass the automatic check before others see them: "intro" and "title" hold what was typed, the
-- "shown_" columns what last passed.
SET lock_timeout = '5s';

CREATE TABLE "showcases" (
    "universe_id" TEXT NOT NULL,
    "intro" VARCHAR(280) NOT NULL DEFAULT '',
    "shown_intro" VARCHAR(280) NOT NULL DEFAULT '',
    "words_state" VARCHAR(20) NOT NULL DEFAULT 'passed' CHECK ("words_state" IN ('passed', 'checking', 'needs_changes', 'cant_verify')),
    "words_revision" INTEGER NOT NULL DEFAULT 1,
    "words_updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "showcases_pkey" PRIMARY KEY ("universe_id")
);

CREATE TABLE "showcase_collections" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "intro" VARCHAR(280) NOT NULL DEFAULT '',
    -- Null until the words have passed once: until then only organisers see the collection
    "shown_title" VARCHAR(120),
    "shown_intro" VARCHAR(280) NOT NULL DEFAULT '',
    "words_state" VARCHAR(20) NOT NULL DEFAULT 'checking' CHECK ("words_state" IN ('passed', 'checking', 'needs_changes', 'cant_verify')),
    "words_revision" INTEGER NOT NULL DEFAULT 1,
    "words_updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "audience" VARCHAR(10) NOT NULL DEFAULT 'anyone' CHECK ("audience" IN ('anyone', 'members')),
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "showcase_collections_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "showcase_entries" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL CHECK ("kind" IN ('artifact', 'brick_template')),
    "subject_id" TEXT NOT NULL,
    "maker_id" TEXT NOT NULL,
    "audience" VARCHAR(10) NOT NULL DEFAULT 'anyone' CHECK ("audience" IN ('anyone', 'members')),
    "added_at" TIMESTAMP(3),
    "position" INTEGER NOT NULL DEFAULT 0,
    "offer" VARCHAR(10) CHECK ("offer" IN ('waiting', 'declined')),
    "offer_collection_id" TEXT,
    "offered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "showcase_entries_pkey" PRIMARY KEY ("id"),
    -- A row is in the Showcase, or waits for an answer, or both
    CONSTRAINT "showcase_entries_meaning" CHECK ("added_at" IS NOT NULL OR "offer" IS NOT NULL)
);

CREATE TABLE "showcase_collection_items" (
    "collection_id" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "showcase_collection_items_pkey" PRIMARY KEY ("collection_id", "entry_id")
);

CREATE INDEX "showcase_collections_universe_id_position_idx" ON "showcase_collections" ("universe_id", "position");
CREATE INDEX "showcases_words_state_idx" ON "showcases" ("words_state");
CREATE INDEX "showcase_collections_words_state_idx" ON "showcase_collections" ("words_state");
CREATE UNIQUE INDEX "showcase_entries_universe_id_kind_subject_id_key" ON "showcase_entries" ("universe_id", "kind", "subject_id");
CREATE INDEX "showcase_entries_maker_id_idx" ON "showcase_entries" ("maker_id");
CREATE INDEX "showcase_entries_offer_collection_id_idx" ON "showcase_entries" ("offer_collection_id");
CREATE INDEX "showcase_collection_items_entry_id_idx" ON "showcase_collection_items" ("entry_id");
-- The limit on offers is counted per person
CREATE INDEX "discover_events_actor_id_kind_created_at_idx" ON "discover_events" ("actor_id", "kind", "created_at");

ALTER TABLE "showcases" ADD CONSTRAINT "showcases_universe_id_fkey"
    FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_collections" ADD CONSTRAINT "showcase_collections_universe_id_fkey"
    FOREIGN KEY ("universe_id") REFERENCES "showcases"("universe_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_entries" ADD CONSTRAINT "showcase_entries_universe_id_fkey"
    FOREIGN KEY ("universe_id") REFERENCES "showcases"("universe_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_entries" ADD CONSTRAINT "showcase_entries_maker_id_fkey"
    FOREIGN KEY ("maker_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_entries" ADD CONSTRAINT "showcase_entries_offer_collection_id_fkey"
    FOREIGN KEY ("offer_collection_id") REFERENCES "showcase_collections"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "showcase_collection_items" ADD CONSTRAINT "showcase_collection_items_collection_id_fkey"
    FOREIGN KEY ("collection_id") REFERENCES "showcase_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_collection_items" ADD CONSTRAINT "showcase_collection_items_entry_id_fkey"
    FOREIGN KEY ("entry_id") REFERENCES "showcase_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A universe that turns private closes its Showcase until an organiser opens it again, whatever code turned it private
-- (an older Orbit running beside this one included).
CREATE FUNCTION "close_private_showcase"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE "showcases" SET "closed_at" = CURRENT_TIMESTAMP WHERE "universe_id" = NEW."id" AND "closed_at" IS NULL;
    RETURN NEW;
END;
$$;
CREATE TRIGGER "universe_private_showcase" AFTER UPDATE OF "is_public" ON "universes"
    FOR EACH ROW WHEN (OLD."is_public" AND NOT NEW."is_public") EXECUTE FUNCTION "close_private_showcase"();

RESET lock_timeout;
