-- Reports of a team Library copy: to the team's own admins, and the same report to Universe (two new tables).
--
-- Run inside a 5 s lock limit, set first and cleared last: the foreign key to `users` takes a SHARE ROW EXCLUSIVE lock on it
-- while it is added, so without a limit one long transaction there would make the deploy wait with every write to `users`
-- queued behind it. No existing table is altered, so an older Orbit reads everything as before. When the lock cannot be had,
-- nothing is left half done: `prisma migrate resolve --rolled-back 20261222160000_library_reports`, then deploy again.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "library_reports" (
    "item_id" TEXT NOT NULL,
    "reporter_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "library_reports_pkey" PRIMARY KEY ("item_id","reporter_id")
);

-- CreateIndex
CREATE INDEX "library_reports_reporter_id_idx" ON "library_reports"("reporter_id");

-- CreateTable
-- Universe's own record of a report: no link to the copy, so clearing the team's reports or deleting the copy does not remove it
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

-- AddForeignKey
ALTER TABLE "library_reports" ADD CONSTRAINT "library_reports_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_reports" ADD CONSTRAINT "library_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
