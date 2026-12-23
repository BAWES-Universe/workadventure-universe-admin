-- A member of a shared Brick may answer their own chats with it on an AI key of theirs. No relation on purpose: a removed
-- key must not silently move their chats onto someone else's key.
ALTER TABLE "brick_members" ADD COLUMN "ai_key_id" VARCHAR(50);

-- A removed key no longer takes its replies with it: each person's counts on a shared Brick stay true for the 30 days.
ALTER TABLE "bots_ai_usage" DROP CONSTRAINT "bots_ai_usage_provider_id_fkey";
ALTER TABLE "bots_ai_usage" ALTER COLUMN "provider_id" DROP NOT NULL;
ALTER TABLE "bots_ai_usage" ADD CONSTRAINT "bots_ai_usage_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "bots_ai_providers"("provider_id") ON DELETE SET NULL ON UPDATE CASCADE;
