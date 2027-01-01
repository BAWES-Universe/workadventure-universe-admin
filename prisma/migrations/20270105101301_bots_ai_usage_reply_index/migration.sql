-- On its own and CONCURRENTLY: bots_ai_usage takes writes while this builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "bots_ai_usage_bot_id_reply_id_idx" ON "bots_ai_usage"("bot_id", "reply_id");
