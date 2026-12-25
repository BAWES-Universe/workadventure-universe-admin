-- The Drive: deleted files are kept 30 days, a file's fingerprint, space given to one person, and leftovers to clear on a computer
-- Adding these columns waits no longer than this for a long-running query, so sign-ins never queue behind it
SET lock_timeout = '5s';
ALTER TABLE "bot_files" ADD COLUMN "sha256" VARCHAR(64);
ALTER TABLE "brick_computers" ADD COLUMN "clear_leftovers_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "drive_gb" INTEGER;

CREATE TABLE "drive_trash" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "bot_id" TEXT NOT NULL,
    "name" VARCHAR(255) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "size_bytes" INTEGER,
    "bucket" VARCHAR(255),
    "file_id" VARCHAR(255),
    "row" JSONB NOT NULL,
    "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drive_trash_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "drive_trash_owner_id_deleted_at_idx" ON "drive_trash"("owner_id", "deleted_at");
CREATE INDEX "drive_trash_deleted_at_idx" ON "drive_trash"("deleted_at");
ALTER TABLE "drive_trash" ADD CONSTRAINT "drive_trash_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
RESET lock_timeout;
