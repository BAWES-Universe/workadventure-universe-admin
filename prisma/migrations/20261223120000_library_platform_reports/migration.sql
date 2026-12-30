-- A report of a team Library copy also reaches Universe: Universe's own record of it, in one new table.
--
-- Its own migration, after 20261222160000_library_reports, which some databases had already run when this was added.
-- Run inside a 5 s lock limit, set first and cleared last: the foreign key to `users` takes a SHARE ROW EXCLUSIVE lock on it
-- while it is added. No existing table is altered, so an older Orbit reads everything as before. When the lock cannot be had,
-- nothing is left half done: `prisma migrate resolve --rolled-back 20261223120000_library_platform_reports`, then deploy again.
SET lock_timeout = '5s';

-- CreateTable
-- No link to the copy or the universe, so clearing the team's reports or deleting the copy does not remove it
CREATE TABLE "library_platform_reports" (
    "number" SERIAL NOT NULL,
    "item_id" TEXT NOT NULL,
    "universe_id" TEXT NOT NULL,
    "reporter_id" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    "closed_by" TEXT,

    CONSTRAINT "library_platform_reports_pkey" PRIMARY KEY ("number")
);

-- CreateIndex
CREATE UNIQUE INDEX "library_platform_reports_item_id_reporter_id_key" ON "library_platform_reports"("item_id", "reporter_id");

-- CreateIndex
CREATE INDEX "library_platform_reports_closed_at_number_idx" ON "library_platform_reports"("closed_at", "number");

-- CreateIndex
CREATE INDEX "library_platform_reports_reporter_id_idx" ON "library_platform_reports"("reporter_id");

-- AddForeignKey
ALTER TABLE "library_platform_reports" ADD CONSTRAINT "library_platform_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
