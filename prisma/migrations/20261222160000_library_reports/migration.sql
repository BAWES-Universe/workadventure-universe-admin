-- Reports of a team Library copy to the team's own admins (one new table).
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

-- AddForeignKey
ALTER TABLE "library_reports" ADD CONSTRAINT "library_reports_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "library_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "library_reports" ADD CONSTRAINT "library_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

RESET lock_timeout;
