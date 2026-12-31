-- The members' side of the Showcase: an entry only members see is of one exact version of the maker's own creation, listed on
-- Discover or not, and is opened with a pass checked against the universe's members on every request.
SET lock_timeout = '5s';

-- version: the one offered, for a members-only entry. offer_audience: who the waiting offer is for, kept apart from the entry's own
-- audience so that a wider offer changes nothing until an organiser adds it (null: anyone). content_hash: the page offered, so that
-- a page the Universe team removed from this universe stays out.
ALTER TABLE "showcase_entries"
    ADD COLUMN "version" INTEGER,
    ADD COLUMN "offer_audience" VARCHAR(10) CHECK ("offer_audience" IN ('anyone', 'members')),
    ADD COLUMN "content_hash" VARCHAR(64),
    ADD CONSTRAINT "showcase_entries_members_version" CHECK ("audience" <> 'members' OR "version" IS NOT NULL);

CREATE TABLE "showcase_passes" (
    "id" TEXT NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "entry_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "cookie_hash" VARCHAR(64),
    "redeemed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "showcase_passes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "showcase_passes_token_hash_key" ON "showcase_passes" ("token_hash");
CREATE INDEX "showcase_passes_entry_id_idx" ON "showcase_passes" ("entry_id");
CREATE INDEX "showcase_passes_user_id_idx" ON "showcase_passes" ("user_id");
CREATE INDEX "showcase_passes_expires_at_idx" ON "showcase_passes" ("expires_at");

ALTER TABLE "showcase_passes" ADD CONSTRAINT "showcase_passes_entry_id_fkey"
    FOREIGN KEY ("entry_id") REFERENCES "showcase_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "showcase_passes" ADD CONSTRAINT "showcase_passes_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Nothing becomes visible to more people on its own: a universe that changes between public and private, either way, closes its
-- Showcase until an organiser opens it again (20261231090000 closed it for one way only).
DROP TRIGGER "universe_private_showcase" ON "universes";
CREATE TRIGGER "universe_private_showcase" AFTER UPDATE OF "is_public" ON "universes"
    FOR EACH ROW WHEN (OLD."is_public" IS DISTINCT FROM NEW."is_public") EXECUTE FUNCTION "close_private_showcase"();

RESET lock_timeout;
