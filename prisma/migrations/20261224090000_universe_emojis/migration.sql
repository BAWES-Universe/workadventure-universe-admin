-- A universe's own emojis, and the permission to add them (Add emojis, bit 19, 524288).
--
-- The foreign keys and the role update take short locks on users, universes and roles. The statements give up on a lock
-- after 5 seconds instead of queueing behind another transaction; the file is one transaction, so a timeout undoes
-- everything: `prisma migrate resolve --rolled-back 20261224090000_universe_emojis` and deploy again.
SET lock_timeout = '5s';

CREATE TABLE "universe_emojis" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "name" VARCHAR(32) NOT NULL,
    "animated" BOOLEAN NOT NULL DEFAULT false,
    "file_key" VARCHAR(255) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "added_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "universe_emojis_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "universe_emojis_universe_id_name_key" ON "universe_emojis"("universe_id", "name");
CREATE INDEX "universe_emojis_added_by_id_idx" ON "universe_emojis"("added_by_id");

ALTER TABLE "universe_emojis" ADD CONSTRAINT "universe_emojis_universe_id_fkey" FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "universe_emojis" ADD CONSTRAINT "universe_emojis_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A removed emoji's picture leaves the bucket through the list the other removed files use, however its row went (removed
-- by someone, or with its universe).
CREATE FUNCTION "universe_emojis_retire_file"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "artifact_retired_files" ("key") VALUES (OLD."file_key") ON CONFLICT ("key") DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "universe_emojis_retire_file" AFTER DELETE ON "universe_emojis"
  FOR EACH ROW EXECUTE FUNCTION "universe_emojis_retire_file"();

-- Every member may add emojis to begin with, and Admin has every permission. Editors are members, so they have it too;
-- Everyone (guests included) and custom roles get nothing. "|" keeps whatever else the role had.
UPDATE "roles"
SET "permissions" = "permissions" | 524288, "updated_at" = now()
WHERE "built_in" = true AND "key" IN ('admin', 'member');

RESET lock_timeout;
