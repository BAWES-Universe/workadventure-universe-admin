-- A personal AI key whose replies the provider keeps refusing (a 400): counted so the key can say "Refusing requests" and its owner is told once.
-- Nothing about routing changes: the key is still Working, "If this is down" still applies only when it is Down.
-- One statement, so the table is locked once, briefly (a constant default is metadata-only on PostgreSQL 11 or later).
ALTER TABLE "bots_ai_providers"
  ADD COLUMN "refused_replies" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refused_since" TIMESTAMP(3),
  ADD COLUMN "refused_bot_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
