-- A personal AI key whose replies the provider keeps refusing (a 400), counted for each of the owner's own Bricks so the key can say
-- "Refusing requests" for the Brick it was refused for. Nothing about routing changes: the key is still Working, "If this is down"
-- still applies only when it is Down.
-- One statement, so the table is locked once, briefly (a constant default is metadata-only on PostgreSQL 11 or later), and it gives
-- up after 5 seconds instead of making every own-key read queue behind a long transaction. The deploy fails loudly and can be run again.
SET lock_timeout = '5s';
ALTER TABLE "bots_ai_providers" ADD COLUMN "refused_bricks" JSONB NOT NULL DEFAULT '{}';
RESET lock_timeout;
