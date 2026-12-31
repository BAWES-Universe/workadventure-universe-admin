-- Why a failed AI call failed, and on which model (lib/ai-failure.ts). Both empty on calls that worked and on every row from before.
ALTER TABLE "bots_ai_usage" ADD COLUMN "error_reason" VARCHAR(24),
ADD COLUMN "model" VARCHAR(100);
