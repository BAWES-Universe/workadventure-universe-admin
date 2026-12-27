-- Which choice of key and model a bot replies with: a number that goes up by one each time the choice changes. A Brick's run of refused
-- replies (bots_ai_providers.refused_bricks) counts only a report that names the same number, so a reply that began before the Brick
-- moved to another model and back never counts for the choice it is on now.
-- One statement with a constant default (metadata only on PostgreSQL 11 or later), giving up after 5 seconds instead of queueing behind a
-- long transaction; if it fails, `prisma migrate resolve --rolled-back 20261211080000_bot_ai_assignment_rev` and deploy again (docs/PRISMA-DEPLOYMENT.md).
SET lock_timeout = '5s';
ALTER TABLE "bots" ADD COLUMN "ai_assignment_rev" INTEGER NOT NULL DEFAULT 0;
RESET lock_timeout;
