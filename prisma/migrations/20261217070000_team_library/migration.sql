-- The team Library of a Universe: team copies of one exact version of an artifact, their versions, shelves and member openings.
--
-- The whole file runs inside a 5 s lock limit, set first and cleared last (as migrations 233 to 242 do): the foreign keys lock `universes` and
-- `users` (SHARE ROW EXCLUSIVE: nothing can write to them while the lock is held), and the new column of `artifact_retired_files` needs its
-- ACCESS EXCLUSIVE lock. Without the limit, one long transaction on any of those tables makes the deploy wait with no end while every write to
-- `users` (sign-in, profile) queues behind it. When a lock cannot be had in 5 s the file is undone as a whole and nothing is left half done:
-- `prisma migrate resolve --rolled-back 20261217070000_team_library`, then deploy again in a quieter moment.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "library_items" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "maker_bot_id" VARCHAR(255) NOT NULL,
    "maker_name" VARCHAR(100) NOT NULL,
    "added_by_id" TEXT,
    "added_by_name" VARCHAR(100) NOT NULL,
    "source_artifact_id" TEXT,
    "latest_version" INTEGER NOT NULL DEFAULT 1,
    "withdrawn_at" TIMESTAMP(3),
    "withdrawn_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "library_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "library_item_versions" (
    "id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "summary" VARCHAR(300),
    "source_version" INTEGER,
    "added_by_id" TEXT,
    "added_by_name" VARCHAR(100) NOT NULL,
    "file_key" VARCHAR(255) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "media" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_item_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "library_shelves" (
    "id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "kind" VARCHAR(20) NOT NULL DEFAULT 'collection',
    "name" VARCHAR(60) NOT NULL,
    "name_key" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_shelves_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "library_shelf_items" (
    "shelf_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_shelf_items_pkey" PRIMARY KEY ("shelf_id","item_id")
);

-- CreateTable
CREATE TABLE "library_passes" (
    "id" TEXT NOT NULL,
    "token_hash" VARCHAR(64) NOT NULL,
    "item_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "cookie_hash" VARCHAR(64),
    "redeemed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_passes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "library_items_universe_id_created_at_idx" ON "library_items"("universe_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "library_items_universe_id_source_artifact_id_key" ON "library_items"("universe_id", "source_artifact_id");

-- CreateIndex
CREATE INDEX "library_item_versions_added_by_id_idx" ON "library_item_versions"("added_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "library_item_versions_item_id_number_key" ON "library_item_versions"("item_id", "number");

-- CreateIndex
CREATE INDEX "library_shelves_universe_id_position_idx" ON "library_shelves"("universe_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "library_shelves_universe_id_name_key_key" ON "library_shelves"("universe_id", "name_key");

-- CreateIndex
CREATE INDEX "library_shelf_items_item_id_idx" ON "library_shelf_items"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "library_passes_token_hash_key" ON "library_passes"("token_hash");

-- CreateIndex
CREATE INDEX "library_passes_item_id_idx" ON "library_passes"("item_id");

-- CreateIndex
CREATE INDEX "library_passes_user_id_idx" ON "library_passes"("user_id");

-- CreateIndex
CREATE INDEX "library_passes_expires_at_idx" ON "library_passes"("expires_at");

-- AddForeignKey
ALTER TABLE "library_items" ADD CONSTRAINT "library_items_universe_id_fkey" FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_items" ADD CONSTRAINT "library_items_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_items" ADD CONSTRAINT "library_items_withdrawn_by_id_fkey" FOREIGN KEY ("withdrawn_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_item_versions" ADD CONSTRAINT "library_item_versions_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_item_versions" ADD CONSTRAINT "library_item_versions_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_shelves" ADD CONSTRAINT "library_shelves_universe_id_fkey" FOREIGN KEY ("universe_id") REFERENCES "universes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_shelf_items" ADD CONSTRAINT "library_shelf_items_shelf_id_fkey" FOREIGN KEY ("shelf_id") REFERENCES "library_shelves"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_shelf_items" ADD CONSTRAINT "library_shelf_items_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_passes" ADD CONSTRAINT "library_passes_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_passes" ADD CONSTRAINT "library_passes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A team copy's files leave the bucket through the same list the "Just you" files use (artifact_retired_files), which a restart
-- never forgets: whatever removes a version row, a delete, a cascade from the item or from the whole Universe, lists its page and
-- its media here in the same statement, so no file is left behind by a race or by a bucket that was down.
-- Files whose write may or may not have landed (the connection dropped as it ended) are listed too, but not to be removed before
-- not_before, and never if a team copy's version names them by then. A file that is listed because its version row went has none.
ALTER TABLE "artifact_retired_files" ADD COLUMN "not_before" TIMESTAMP(3);

CREATE FUNCTION "library_retire_version_files"() RETURNS trigger AS $$
BEGIN
  INSERT INTO "artifact_retired_files" ("key") VALUES (OLD."file_key") ON CONFLICT ("key") DO UPDATE SET "not_before" = NULL;
  INSERT INTO "artifact_retired_files" ("key")
    SELECT DISTINCT entry ->> 'key' FROM jsonb_array_elements(OLD."media") AS entry WHERE entry ->> 'key' IS NOT NULL
    ON CONFLICT ("key") DO UPDATE SET "not_before" = NULL;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "library_item_versions_retire_files" AFTER DELETE ON "library_item_versions"
  FOR EACH ROW EXECUTE FUNCTION "library_retire_version_files"();

RESET lock_timeout;
