-- The moment a plain save of a Brick's files BEGAN (CodeRabbit on #1104, review 6381698961). `files_saved_at` is when the saved copy was published, which can be long after the save started; the clean-up of the cold
-- copies a save can replace takes only the copies made before the save began, and the sweep's deferred clean-up needs that same moment, not the publication time (a pack-away that ran while the save was still going
-- made a copy the save knows nothing of).
-- One nullable column, no default, no rewrite: an older Orbit ignores it (and never writes it, so a value left by an earlier save only ever means fewer copies are replaced: the safe side).
-- `ALTER TABLE` takes a brief lock on brick_computers: a lock timeout undoes the migration (`prisma migrate resolve --rolled-back 20261216150000_computer_files_save_began_at`, then deploy again).
SET lock_timeout = '5s';

ALTER TABLE "brick_computers" ADD COLUMN "files_save_began_at" TIMESTAMP(3);

RESET lock_timeout;
